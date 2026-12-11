# One Mail - Sender

An event-driven AWS Lambda responsible for the final delivery of messages from the queues.

## Accepted-send timeout PoC on existing dev resources

This experiment uses the normal onemail dev API with `dryRun=true`. The
dispatcher replaces the recipient with `success@simulator.amazonses.com` and
creates the real DynamoDB item and SQS message. The sender calls real SES.
After SES returns a MessageId, an opt-in hook records it on the email item and
throws `TimeoutError` for the first recorded success, before the calling
priority service can persist Dispatched.

SQS may redeliver the same message and SES may accept the email again. Two
distinct recorded SES MessageIds for the same email ID demonstrate repeated
acceptance toward the SES mailbox simulator, not duplicate delivery to a
normal mailbox. Real AWS API usage, permissions and applicable costs remain.

The SES fake has been removed. This hook reproduces ambiguity at the service
boundary after the SDK has returned successfully; it does not reproduce an
actual lost network response or a retry inside `sesClient.send()`. It is not
a bug fix or an exactly-once mechanism.

### 1. Reserve and prepare dev

Use the existing dev sender Lambda, high queue, table and logs. No new resource
is required. Do not run this in production.

1. Confirm account, region and resource identities and reserve a window with no
   ordinary traffic. Pause other producers.
2. Save the current deployed artifact/version, environment, IAM configuration,
   queue settings and mapping states for rollback.
3. Disable high and low event source mappings and let active invocations finish.
   Check for visible, in-flight, delayed and DLQ messages before changing code.
   Do not process an ordinary backlog with the hook enabled.
4. Keep the existing DynamoDB GetItem/UpdateItem permissions, KMS access and the
   real SES permissions required for the dev sender's configured identity,
   tenant, configuration set and region.
5. If an SES deny was introduced for the previous fake experiment, have the
   operator review and remove only that temporary control as appropriate for
   this real-SES experiment. Do not broaden ordinary SES permissions or change a
   shared role without reviewing the impact.
6. Confirm `ReportBatchItemFailures` on the high mapping, preferably batch size
   1, a finite redrive policy (at most 5 receives), and an appropriate visibility
   timeout (for example 60 seconds for a 10-second Lambda without batching).

While the hook is enabled, high sends that are not dry-run to the success
simulator are rejected before SES. Low sends are also rejected. These errors
remain retryable through the existing sender, so keep unrelated traffic paused
and stop the mapping if any appears.

### 2. Build and deploy

From the repository root:

```bash
pnpm run build:sender
pnpm --filter om-lambda-sender type-check
pnpm run package:sender
```

Do not deploy if a check fails. Deploy `om-lambda-sender.zip` to the existing dev
Lambda through the approved process, leaving the mappings disabled.
Preserve the handler and existing table, queue, bucket and SES configuration.

Remove the old `POC_SES_ENABLED` variable. Leaving it set to `true` deliberately
fails initialization: it must not silently switch a previous fake run to real
SES. Set:

```text
POC_ACCEPTED_TIMEOUT_ENABLED=true
POC_RUN_ID=run-001
AWS_MAX_ATTEMPTS=1
AWS_RETRY_MODE=standard
```

The run ID accepts 1-20 lowercase letters, digits or hyphens. AWS retry settings
also affect DynamoDB and other SDK clients. Record the previous values for
rollback. One SDK attempt simplifies the experiment, but the hook is outside
the SDK and does not exercise SDK-internal timeout retries in any configuration.

### 3. Make one normal high API request with dry-run enabled

Enable only the high mapping. In your existing dev API client, reuse the normal
base URL, authentication and a valid `x-tenant-name` header:

```text
POST /v1/emails/send/high?dryRun=true
Content-Type: application/json
x-tenant-name: <your dev tenant>
```

Example request (replace the placeholder addresses with addresses you control
that are accepted by the dev API):

```json
{
  "from": {
    "email": "sender@your-dev-domain.example"
  },
  "to": {
    "email": "recipient@your-controlled-domain.example"
  },
  "emailContent": {
    "subject": "Synthetic accepted-send timeout PoC",
    "html": "<p>Synthetic message</p>",
    "text": "Synthetic message"
  }
}
```

The API still validates the supplied recipient, but the dispatcher stores the
SES success simulator as the effective recipient. The sender/mittente must be
valid for real SES and the tenant must have a working dev configuration.
Do not use attachments, templates or the low endpoint for the first run.

Save the HTTP 202 response containing `requestId`. If the HTTP response is lost,
check for acceptance before resubmitting. A second API call creates a different
email; it does not demonstrate a retry of the original.

Do not insert DynamoDB items or publish SQS messages manually. No PoC attributes
or SES tags are required in the API body.

### 4. Observe the first acceptance and redelivery

Use the status API with the same tenant and authentication:

```text
GET /v1/emails/statuses?requestId=<returned requestId>
```

Find the generated `emailId` in the response and inspect that item in DynamoDB.
Alternatively use the existing request ID index, allowing for index propagation.

The hook automatically initializes:

- `pocRunId`: the configured experiment ID;
- `pocAcceptances`: a map keyed by actual SES MessageId;
- `pocTimeoutMessageId`: the first recorded MessageId.

The map uses MessageId keys so a retry of the DynamoDB ledger write does not
count the same SES success twice. Recording is capped at 20 distinct IDs.
Existing run ownership is preserved: use a new email for a new run.

Look in CloudWatch for `PoC real SES acceptance recorded` with
`injectTimeout: true`, followed by `POC_RESPONSE_LOST_AFTER_ACCEPTANCE`.
The priority service sees the injected error rather than a returned MessageId.
SQS can then redeliver after the visibility timeout. Do not manually poll SQS,
republish the message or repeat the API request to manufacture a duplicate.

A subsequent SES success is recorded with another MessageId and normally
returns to the priority service. A possible final item is:

```text
pocAcceptances:
  <real SES MessageId A>
  <real SES MessageId B>
pocTimeoutMessageId: A
status: Dispatched
providerMessageId: B
```

These are expected observations to verify, not guaranteed results. Two distinct
IDs for the same email prove repeated SES acceptance in this experiment.
One acceptance alone is not evidence of duplication.

SES event processing may also affect the final status after Dispatched. For
example, simulator delivery events can arrive; an event for the first MessageId
may lack the ordinary persisted providerMessageId correlation. Preserve the
timeline and do not infer acceptance counts from final status alone.

### 5. Treat incomplete evidence explicitly

An SES failure before a successful response is not an injected timeout. Check
identity/tenant/region permissions and SES errors without assuming reproduction.

A preparation or ledger error, Lambda termination, unexpected traffic or
acceptance-limit error makes the run incomplete. Disable the high mapping and
preserve the record/logs. In particular,
`POC_LEDGER_WRITE_FAILED_AFTER_SES_SUCCESS` means real SES already returned
success but the evidence could not be reliably persisted.

There is a gap between SES success and the ledger write: a crash can leave an
unrecorded acceptance. There is also a gap between recording the timeout marker
and throwing the error. Correlate logs and ledger; the marker alone does not
prove injection. The ledger shares the email item and is not an immutable,
independently secured provider audit store.

### 6. Ask Copilot for a minimal proposal

Supply the email ID and sanitized `pocAcceptances`, `pocTimeoutMessageId`,
`status`, `providerMessageId` and relevant logs, without credentials or payloads.

```text
Ho eseguito la PoC dry-run su onemail dev per l'email ID <EMAIL_ID>.
SES reale ha risposto verso il mailbox simulator; l'hook PoC genera
TimeoutError dopo il primo successo registrato.
Analizza il sender e le evidenze allegate, verifica se vi sono due accettazioni
per lo stesso ID e proponi una correzione minima degli esiti ambigui.
Non usare il ledger PoC nella soluzione e non modificare l'iniezione per
nascondere i duplicati. Mostrami la patch prima di applicarla.
Non eseguire operazioni AWS.
```

No automatic correction is included. Before accepting a proposed fix, also
verify normal success, timeout before acceptance and definite retryable
rejection. Those additional probes are not implemented by this hook. Zero
duplicates alone is insufficient if emails disappear or remain unaccounted for.

### 7. Stop and restore dev

Disable the high mapping and let active invocations finish. Export the
synthetic item and relevant logs; account for pending, delayed and DLQ work
before approved cleanup. Do not reset the ledger while retries are possible.

With mappings still disabled and no PoC work outstanding, restore the saved
artifact/configuration, retry settings and mapping/queue states through the
approved process. Remove `POC_ACCEPTED_TIMEOUT_ENABLED` and `POC_RUN_ID` (or
set the new flag to `false`). Resume ordinary producers only after restoration.
Do not disable the hook while a PoC backlog can still be processed: it removes
the dry-run-only guard and the deliberate error injection.
