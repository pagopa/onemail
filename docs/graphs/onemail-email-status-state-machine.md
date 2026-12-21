# OneMail: email status state machine

**Table of contents**

- [Scope and principles](#scope-and-principles)
- [Statuses](#statuses)
- [State diagram](#state-diagram)
- [Decision flows by outcome](#decision-flows-by-outcome)
  - [Common processor flow](#common-processor-flow)
  - [Delivered](#delivered)
  - [SoftBounce](#softbounce)
    - [Provisional bounce flow](#provisional-bounce-flow)
    - [Explicit failure flow](#explicit-failure-flow)
  - [HardBounce](#hardbounce)
  - [Complaint](#complaint)
  - [Rejected](#rejected)
  - [EventProcessingFailed](#eventprocessingfailed)
  - [DryRunError](#dryrunerror)
- [SES event mapping](#ses-event-mapping)
  - [Soft bounce classification](#soft-bounce-classification)
- [Timestamps](#timestamps)
- [Transition rules](#transition-rules)
  - [Expected results by arrival order](#expected-results-by-arrival-order)
- [Invariants](#invariants)
- [Processing and persistence](#processing-and-persistence)
- [Read side (`getStatus`)](#read-side-getstatus)
- [Final statuses and retention](#final-statuses-and-retention)
- [Known limitations](#known-limitations)
- [Code map](#code-map)
- [References](#references)

Reference for the lifecycle of an email record in OneMail: which statuses exist, which SES events move a record between them, and how out-of-order SES events are reconciled.

Read this before changing any of the components listed in [Code map](#code-map). If you change a rule, update this document and the tests in the same change. The `om-email-status-doc` agent ([agent](../../.github/agents/om-email-status-doc.agent.md), [skill](../../.github/skills/om-email-status-flow/SKILL.md)) checks this document against the code and can update it.

## Scope and principles

- One record per email (`EmailStatusHistoryItem`, DynamoDB). The record stores the current `status`, the timestamp of that status (`updatedAt`) and the full `history` of applied events.
- SES events can arrive **in any order** and **more than once**. The status written by the processor must not depend on arrival order for the cases covered in [Transition rules](#transition-rules).
- OneMail does **not** resend an email after a soft bounce. `SoftBounce` is a final outcome. Technical retries (sender internal retries, processor SQS retries) are unrelated to this and still exist.
- Rules apply per send attempt, identified by `providerMessageId` (the SES message id), and per recipient (`content.to.email`).

## Statuses

| Status | Written by | Final | Meaning |
| --- | --- | --- | --- |
| `Queued` | dispatcher | no | Request persisted, waiting for the sender. |
| `Dispatched` | sender | no | SES accepted the send request. |
| `Delivered` | processor | yes | SES reported delivery or identified an `AutoReply`. The message reached the recipient's mail server, not necessarily the inbox. |
| `SoftBounce` | processor | yes | SES reported a `Transient` bounce other than `AutoReply`, or an `Undetermined` bounce. No resend is scheduled. |
| `HardBounce` | processor | yes | SES reported a `Permanent` bounce. Recipients are blacklisted (except `UnsubscribedRecipient`). |
| `Complaint` | processor | yes | The recipient flagged the message as spam. |
| `Rejected` | sender / processor | yes | Synchronous SES rejection, sender retries exhausted, SES `Reject` or `Rendering Failure`. |
| `DryRunError` | sender | yes | Dry-run validation failed. |
| `EventProcessingFailed` | processor | yes | Processor technical retries exhausted for an event other than `Delivery` or `AutoReply`, unless the bounce is already superseded. |

"Final" means the record is eligible for attachment deletion (see [Final statuses and retention](#final-statuses-and-retention)). A final status can still be replaced by a later SES event according to the transition rules.

## State diagram

```mermaid
---
config:
  layout: elk
---
stateDiagram-v2
    direction TB

    [*] --> Queued: request persisted

    Queued --> Dispatched: SES accepts the send
    Queued --> Rejected: sync SES rejection or sender retries exhausted
    Queued --> DryRunError: dry-run validation failed

    Dispatched --> Delivered: Delivery or AutoReply
    Dispatched --> SoftBounce: Transient except AutoReply, or Undetermined
    Dispatched --> HardBounce: Bounce Permanent
    Dispatched --> Complaint: Complaint
    Dispatched --> Rejected: Reject or Rendering Failure
    Dispatched --> EventProcessingFailed: technical retries exhausted, no delivery evidence

    Delivered --> SoftBounce: TransientFailure newer than Delivery, or after AutoReply
    Delivered --> HardBounce: Permanent bounce newer than Delivery, or after AutoReply
    Delivered --> Complaint: Complaint newer than Delivery, or after AutoReply

    SoftBounce --> Delivered: older Delivery or AutoReply reconciles a provisional bounce
```

[Decision flows by outcome](#decision-flows-by-outcome) shows the checks behind each status change.

## Decision flows by outcome

One flowchart per final status, showing the checks the code runs before writing it. Use them to find which component decides a status change and why an event did or did not change the status. Exact rule order and edge cases are in [Transition rules](#transition-rules).

How to read them:

- Rounded node: incoming event.
- Diamond: check in the code.
- Dashed node: the path continues in the flow (or section) it names.
- Green node: `status`, `updatedAt` and history written.
- Blue node: history only.
- Grey node: nothing written.
- `older` / `newer`: SES timestamp of the incoming event compared with the current `updatedAt`.
- `overwrites, no time check`: applied without a timestamp comparison (last write, rule 7).
- Provisional bounce: `TransientAmbiguous` or `SesUndetermined`.
- Explicit failure: `TransientFailure`.

### Common processor flow

Every SES event goes through these checks before the outcome-specific ones.  
Code: `sqsEventHandler` in [emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts), `updateEmailStatus` in [email.repository.ts](../../src/onemail/om-lambda-config-set-processor/src/repositories/email.repository.ts), `planEmailStatusTransition` in [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts).

```mermaid
flowchart TD
    sqs(["SES event from SQS"]) --> known{"Known event type?"}
    known -->|no| ignoredType["Ignored: event type not tracked"]:::noop
    known -->|yes| valid{"Valid payload?"}
    valid -->|no| invalid["Discarded: malformed payload<br/>(InvalidRecord metric)"]:::noop
    valid -->|yes| lookup{"Record found by<br/>providerMessageId?"}
    lookup -->|"no, attempts left"| retryLookup["Retried via SQS"]:::noop
    lookup -->|"no, attempts exhausted"| missing["Discarded: email not found"]:::noop
    lookup -->|yes| map["Map to status event,<br/>classify soft bounces"]
    map --> duplicate{"Same event<br/>already in history?"}
    duplicate -->|yes| dropDuplicate["Discarded: already processed"]:::noop
    duplicate -->|no| exhausted{"Technical retries exhausted?<br/>(INTERNAL_MAX_ATTEMPTS)"}
    exhausted -->|yes| epf["EventProcessingFailed flow"]:::ref
    exhausted -->|no| guards["Outcome-specific checks<br/>(flows below)"]:::ref
    guards --> write{"Record unchanged<br/>since it was read?"}
    write -->|"no: changed meanwhile,<br/>re-read and re-check"| guards
    write -->|yes| written["Status, updatedAt and history<br/>saved together"]:::applied

    classDef ref stroke-dasharray:4 3,stroke-width:2px
    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

### Delivered

Code: `decideStatusChange` in [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts).

```mermaid
flowchart TD
    event(["Delivery"]) --> current{"Current status?"}
    current -->|Dispatched| delivered["Delivered"]:::applied
    current -->|"Delivered from AutoReply"| confirmed["Keep Delivered; use the Delivery timestamp<br/>and replace the AutoReply entry"]:::applied
    current -->|"Confirmed Delivered or other final status"| blockedOther["Status unchanged"]:::noop
    current -->|SoftBounce| older{"Delivery older than<br/>the current bounce?"}
    older -->|no| blockedSoft["Delivery arrived after the bounce:<br/>SoftBounce kept"]:::noop
    older -->|yes| reason{"Which kind of bounce?"}
    reason -->|"provisional"| reconcile["Bounce was not final: becomes Delivered,<br/>bounce removed from history"]:::applied
    reason -->|TransientFailure| historyOnly["Explicit failure wins: stays SoftBounce,<br/>Delivery recorded in history"]:::history
    auto(["Transient / AutoReply"]) --> applicable{"Dispatched or provisional SoftBounce<br/>from the same attempt?"}
    applicable -->|yes| inferred["Delivered with reason AutoReply;<br/>remove any superseded provisional bounces"]:::applied
    applicable -->|no| blockedOther

    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef history fill:#1565c0,stroke:#0d47a1,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

### SoftBounce

A soft bounce follows one of two flows, depending on its classification.  
Classification: `toStatusEvent` in [emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts).

```mermaid
flowchart TD
    bounce(["SES Bounce"]) --> type{"SES bounceType?"}
    type -->|Permanent| hard["HardBounce flow"]:::ref
    type -->|Undetermined| undetermined["SesUndetermined:<br/>provisional flow"]:::ref
    type -->|Transient| auto{"SES subtype AutoReply?"}
    auto -->|yes| delivered["AutoReply: Delivered flow"]:::ref
    auto -->|no| action{"Recipient marked<br/>action = failed?"}
    action -->|no| ambiguous["TransientAmbiguous:<br/>provisional flow"]:::ref
    action -->|yes| failure["TransientFailure:<br/>explicit failure flow"]:::ref

    classDef ref stroke-dasharray:4 3,stroke-width:2px
```

#### Provisional bounce flow

Code: `shouldIgnoreProvisionalBounce` and `decideStatusChange` in [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts).

```mermaid
flowchart TD
    event(["TransientAmbiguous or SesUndetermined"]) --> current{"Current status?"}
    current -->|Dispatched| softBounce["SoftBounce"]:::applied
    current -->|"HardBounce, Rejected,<br/>EventProcessingFailed"| lastWrite["SoftBounce<br/>(overwrites, no time check)"]:::applied
    current -->|Delivered| keepDelivered["Stays Delivered: a provisional<br/>bounce cannot override AutoReply<br/>or a Delivery with a different timestamp"]:::noop
    current -->|Complaint| afterComplaint{"Bounce newer than<br/>the Complaint?"}
    afterComplaint -->|no| keepComplaint["Bounce predates the Complaint:<br/>stays Complaint"]:::noop
    afterComplaint -->|yes| lastWrite
    current -->|SoftBounce| explicit{"Current bounce is<br/>a TransientFailure?"}
    explicit -->|yes| keepFailure["Explicit failure already recorded:<br/>provisional bounce ignored"]:::noop
    explicit -->|no| olderSoft{"Older than the<br/>current SoftBounce?"}
    olderSoft -->|yes| blocked["Out of order:<br/>current SoftBounce kept"]:::noop
    olderSoft -->|no| newEntry["Newer bounce: SoftBounce updated,<br/>bounce added to history"]:::applied

    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

A provisional `SoftBounce` can still become `Delivered` (see [Delivered](#delivered)) or an explicit `SoftBounce` (next flow).

#### Explicit failure flow

Code: `canReplaceProvisional` and `decideStatusChange` in [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts).

```mermaid
flowchart TD
    event(["TransientFailure"]) --> current{"Current status?"}
    current -->|Dispatched| softBounce["SoftBounce"]:::applied
    current -->|"Complaint, HardBounce,<br/>Rejected, EventProcessingFailed"| lastWrite["SoftBounce<br/>(overwrites, no time check)"]:::applied
    current -->|"Delivered from AutoReply"| lastWrite
    current -->|"Delivered from Delivery"| olderDelivery{"Older than<br/>the Delivery?"}
    olderDelivery -->|yes| blockedDelivered["Failure predates the Delivery:<br/>stays Delivered"]:::noop
    olderDelivery -->|no| afterDelivery["Failure after delivery: SoftBounce,<br/>Delivered kept in history"]:::applied
    current -->|SoftBounce| provisional{"Current bounce<br/>is provisional?"}
    provisional -->|yes| beforeProvisional{"Later than the status before<br/>the provisional bounces?<br/>(always yes after Dispatched)"}
    beforeProvisional -->|yes| reconcile["Failure confirmed: stays SoftBounce,<br/>later provisional bounces<br/>removed from history"]:::applied
    beforeProvisional -->|no| blockedSoft["Out of order:<br/>current SoftBounce kept"]:::noop
    provisional -->|no| olderSoft{"Older than the<br/>current SoftBounce?"}
    olderSoft -->|yes| blockedSoft
    olderSoft -->|no| newEntry["Newer bounce: SoftBounce updated,<br/>bounce added to history"]:::applied

    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

### HardBounce

Code: `decideStatusChange` in [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts); blacklist in `sqsEventHandler` ([emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts)).

```mermaid
flowchart TD
    event(["Bounce Permanent"]) --> current{"Current status?"}
    current -->|Dispatched| hardBounce["HardBounce"]:::applied
    current -->|"SoftBounce, Complaint, HardBounce,<br/>Rejected, EventProcessingFailed"| lastWrite["HardBounce<br/>(overwrites, no time check)"]:::applied
    current -->|"Delivered from AutoReply"| lastWrite
    current -->|"Delivered from Delivery"| olderDelivery{"Older than<br/>the Delivery?"}
    olderDelivery -->|yes| blocked["Bounce predates the Delivery:<br/>stays Delivered"]:::noop
    olderDelivery -->|no| afterDelivery["Bounce after delivery: HardBounce,<br/>Delivered kept in history"]:::applied
    hardBounce --> unsubscribed
    lastWrite --> unsubscribed
    afterDelivery --> unsubscribed
    blocked --> unsubscribed{"Recipient unsubscribed?<br/>(UnsubscribedRecipient)"}
    unsubscribed -->|no| blacklist["Bounced recipients blacklisted<br/>(best effort)"]
    unsubscribed -->|yes| noBlacklist["Not blacklisted: the recipient only<br/>unsubscribed from the topic"]

    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

### Complaint

Code: `decideStatusChange` and `isOlderThanCurrentComplaint` in [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts).

```mermaid
flowchart TD
    event(["Complaint"]) --> current{"Current status?"}
    current -->|Dispatched| complaint["Complaint"]:::applied
    current -->|"SoftBounce, HardBounce, Complaint,<br/>Rejected, EventProcessingFailed"| lastWrite["Complaint<br/>(overwrites, no time check)"]:::applied
    current -->|"Delivered from AutoReply"| lastWrite
    current -->|"Delivered from Delivery"| olderDelivery{"Older than<br/>the Delivery?"}
    olderDelivery -->|yes| blocked["Complaint predates the Delivery:<br/>stays Delivered"]:::noop
    olderDelivery -->|no| afterDelivery["Complaint after delivery,<br/>Delivered kept in history"]:::applied
    complaint -.-> protected["Later provisional bounces not newer<br/>than the Complaint are ignored"]
    lastWrite -.-> protected
    afterDelivery -.-> protected

    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

### Rejected

Written by the sender before dispatch and by the processor afterwards.  
Code: [priority.service.ts](../../src/onemail/om-lambda-sender/src/services/priority.service.ts) and `toStatusEvent` in [emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts).

```mermaid
flowchart TD
    subgraph sender["Sender, from Queued"]
        send(["Send attempt"]) --> senderRetries{"Send retries exhausted?<br/>(INTERNAL_MAX_ATTEMPTS)"}
        senderRetries -->|yes| maxRetries["Rejected:<br/>Max internal retries exceeded"]:::applied
        senderRetries -->|no| response{"SES response?"}
        response -->|"non-retryable rejection"| sesRejected["Rejected: SES reason"]:::applied
        response -->|"accepted without message id"| unknownError["Rejected: Unknown SES error"]:::applied
        response -->|"retryable failure"| retry["Retried via SQS"]:::noop
    end
    subgraph processor["Processor, after dispatch"]
        event(["SES Reject or Rendering Failure<br/>changedAt = processor clock"]) --> lastWrite["Rejected<br/>(overwrites any status, no time check)"]:::applied
    end

    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

### EventProcessingFailed

Reached from the common flow after the duplicate check.  
Code: `checkIfMaxInternalAttemptsReached` in [emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts).

```mermaid
flowchart TD
    event(["SES event with<br/>technical retries exhausted"]) --> type{"Which event?"}
    type -->|"Delivery or AutoReply"| delivery["Run the normal transition<br/>(Delivered flow)"]:::ref
    type -->|SoftBounce| superseded{"Would the bounce be<br/>discarded anyway?"}
    superseded -->|yes| silent["Discarded: the current<br/>status already wins"]:::noop
    superseded -->|no| failed
    type -->|"any other event"| failed["EventProcessingFailed<br/>(overwrites, no time check)"]:::applied

    classDef ref stroke-dasharray:4 3,stroke-width:2px
    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
    classDef noop fill:#616161,stroke:#424242,color:#fff
```

### DryRunError

Code: `checkDryRunRecipient` in [dbMapper.ts](../../src/onemail/om-lambda-sender/src/utils/dbMapper.ts) and [priority.service.ts](../../src/onemail/om-lambda-sender/src/services/priority.service.ts).

```mermaid
flowchart TD
    send(["Sender: dry-run send attempt from Queued"]) --> simulator{"Recipient is an<br/>SES simulator address?"}
    simulator -->|no| dryRunError["DryRunError"]:::applied
    simulator -->|yes| normal["Sent to the SES simulator:<br/>normal flow"]:::ref

    classDef ref stroke-dasharray:4 3,stroke-width:2px
    classDef applied fill:#2e7d32,stroke:#1b5e20,color:#fff
```

## SES event mapping

The processor converts each SES event into a status event (`toStatusEvent` in [emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts)).

| SES event | Status | `reason` | `changedAt` |
| --- | --- | --- | --- |
| `Delivery` | `Delivered` | none | `delivery.timestamp` |
| `Bounce` `Transient / AutoReply` | `Delivered` | `AutoReply` | `bounce.timestamp` |
| `Bounce` `Permanent` | `HardBounce` | `bounceSubType` | `bounce.timestamp` |
| Other `Bounce` `Transient`, recipient has `action = failed` | `SoftBounce` | `TransientFailure` | `bounce.timestamp` |
| Other `Bounce` `Transient`, no `action = failed` for the recipient | `SoftBounce` | `TransientAmbiguous` | `bounce.timestamp` |
| `Bounce` `Undetermined` | `SoftBounce` | `SesUndetermined` | `bounce.timestamp` |
| `Complaint` | `Complaint` | `complaintSubType` | `complaint.timestamp` |
| `Reject` | `Rejected` | `reject.reason` | processor clock |
| `Rendering Failure` | `Rejected` | template name and error | processor clock |

### Soft bounce classification

SES sends `AutoReply` (for example, Out of Office) as a `Transient` bounce, but the subtype explicitly indicates that the email reached the recipient's mail server. OneMail checks the subtype before the recipient's `action` and does not classify it as a soft bounce. Its timestamp is the time of the reply, not the time of delivery.

The classification is stored in the history entry `reason` and depends only on the SES payload, never on arrival order or on diagnostic text.

- `TransientFailure`: the `bouncedRecipients[]` entry for the recipient has `action = failed`. Explicit evidence that the message was not delivered.
- `TransientAmbiguous`: transient bounce without explicit evidence of failure or the `AutoReply` subtype. It does not prove delivery, non-delivery, or an automatic reply.
- `SesUndetermined`: SES could not determine the bounce type.

`TransientAmbiguous` and `SesUndetermined` are **provisional**: a `Delivery` for the same attempt takes precedence over them. `TransientFailure` is **explicit** and takes precedence over a `Delivery`.

## Timestamps

- `history[].changedAt`: original event time (SES time for SES events). Never rewritten.
- `updatedAt` (record root): time of the current status. Initialized to the first `changedAt` and updated together with `status` and the history entry.
- `Dispatched` uses the sender clock, so the first SES outcome is always applied on a `Dispatched` record, even if its SES timestamp is earlier.

## Transition rules

Implemented in [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts) as an explicit matrix (`planEmailStatusTransition`), not as a global ranking.

Outcomes of a planned transition:

| Outcome | Effect on the record |
| --- | --- |
| `status` | Writes `status`, `updatedAt` and appends the history entry. |
| `reconcile` (reported as `status`) | Like `status`, and also removes superseded provisional bounces or an inferred `AutoReply` delivery from the same attempt. `updatedAt` takes the incoming event time, even if older. |
| `history` | Appends the history entry only; `status` and `updatedAt` unchanged. |
| `ignored-bounce` | Nothing written. Logged and counted as ignored. |
| `blocked` | Nothing written. Bounces are logged and counted as not applied. |
| `duplicate` | Nothing written. |
| `unknown-timestamp` | Nothing written. Warning logged. |

Rules, evaluated in this order:

1. **Duplicate**: same status and same `feedbackId` + `providerMessageId` (bounces and complaints), or `Delivery` with the same `changedAt` and `providerMessageId`. → `duplicate`.
2. **Current status `Dispatched`**: any SES outcome → `status`.
   - **Incoming `AutoReply` after dispatch**: current provisional `SoftBounce` of the same attempt → `reconcile` to `Delivered` regardless of timestamp; otherwise → `blocked`. It never overrides a confirmed `Delivery` or a negative outcome.
3. **Incoming `Delivery`**:
   - current `Delivered` inferred from `AutoReply` for the same attempt → `reconcile`; replace the inferred entry with the real `Delivery` and its timestamp;
   - current `SoftBounce` of the same attempt, `TransientAmbiguous` or `SesUndetermined`, with a later timestamp than the `Delivery` → `reconcile` to `Delivered`;
   - current `SoftBounce` of the same attempt, `TransientFailure`, with a later timestamp than the `Delivery` → `history`;
   - anything else (`Delivered`, `HardBounce`, `Complaint`, `Rejected`, a `SoftBounce` older than the `Delivery`, …) → `blocked`.
4. **Incoming provisional bounce** (`TransientAmbiguous`, `SesUndetermined`) → `ignored-bounce` when:
   - current `Delivered` was inferred from `AutoReply` for the same attempt, regardless of timestamp;
   - current `Delivered` and the bounce is newer than the `Delivery`;
   - current `Complaint` and the bounce is not newer than the `Complaint`;
   - current `SoftBounce` of the same attempt is a `TransientFailure`.
5. **Incoming `TransientFailure` on a provisional `SoftBounce` of the same attempt** → `reconcile`; provisional entries newer than the failure are removed from the history.
6. **Compared pairs**: `Delivered` → `SoftBounce` / `HardBounce` / `Complaint`, and `SoftBounce` → `SoftBounce`. An incoming event older than `updatedAt` → `blocked`; otherwise → `status`. A `TransientFailure`, permanent bounce or complaint can replace an `AutoReply`-inferred delivery regardless of timestamp: the time of the reply is not a delivery timestamp.
7. **Any other pair** → `status` (legacy last-write behaviour, no ordering guarantee).

### Expected results by arrival order

Same attempt and recipient, `t1 < t2 < t3` are SES timestamps. Each row holds for every arrival order of its events.

| SES events | Final status | Visible history (besides `Queued`, `Dispatched`) |
| --- | --- | --- |
| `Delivery@t1`, `AutoReply@t2` | `Delivered` (`updatedAt = t1`) | `Delivered@t1` |
| `TransientAmbiguous@t1`, `AutoReply@t2` | `Delivered` (`updatedAt = t2`) | `Delivered@t2` with reason `AutoReply` |
| `Delivery@t1`, `TransientAmbiguous@t2` | `Delivered` (`updatedAt = t1`) | `Delivered@t1` |
| `Delivery@t1`, `SesUndetermined@t2` | `Delivered` (`updatedAt = t1`) | `Delivered@t1` |
| `Delivery@t1`, `TransientFailure@t2` | `SoftBounce` (`updatedAt = t2`) | `Delivered@t1`, `SoftBounce@t2` |
| `Delivery@t1`, `TransientFailure@t2`, `TransientAmbiguous@t3` | `SoftBounce` | the ambiguous bounce never overrides the explicit failure |
| `Delivery@t1`, provisional bounce `@t2`, `Complaint@t3` | `Complaint` | the bounce never overrides the `Complaint` |
| `Delivery@t1`, `Permanent@t2` | `HardBounce` | `Delivered@t1`, `HardBounce@t2` |

Until all events have arrived, an intermediate status can be visible (for example `SoftBounce` from a provisional bounce received before its `Delivery`).

## Invariants

Keep these true when changing the flow:

- `status`, `updatedAt` and the history entry of a status change are written in one conditional DynamoDB update.
- A history-only write never changes `status` or `updatedAt`.
- `changedAt` values are never rewritten; only superseded provisional bounces and inferred deliveries replaced by a real `Delivery` are removed.
- A provisional bounce never overrides an `AutoReply`-inferred delivery or a confirmed `Delivery` with a different timestamp, a newer `Complaint` or an explicit `TransientFailure` of the same attempt.
- A `Delivery` never overrides `HardBounce`, `Complaint` or `Rejected`.
- Redelivery of the same SES event never duplicates history entries.
- No soft bounce path returns the record to `Queued` or schedules a resend.

## Processing and persistence

[emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts) and [email.repository.ts](../../src/onemail/om-lambda-config-set-processor/src/repositories/email.repository.ts):

1. Validate the SQS/EventBridge record; unknown event types are ignored.
2. Look up the record via the `providerMessageId` GSI, then re-read it with a consistent read. A missing record is retried up to `EMAIL_NOT_FOUND_MAX_ATTEMPTS`, then discarded.
3. Drop duplicates. If the record is `Queued` (legacy resend still in flight), drop the event.
4. Plan the transition and write it with a condition on the read snapshot (`status`, `updatedAt`, `providerMessageId`, history). On a conflict, re-read and re-plan (bounded retries).
5. Permanent bounces: blacklist recipients (best effort), except `UnsubscribedRecipient`.
6. Publish metrics. Ignored or not applied bounces use the `EmailSoftBounce` / `EmailHardBounce` metric with `outcome = Ignored` / `NotApplied`. `AutoReply` does not count as a bounce or as an `EmailDelivered` metric; the latter counts `Delivery` notifications.

Technical retries: after `INTERNAL_MAX_ATTEMPTS`, `Delivery` and `AutoReply` still follow the normal delivery transition rules using their SES timestamps. Any other event sets `EventProcessingFailed`, unless it is a soft bounce that is already superseded (dropped silently).

## Read side (`getStatus`)

[email.service.ts](../../src/onemail/om-ecs-dispatcher/src/services/email.service.ts) (`getEmailStatus`):

- History is sorted by `changedAt`, newest first, and exposes only `status`, `changedAt`, `reason`.
- The current status and each history entry's status are returned as stored.
- `attempts` is the number of `Dispatched` entries.

## Final statuses and retention

Final statuses are used to determine when attachments can be deleted. Keep these two lists in sync:

- `FINAL_EMAIL_STATUSES` in [constants.ts](../../src/onemail/om-lambda-email-retention/src/utils/constants.ts)
- `email_final_statuses` (DynamoDB Streams filter) in [99_locals.tf](../../src/infra/src/70_domains/onemail_app/99_locals.tf)

## Known limitations

- Events with identical timestamps are not explicitly ordered.
- Multiple distinct `TransientFailure` events for the same attempt can leave a history that depends on arrival order (final status is still `SoftBounce`).
- A `Delivery` newer than the current `SoftBounce` is blocked.
- A provisional bounce newer than a `Complaint` falls back to rule 7 and replaces it.
- Pairs not listed in rules 3–6 keep last-write behaviour without convergence guarantees.

## Code map

| Area | File |
| --- | --- |
| Status enum and record type | [emailStatusHistory.ts](../../src/onemail/om-common/src/types/emailStatusHistory.ts) |
| SES payload validation | [confSetEventItem.dto.ts](../../src/onemail/om-lambda-config-set-processor/src/dtos/confSetEventItem.dto.ts), [ses.type.ts](../../src/onemail/om-lambda-config-set-processor/src/types/ses.type.ts) |
| Event mapping, metrics, technical retries | [emailStatus.service.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts) |
| Transition matrix and reconciliation | [emailStatusTransition.ts](../../src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts) |
| Record lookup and conditional writes | [email.repository.ts](../../src/onemail/om-lambda-config-set-processor/src/repositories/email.repository.ts) |
| New record initialization (`updatedAt`) | [dbMapper.ts](../../src/onemail/om-ecs-dispatcher/src/utils/dbMapper.ts) |
| Sender statuses (`Dispatched`, `Rejected`, `DryRunError`) | [priority.service.ts](../../src/onemail/om-lambda-sender/src/services/priority.service.ts) |
| Dry-run recipient check | [dbMapper.ts](../../src/onemail/om-lambda-sender/src/utils/dbMapper.ts) |
| `getStatus` read model | [email.service.ts](../../src/onemail/om-ecs-dispatcher/src/services/email.service.ts) |
| Retention final statuses | [constants.ts](../../src/onemail/om-lambda-email-retention/src/utils/constants.ts), [99_locals.tf](../../src/infra/src/70_domains/onemail_app/99_locals.tf) |
| Ordering and reconciliation tests | [emailStatus.service.test.ts](../../src/onemail/om-lambda-config-set-processor/tests/services/emailStatus.service.test.ts) |

## References

- [Amazon SES now helps identify auto-replies in event notifications](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-ses-adds-autoreply-event/)
- [Monitoring SES events with Amazon EventBridge](https://docs.aws.amazon.com/ses/latest/dg/monitoring-eventbridge.html)
- [SES event publishing: contents of event data](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-firehose-contents.html)
