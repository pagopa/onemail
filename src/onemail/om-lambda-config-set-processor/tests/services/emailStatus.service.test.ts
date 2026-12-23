import type { EmailStatusHistoryItem } from 'om-common/types';

import { sqsEventHandler } from '#services/emailStatus.service';
import { SoftBounceClassification } from '#services/emailStatusTransition';
import {
  CapitalizedSesBounceSubType,
  CapitalizedSesBounceType,
  CapitalizedSesConfigurationSetEventType,
} from '#types/ses.type';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { RetryableEventError } from 'om-common/errors';
import { EmailStatus } from 'om-common/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  makeBounceEvent,
  makeComplaintEvent,
  makeDeliveryEvent,
  makeEmailStatusHistoryItem,
  makeQueueRecord,
  makeRejectEvent,
  makeRenderingFailureEvent,
} from '../__helpers__/fixtures.js';

const { dynamoSend, publishMetrics, addToBlacklist } = vi.hoisted(() => ({
  dynamoSend: vi.fn(),
  publishMetrics: vi.fn(),
  addToBlacklist: vi.fn(),
}));
vi.mock('#connectors/dynamo.connector', () => ({
  dynamoClient: { send: dynamoSend },
}));
vi.mock('#config/env', () => ({
  default: {
    aws: { emailDbTable: 'email-table', emailDbMessageIdGSI: 'message-id-gsi' },
  },
}));
vi.mock('#repositories/blacklist.repository', () => ({ addToBlacklist }));
vi.mock('om-common/repositories', () => ({
  ConfigSetProcessorMetricName: Object.fromEntries(
    [
      'EmailNotFound',
      'InvalidRecord',
      'EmailDelivered',
      'EmailSoftBounce',
      'EmailHardBounce',
      'EmailComplaint',
      'EmailRejected',
      'EmailRenderingFailure',
      'ExhaustedInternalRetries',
      'EmailAlreadyQueued',
    ].map((name) => [name, name]),
  ),
  publishMetrics,
}));

const providerMessageId = 'ses-msg-1';
const deliveryTime = '2025-01-01T10:00:00Z';
const failureTime = '2025-01-01T11:00:00Z';
const ambiguousTime = '2025-01-01T12:00:00Z';
const delivery = makeDeliveryEvent(providerMessageId, deliveryTime);
const makeSoftBounce = (
  kind: 'failure' | 'ambiguous' | 'undetermined',
  changedAt = kind === 'failure' ? failureTime : ambiguousTime,
  feedbackId: string = kind,
) => {
  const event = makeBounceEvent(
    providerMessageId,
    kind === 'undetermined'
      ? CapitalizedSesBounceType.Undetermined
      : CapitalizedSesBounceType.Transient,
    CapitalizedSesBounceSubType.AttachmentRejected,
    changedAt,
    'hop count exceeded: possible mail loop',
  );
  if (event.eventType !== CapitalizedSesConfigurationSetEventType.Bounce)
    throw new Error('Expected bounce fixture');
  event.bounce.feedbackId = feedbackId;
  event.bounce.bouncedRecipients = [
    { emailAddress: 'other@example.com', action: 'failed' },
    ...event.bounce.bouncedRecipients.map((recipient) =>
      kind === 'failure'
        ? {
            ...recipient,
            emailAddress: 'User Name <USER@EXAMPLE.COM>',
            action: 'failed',
          }
        : recipient,
    ),
  ];
  return event;
};

const failure = makeSoftBounce('failure');
const ambiguous = makeSoftBounce('ambiguous');
const undetermined = makeSoftBounce('undetermined');

const startAt = (status: EmailStatus, updatedAt = '2025-01-01T09:00:00Z') =>
  makeEmailStatusHistoryItem({
    status,
    updatedAt,
    providerMessageId,
    history: [{ status, changedAt: updatedAt }],
  });
let email: EmailStatusHistoryItem | undefined;

beforeEach(() => {
  email = startAt(EmailStatus.Dispatched);
  addToBlacklist.mockResolvedValue(undefined);
  dynamoSend.mockImplementation(
    async (command: QueryCommand | GetCommand | UpdateCommand) => {
      if (command instanceof QueryCommand)
        return { Items: email ? [{ emailId: email.emailId }] : [] };
      if (command instanceof GetCommand) return { Item: email };
      if (!email || !(command instanceof UpdateCommand))
        throw new Error('Unexpected DynamoDB command');
      const values = command.input.ExpressionAttributeValues ?? {};
      email = {
        ...email,
        history: values[':history'],
        status: values[':status'] ?? email.status,
        updatedAt: values[':updatedAt'] ?? email.updatedAt,
      };
      return {};
    },
  );
});

const outcomes = () =>
  email?.history
    .filter(({ status }) => status !== EmailStatus.Dispatched)
    .map(({ status, changedAt, classification }) => ({
      status,
      changedAt,
      classification,
    }))
    .sort((a, b) => Date.parse(b.changedAt) - Date.parse(a.changedAt));
const deliveryOutcome = {
  status: EmailStatus.Delivered,
  changedAt: deliveryTime,
};
const failureOutcome = {
  status: EmailStatus.SoftBounce,
  changedAt: failureTime,
  classification: SoftBounceClassification.Failure,
};
const delivered = async () => sqsEventHandler(makeQueueRecord(delivery));
const ignoredMetric = {
  name: 'EmailSoftBounce',
  dimensions: {
    tenantName: 'tenant-1',
    clientId: 'client-1',
    outcome: 'Ignored',
  },
};

describe('SES status reconciliation', () => {
  it.each([
    { event: failure, classification: SoftBounceClassification.Failure },
    { event: ambiguous, classification: SoftBounceClassification.Ambiguous },
    {
      event: undetermined,
      classification: SoftBounceClassification.Ambiguous,
    },
  ])(
    'records a soft bounce from Dispatched as $classification with the SES reason',
    async ({ event, classification }) => {
      email = startAt(EmailStatus.Dispatched, '2025-01-01T13:00:00Z');
      await sqsEventHandler(makeQueueRecord(event));
      expect(email).toMatchObject({
        status: EmailStatus.SoftBounce,
        updatedAt: event.bounce.timestamp,
      });
      expect(outcomes()).toEqual([
        {
          status: EmailStatus.SoftBounce,
          changedAt: event.bounce.timestamp,
          classification,
        },
      ]);
      expect(email?.history.at(-1)?.reason).toBe(
        CapitalizedSesBounceSubType.AttachmentRejected,
      );
      expect(addToBlacklist).not.toHaveBeenCalled();
    },
  );

  it.each([
    [delivery, ambiguous],
    [ambiguous, delivery],
    [delivery, undetermined],
    [undetermined, delivery],
  ])(
    'converges on Delivered with no provisional history in either order',
    async (first, second) => {
      for (const event of [first, second, first, second])
        await sqsEventHandler(makeQueueRecord(event));
      expect(email).toMatchObject({
        status: EmailStatus.Delivered,
        updatedAt: deliveryTime,
      });
      expect(outcomes()).toEqual([deliveryOutcome]);
      expect(publishMetrics).toHaveBeenCalledWith([ignoredMetric]);
    },
  );

  it('moves a provisional bounce to Delivered when a Delivery with a later SES timestamp arrives', async () => {
    const later = '2025-01-01T13:00:00Z';
    for (const event of [
      ambiguous,
      makeDeliveryEvent(providerMessageId, later),
    ])
      await sqsEventHandler(makeQueueRecord(event));
    expect(email).toMatchObject({
      status: EmailStatus.Delivered,
      updatedAt: later,
    });
  });

  it.each([
    [delivery, failure],
    [failure, delivery],
  ])(
    'keeps early Delivery and explicit failure in history without duplicates',
    async (first, second) => {
      for (const event of [first, second, first, second])
        await sqsEventHandler(makeQueueRecord(event));
      expect(email).toMatchObject({
        status: EmailStatus.SoftBounce,
        updatedAt: failureTime,
      });
      expect(outcomes()).toEqual([failureOutcome, deliveryOutcome]);
    },
  );

  it.each([
    [delivery, failure, ambiguous],
    [delivery, ambiguous, failure],
    [failure, delivery, ambiguous],
    [failure, ambiguous, delivery],
    [ambiguous, delivery, failure],
    [ambiguous, failure, delivery],
    [makeSoftBounce('ambiguous', '2025-01-01T10:30:00Z'), failure, delivery],
    [undetermined, failure, delivery],
  ])(
    'converges on explicit failure and removes superseded ambiguity',
    async (...events) => {
      for (const event of [...events, ...events])
        await sqsEventHandler(makeQueueRecord(event));
      expect(email).toMatchObject({
        status: EmailStatus.SoftBounce,
        updatedAt: failureTime,
      });
      expect(outcomes()).toEqual([failureOutcome, deliveryOutcome]);
      expect(publishMetrics).toHaveBeenCalledWith([ignoredMetric]);
    },
  );

  it('keeps distinct explicit failures with the same reason when both become the current outcome', async () => {
    const later = makeSoftBounce(
      'failure',
      '2025-01-01T11:30:00Z',
      'failure-2',
    );
    for (const event of [
      ambiguous,
      failure,
      undetermined,
      later,
      delivery,
      later,
      failure,
    ]) {
      await sqsEventHandler(makeQueueRecord(event));
    }
    expect(email?.updatedAt).toBe(later.bounce.timestamp);
    expect(outcomes()).toEqual([
      { ...failureOutcome, changedAt: later.bounce.timestamp },
      failureOutcome,
      deliveryOutcome,
    ]);
  });

  it.each([
    EmailStatus.Complaint,
    EmailStatus.HardBounce,
    EmailStatus.Rejected,
    EmailStatus.NonRetryableSoftBounce,
  ])('does not add Delivery or change status for %s', async (status) => {
    email = startAt(status);
    const before = email;
    await delivered();
    expect(email).toBe(before);
  });

  it.each([undefined, 'Undetermined', 'MailboxFull'])(
    'does not interpret legacy reason %s as provisional',
    async (reason) => {
      email = startAt(EmailStatus.SoftBounce, ambiguousTime);
      email.history[0].reason = reason;
      const before = email;
      await delivered();
      expect(email).toBe(before);
    },
  );

  it('accepts a Delivery that occurred before the sender persisted Dispatched', async () => {
    email = startAt(EmailStatus.Dispatched, '2025-01-01T10:00:00.010Z');
    await delivered();
    expect(email).toMatchObject({
      status: EmailStatus.Delivered,
      updatedAt: deliveryTime,
    });
  });

  it.each([
    {
      event: makeBounceEvent(
        providerMessageId,
        undefined,
        undefined,
        failureTime,
      ),
      status: EmailStatus.HardBounce,
    },
    {
      event: makeComplaintEvent(providerMessageId, failureTime, 'abuse'),
      status: EmailStatus.Complaint,
    },
  ])(
    'applies a subsequent $status but ignores the same outcome if it predates Delivery',
    async ({ event, status }) => {
      email = startAt(EmailStatus.Delivered, ambiguousTime);
      const before = email;
      await sqsEventHandler(makeQueueRecord(event));
      expect(email).toBe(before);

      email = startAt(EmailStatus.Delivered, deliveryTime);
      await sqsEventHandler(makeQueueRecord(event));
      expect(email).toMatchObject({ status, updatedAt: failureTime });
    },
  );

  it('does not apply the new time comparison to unlisted outcome pairs', async () => {
    email = startAt(EmailStatus.HardBounce, ambiguousTime);
    await sqsEventHandler(
      makeQueueRecord(makeComplaintEvent(providerMessageId, failureTime)),
    );
    expect(email).toMatchObject({
      status: EmailStatus.Complaint,
      updatedAt: failureTime,
    });
  });
});

describe('SES Transient AutoReply', () => {
  const autoReplyTime = '2025-01-01T11:30:00Z';
  const autoReply = makeBounceEvent(
    providerMessageId,
    CapitalizedSesBounceType.Transient,
    CapitalizedSesBounceSubType.AutoReply,
    autoReplyTime,
  );
  if (autoReply.eventType !== CapitalizedSesConfigurationSetEventType.Bounce)
    throw new Error('Expected bounce fixture');
  autoReply.mail.timestamp = deliveryTime;
  autoReply.bounce.bouncedRecipients[0].action = 'failed';

  const inferredDelivery = {
    status: EmailStatus.Delivered,
    changedAt: autoReplyTime,
    classification: 'AutoReply',
  };
  const expectInferredDelivery = () => {
    expect(email).toMatchObject({
      status: EmailStatus.Delivered,
      updatedAt: autoReplyTime,
    });
    expect(outcomes()).toEqual([inferredDelivery]);
  };

  it('infers delivery from Dispatched even when the recipient DSN says failed', async () => {
    await sqsEventHandler(makeQueueRecord(autoReply));
    await sqsEventHandler(makeQueueRecord(autoReply));

    expectInferredDelivery();
    expect(publishMetrics).not.toHaveBeenCalled();
    expect(addToBlacklist).not.toHaveBeenCalled();
  });

  it.each([
    {
      time: 'earlier',
      bounce: makeSoftBounce('ambiguous', deliveryTime),
    },
    { time: 'later', bounce: undetermined },
  ])(
    'reconciles an $time provisional bounce when AutoReply arrives second',
    async ({ bounce }) => {
      await sqsEventHandler(makeQueueRecord(bounce));
      expect(email?.status).toBe(EmailStatus.SoftBounce);

      for (const event of [autoReply, bounce, autoReply])
        await sqsEventHandler(makeQueueRecord(event));

      expectInferredDelivery();
    },
  );

  it.each([
    { time: 'earlier', bounce: makeSoftBounce('undetermined', deliveryTime) },
    { time: 'later', bounce: ambiguous },
  ])(
    'ignores a provisional bounce with an $time SES timestamp after inferring delivery',
    async ({ bounce }) => {
      for (const event of [autoReply, bounce, autoReply, bounce])
        await sqsEventHandler(makeQueueRecord(event));

      expectInferredDelivery();
      expect(publishMetrics).toHaveBeenCalledWith([ignoredMetric]);
    },
  );

  it.each([deliveryTime, autoReplyTime, ambiguousTime])(
    'replaces inferred delivery with real Delivery at %s without duplicate history or metrics',
    async (changedAt) => {
      await sqsEventHandler(makeQueueRecord(autoReply));
      expectInferredDelivery();

      const realDelivery = makeDeliveryEvent(providerMessageId, changedAt);
      for (const event of [realDelivery, autoReply, realDelivery])
        await sqsEventHandler(makeQueueRecord(event));

      expect(email).toMatchObject({
        status: EmailStatus.Delivered,
        updatedAt: changedAt,
      });
      expect(outcomes()).toEqual([{ ...deliveryOutcome, changedAt }]);
      expect(publishMetrics).toHaveBeenCalledTimes(1);
      expect(publishMetrics).toHaveBeenCalledWith([
        expect.objectContaining({ name: 'EmailDelivered' }),
      ]);
    },
  );

  it('leaves a previously applied real Delivery unchanged', async () => {
    await delivered();
    const before = email;

    await sqsEventHandler(makeQueueRecord(autoReply));

    expect(email).toBe(before);
    expect(outcomes()).toEqual([deliveryOutcome]);
    expect(publishMetrics).toHaveBeenCalledTimes(1);
  });

  it.each([
    EmailStatus.Complaint,
    EmailStatus.HardBounce,
    EmailStatus.Rejected,
    EmailStatus.NonRetryableSoftBounce,
  ])('does not overwrite %s', async (status) => {
    email = startAt(status);
    const before = email;

    await sqsEventHandler(makeQueueRecord(autoReply));

    expect(email).toBe(before);
    expect(publishMetrics).not.toHaveBeenCalled();
    expect(addToBlacklist).not.toHaveBeenCalled();
  });

  it.each([
    { first: 'AutoReply', events: [autoReply, failure] },
    { first: 'explicit failure', events: [failure, autoReply] },
  ])(
    'preserves explicit failure with an older SES timestamp when $first arrives first',
    async ({ events }) => {
      for (const event of [...events, ...events])
        await sqsEventHandler(makeQueueRecord(event));

      expect(email).toMatchObject({
        status: EmailStatus.SoftBounce,
        updatedAt: failureTime,
      });
      expect(
        outcomes()?.filter(({ status }) => status === EmailStatus.SoftBounce),
      ).toEqual([failureOutcome]);
    },
  );
});

describe('provisional bounce after Complaint', () => {
  const complaintTime = '2025-01-01T13:00:00Z';
  const latestComplaint = makeComplaintEvent(providerMessageId, complaintTime);

  it.each([
    [delivery, ambiguous, latestComplaint],
    [delivery, latestComplaint, ambiguous],
    [ambiguous, delivery, latestComplaint],
    [ambiguous, latestComplaint, delivery],
    [latestComplaint, delivery, ambiguous],
    [latestComplaint, ambiguous, delivery],
  ])(
    'preserves the latest Complaint regardless of event arrival order',
    async (...events) => {
      for (const event of events) await sqsEventHandler(makeQueueRecord(event));
      expect(email).toMatchObject({
        status: EmailStatus.Complaint,
        updatedAt: complaintTime,
      });
    },
  );
});

describe('existing event processing', () => {
  it('unwraps EventBridge details and ignores unknown event types', async () => {
    await sqsEventHandler({
      ...makeQueueRecord(delivery),
      body: JSON.stringify({ detail: delivery }),
    });
    expect(email?.status).toBe(EmailStatus.Delivered);
    dynamoSend.mockClear();
    await sqsEventHandler({
      ...makeQueueRecord(delivery),
      body: JSON.stringify({ eventType: 'Send' }),
    });
    expect(dynamoSend).not.toHaveBeenCalled();
    expect(publishMetrics).not.toHaveBeenCalledWith([
      { name: 'InvalidRecord' },
    ]);
  });

  it.each(['', 'not-json', '{"eventType":"Delivery"}'])(
    'rejects invalid records without hitting DynamoDB (%s)',
    async (body) => {
      await sqsEventHandler({ ...makeQueueRecord(delivery), body });
      expect(dynamoSend).not.toHaveBeenCalled();
      expect(publishMetrics).toHaveBeenCalledWith([{ name: 'InvalidRecord' }]);
    },
  );

  const withAttempt = (event: typeof delivery, attempt: number) => ({
    ...makeQueueRecord(event),
    attributes: {
      ...makeQueueRecord(event).attributes,
      ApproximateReceiveCount: String(attempt),
    },
  });

  it('retries a missing record through the receive-count limit, then discards it', async () => {
    email = undefined;
    await expect(
      sqsEventHandler(withAttempt(delivery, 3)),
    ).rejects.toBeInstanceOf(RetryableEventError);
    await expect(
      sqsEventHandler(withAttempt(delivery, 4)),
    ).resolves.toBeUndefined();
    expect(publishMetrics).toHaveBeenCalledWith([
      { name: 'ExhaustedInternalRetries' },
    ]);
  });

  it('retains the Queued guard for legacy resends', async () => {
    email = startAt(EmailStatus.Queued);
    const before = email;
    await delivered();
    expect(email).toBe(before);
    expect(publishMetrics).toHaveBeenCalledWith([
      { name: 'EmailAlreadyQueued' },
    ]);
  });

  it.each([
    EmailStatus.Dispatched,
    EmailStatus.Delivered,
    EmailStatus.Queued,
    EmailStatus.Complaint,
  ])(
    'preserves technical retry exhaustion on %s for non-Delivery',
    async (status) => {
      email = startAt(status);
      await sqsEventHandler(withAttempt(failure, 4));
      expect(email?.status).toBe(EmailStatus.EventProcessingFailed);
      expect(email?.history.at(-1)?.reason).toBe(
        'Max internal event processing retries exceeded',
      );
    },
  );

  it('uses the SES timestamp when technical retries are exhausted for Delivery', async () => {
    await sqsEventHandler(withAttempt(delivery, 4));
    expect(email).toMatchObject({
      status: EmailStatus.Delivered,
      updatedAt: deliveryTime,
    });
  });

  it('does not turn a duplicate bounce into EventProcessingFailed after receive-count exhaustion', async () => {
    await sqsEventHandler(withAttempt(failure, 3));
    await sqsEventHandler(withAttempt(failure, 4));
    expect(outcomes()).toEqual([failureOutcome]);
  });

  it('does not turn a replay of a discarded ambiguous bounce into EventProcessingFailed', async () => {
    await sqsEventHandler(withAttempt(ambiguous, 1));
    await delivered();
    await sqsEventHandler(withAttempt(ambiguous, 4));
    expect(outcomes()).toEqual([deliveryOutcome]);
  });

  it('logs and drops an invalid SES timestamp as an invalid record', async () => {
    await sqsEventHandler(
      makeQueueRecord(makeDeliveryEvent(providerMessageId, 'not-a-date')),
    );
    expect(dynamoSend).not.toHaveBeenCalled();
    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'InvalidRecord' }]);
  });

  it('propagates unexpected writes to the technical retry handler', async () => {
    const error = new Error('DynamoDB unavailable');
    dynamoSend
      .mockResolvedValueOnce({ Items: [{ emailId: email?.emailId }] })
      .mockResolvedValueOnce({ Item: email })
      .mockRejectedValueOnce(error);
    await expect(delivered()).rejects.toBe(error);
  });

  it('does not blacklist or publish a hard-bounce metric for topic opt-outs', async () => {
    await sqsEventHandler(
      makeQueueRecord(
        makeBounceEvent(
          providerMessageId,
          undefined,
          CapitalizedSesBounceSubType.UnsubscribedRecipient,
          failureTime,
        ),
      ),
    );
    expect(email?.status).toBe(EmailStatus.HardBounce);
    expect(addToBlacklist).not.toHaveBeenCalled();
    expect(publishMetrics).not.toHaveBeenCalled();
  });

  it('blacklists all permanent bounce recipients and keeps writes best effort', async () => {
    addToBlacklist.mockRejectedValueOnce(new Error('blacklist unavailable'));
    await sqsEventHandler(
      makeQueueRecord(
        makeBounceEvent(
          providerMessageId,
          undefined,
          undefined,
          failureTime,
          undefined,
          ['a@example.com', 'b@example.com'],
        ),
      ),
    );
    expect(email?.status).toBe(EmailStatus.HardBounce);
    expect(addToBlacklist.mock.calls).toEqual([
      [{ emailAddress: 'a@example.com', tenantName: 'tenant-1' }],
      [{ emailAddress: 'b@example.com', tenantName: 'tenant-1' }],
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'EmailHardBounce' }),
    ]);
  });

  it.each([
    {
      event: makeRejectEvent(providerMessageId, null),
      reason: 'Bad content',
      metric: 'EmailRejected',
    },
    {
      event: makeRejectEvent(providerMessageId, 'Unsafe content'),
      reason: 'Unsafe content',
      metric: 'EmailRejected',
    },
    {
      event: makeRenderingFailureEvent(providerMessageId),
      reason: 'Template rendering failure "my-template": missing variable',
      metric: 'EmailRenderingFailure',
    },
    {
      event: makeRenderingFailureEvent(providerMessageId, 'template', null),
      reason: 'Template rendering failure "template"',
      metric: 'EmailRenderingFailure',
    },
  ])(
    'preserves $metric mapping and reason',
    async ({ event, reason, metric }) => {
      await sqsEventHandler(makeQueueRecord(event));
      expect(email?.history.at(-1)).toMatchObject({
        status: EmailStatus.Rejected,
        changedAt: event.mail.timestamp,
        reason,
      });
      expect(publishMetrics).toHaveBeenCalledWith([
        expect.objectContaining({ name: metric }),
      ]);

      publishMetrics.mockClear();
      await sqsEventHandler(makeQueueRecord(event)); // redelivery
      expect(publishMetrics).not.toHaveBeenCalled();
    },
  );
});

describe('hard bounce blacklist ordering', () => {
  it('blacklists a hard bounce even when saving the status fails', async () => {
    dynamoSend.mockImplementation(
      async (command: QueryCommand | GetCommand | UpdateCommand) => {
        if (command instanceof QueryCommand)
          return { Items: [{ emailId: email?.emailId }] };
        if (command instanceof GetCommand) return { Item: email };
        throw new Error('DynamoDB unavailable');
      },
    );
    await expect(
      sqsEventHandler(
        makeQueueRecord(
          makeBounceEvent(
            providerMessageId,
            undefined,
            undefined,
            failureTime,
            undefined,
            ['a@example.com'],
          ),
        ),
      ),
    ).rejects.toThrow('DynamoDB unavailable');
    expect(addToBlacklist).toHaveBeenCalledWith({
      emailAddress: 'a@example.com',
      tenantName: 'tenant-1',
    });
  });
});
