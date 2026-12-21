---
name: om-email-status-flow
description: Check and update the OneMail email status state machine document so it matches the code that writes, reconciles, reads, and retains email statuses.
---

# OneMail Email Status Flow Skill

## When to use
- A change touches how email statuses are written, reconciled, read, or retained (see [Sources of truth](#sources-of-truth)).
- A review asks whether `docs/graphs/onemail-email-status-state-machine.md` (or its `.html` version) is still accurate.
- Someone needs the email status flow explained and the document must be verified first.

## Target documents
- `docs/graphs/onemail-email-status-state-machine.md`: the source document. It describes the current behaviour of the code, not intentions or history. The code is the source of truth for behaviour.
- `docs/graphs/onemail-email-status-state-machine.html`: interactive version of the same content (clickable states, focus highlighting, side panel). It embeds the Markdown in `<script type="text/markdown" id="src">` and renders it in the browser, so its content must always equal the `.md`. Never edit the content directly in the HTML.

## Sources of truth

Paths are relative to the repository root. Each row lists the document sections that depend on the file.

| Code | Document sections |
| --- | --- |
| `src/onemail/om-common/src/types/emailStatusHistory.ts` (`EmailStatus`, `EmailEvent`, `EmailStatusHistoryItem`) | Statuses, Timestamps |
| `src/onemail/om-ecs-dispatcher/src/utils/dbMapper.ts` | Statuses (`Queued`), Timestamps (`updatedAt` initialization) |
| `src/onemail/om-lambda-sender/src/services/priority.service.ts` | Statuses, State diagram, Decision flows by outcome (Rejected, DryRunError) |
| `src/onemail/om-lambda-sender/src/utils/dbMapper.ts` (`checkDryRunRecipient`) | Decision flows by outcome (DryRunError) |
| `src/onemail/om-lambda-config-set-processor/src/services/emailStatus.service.ts` (`toStatusEvent`, `sqsEventHandler`, `checkIfMaxInternalAttemptsReached`, `reportIgnoredBounces`) | SES event mapping, Soft bounce classification, Processing and persistence, Decision flows by outcome (common flow, classification, HardBounce blacklist, EventProcessingFailed) |
| `src/onemail/om-lambda-config-set-processor/src/services/emailStatusTransition.ts` (`SoftBounceReason`, `isRepeatedEvent`, `planEmailStatusTransition` and helpers) | Transition rules, Decision flows by outcome, Expected results by arrival order, Invariants, Known limitations |
| `src/onemail/om-lambda-config-set-processor/src/repositories/email.repository.ts` | Timestamps (`unknown-timestamp`), Processing and persistence |
| `src/onemail/om-lambda-config-set-processor/src/utils/constants.ts` (`INTERNAL_MAX_ATTEMPTS`, `EMAIL_NOT_FOUND_MAX_ATTEMPTS`) | Processing and persistence |
| `src/onemail/om-lambda-config-set-processor/src/dtos/confSetEventItem.dto.ts`, `src/onemail/om-lambda-config-set-processor/src/types/ses.type.ts` | SES event mapping |
| `src/onemail/om-ecs-dispatcher/src/services/email.service.ts` (`getEmailStatus`) | Read side |
| `src/onemail/om-lambda-email-retention/src/utils/constants.ts` (`FINAL_EMAIL_STATUSES`), `src/infra/src/70_domains/onemail_app/99_locals.tf` (`email_final_statuses`) | Statuses (Final column), Final statuses and retention |
| `src/onemail/om-lambda-config-set-processor/tests/services/emailStatus.service.test.ts` | Expected results by arrival order |

If a new file starts writing or interpreting `EmailStatus` values, add it to this table and to the document **Code map**.

## Check procedure
1. Find what changed: `git --no-pager diff --stat <base>...HEAD` plus uncommitted changes (`git status --short`). Keep only files in [Sources of truth](#sources-of-truth). If none changed and no full check was requested, report that the document is not affected and stop.
2. Read the target document and the changed sources. For a full check, read all sources.
3. Rebuild the transition matrix from `planEmailStatusTransition`. For each current status (`Queued`, `Dispatched`, `Delivered` from `Delivery` or `AutoReply`, `SoftBounce` provisional, `SoftBounce` explicit, `HardBounce`, `Complaint`, `Rejected`, `EventProcessingFailed`, `DryRunError`) and each incoming event (`Delivery`, `AutoReply`, `TransientFailure`, `TransientAmbiguous`, `SesUndetermined`, `Permanent`, `Complaint`, `Reject` / `Rendering Failure`, technical retries exhausted), derive the outcome (`status`, `reconcile`, `history`, `ignored-bounce`, `blocked`) for newer/older timestamps and same/other attempt (`providerMessageId`).
4. Compare the matrix with **Transition rules**. In **Decision flows by outcome**, verify every check, branch and result against the code, including the function names cited above each diagram. Then compare the remaining sections with their sources.
5. Check that `FINAL_EMAIL_STATUSES` and `email_final_statuses` are identical and match the Final column for statuses produced by the current flow.
6. Check that every row in **Expected results by arrival order** is covered by a test. Report missing coverage; do not add tests unless asked.
7. Check that every relative link in the document resolves to an existing file.
8. Check that the HTML is in sync: `python3 .github/skills/om-email-status-flow/sync-html.py --check` must print `HTML already in sync`; otherwise report it.

## Discrepancy handling
- Document wrong, code intentional: update the document.
- Code looks like a regression of an **Invariant** or of a row in **Expected results by arrival order**: do not align the document to the code. Report it as a possible bug with file and line, and ask how to proceed.
- Unclear intent: report it as an open question; do not guess.
- New behaviour not backed by an explicit decision: document it, add it to **Known limitations**, and report it.

## Editing rules
- Keep the document in English, factual, and concise.
- In **Statuses**, list only statuses produced by the current flow.
- Keep the section order and headings; anchors are referenced by other sections.
- **State diagram** (`stateDiagram-v2`): keep one overview of the main status changes, using the top-to-bottom ELK layout to reduce crossed arrows.
- **Decision flows by outcome** (`flowchart TD`): one common processor flow, then one flow per final status (`SoftBounce` split into classification, provisional and explicit failure). Rounded node = incoming event; diamond = a check that exists in the code, phrased as a question; result nodes use the `applied` (green), `history` (blue) and `noop` (grey) classes. Above each diagram, cite the functions and files that implement its checks. Stay at the level of decisions, not code lines. Word result nodes in domain terms, saying what happens and why (e.g. "Delivery arrived after the bounce: SoftBounce kept"), not with internal plan kinds such as `blocked` or `reconcile`; write last-write results as "(overwrites, no time check)". Show only paths reachable by records created by the current code: leave out guards that exist only for legacy records (no `updatedAt`, history entries without `providerMessageId`, `Queued` records with a `providerMessageId`); document those in the text sections instead. A node that hands off to another flow or section names it and uses the `ref` class (dashed border); do not add `click` links, VS Code's Markdown preview does not follow them.
- Prefer simple Mermaid syntax; do not loop on syntax validation.
- Keep the **Code map** in sync with file moves or renames.
- After every change to the `.md`, sync the HTML with `python3 .github/skills/om-email-status-flow/sync-html.py`. Edit the HTML template (styles and interaction script) only when the interactive layer needs it, for example when a heading, the **Statuses** table columns, or a `ref` node label change in a way that breaks linking. The script maps state names to heading anchors, `ref` labels such as "X flow" to the `x` anchor, and reads the **Statuses** table by column (`Status`, `Set by`, `Final`, description last).

## Validation
- When the check depends on runtime behaviour, run `pnpm --filter om-lambda-config-set-processor test`.
- Never change code, tests, or infrastructure as part of a document update unless explicitly asked.

## Report format
1. `Scope`: compared base, sources considered, full or partial check.
2. `Discrepancies`: table with `Section`, `Document says`, `Code does`, `Evidence` (file:line), `Action` (updated / possible bug / open question), or `None`.
3. `Document changes`: summary of the edits, or `None`.
4. `Coverage gaps`: rows of the arrival-order table without a test, or `None`.
