import {
  batchUpdateEmailStatuses,
  findEmailByProviderMessageId,
  updateEmailStatus,
} from '#repositories/email.repository';
import { SoftBounceReason } from '#services/emailStatusTransition';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { RetryableEventError } from 'om-common/errors';
import { EmailStatus } from 'om-common/types';
import { describe, expect, it, vi } from 'vitest';

import { expectCommandInput } from '../../../testing/commandAssertions.js';
import { makeEmailStatusHistoryItem } from '../__helpers__/fixtures.js';

const dynamoSend = vi.hoisted(() => vi.fn());
const publishMetrics = vi.hoisted(() => vi.fn());

vi.mock('#connectors/dynamo.connector', () => ({
  dynamoClient: { send: dynamoSend },
}));
vi.mock('#config/env', () => ({
  default: {
    aws: {
      emailDbTable: 'email-table',
      emailDbMessageIdGSI: 'message-id-gsi',
    },
  },
}));
vi.mock('om-common/repositories', () => ({
  ConfigSetProcessorMetricName: {
    EmailNotFound: 'EmailNotFound',
  },
  publishMetrics,
}));

describe('findEmailByProviderMessageId', () => {
  it('looks up the email ID in the GSI, then uses a strongly consistent base-table read', async () => {
    const email = makeEmailStatusHistoryItem({
      providerMessageId: 'ses-msg-1',
    });
    dynamoSend
      .mockResolvedValueOnce({ Items: [{ emailId: email.emailId }] })
      .mockResolvedValueOnce({ Item: email });

    const result = await findEmailByProviderMessageId('ses-msg-1');

    expect(result).toEqual(email);
    expectCommandInput(
      dynamoSend,
      {
        TableName: 'email-table',
        IndexName: 'message-id-gsi',
        KeyConditionExpression: '#providerMessageId = :providerMessageId',
        ExpressionAttributeValues: { ':providerMessageId': 'ses-msg-1' },
        Limit: 1,
      },
      0,
    );
    expectCommandInput(
      dynamoSend,
      {
        TableName: 'email-table',
        Key: { emailId: email.emailId },
        ConsistentRead: true,
      },
      1,
    );
    expect(publishMetrics).not.toHaveBeenCalled();
  });

  it('does not process a stale GSI hit after a legacy resend changes provider IDs', async () => {
    dynamoSend
      .mockResolvedValueOnce({ Items: [{ emailId: 'email-1' }] })
      .mockResolvedValueOnce({
        Item: makeEmailStatusHistoryItem({ providerMessageId: 'new-id' }),
      });

    await expect(
      findEmailByProviderMessageId('old-id'),
    ).resolves.toBeUndefined();
    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'EmailNotFound' }]);
  });

  it('returns undefined and publishes EmailNotFound when no item exists', async () => {
    dynamoSend.mockResolvedValue({ Items: [] });

    const result = await findEmailByProviderMessageId('unknown-msg');

    expect(result).toBeUndefined();
    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'EmailNotFound' }]);
  });

  it('returns undefined and publishes EmailNotFound when Items is undefined', async () => {
    dynamoSend.mockResolvedValue({});

    const result = await findEmailByProviderMessageId('unknown-msg');

    expect(result).toBeUndefined();
    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'EmailNotFound' }]);
  });
});

describe('updateEmailStatus', () => {
  const providerMessageId = 'ses-msg-1';
  const delivery = {
    status: EmailStatus.Delivered,
    changedAt: '2025-06-01T12:00:00Z',
    providerMessageId,
  };
  const failure = {
    status: EmailStatus.SoftBounce,
    changedAt: '2025-06-01T13:00:00+00:00',
    reason: SoftBounceReason.Failure,
    providerMessageId,
    feedbackId: 'failure-1',
  };
  const softBounced = makeEmailStatusHistoryItem({
    providerMessageId,
    status: failure.status,
    updatedAt: failure.changedAt,
    history: [failure],
  });
  const conflict = new ConditionalCheckFailedException({
    $metadata: {},
    message: 'Conflict',
  });

  it('atomically writes status, SES timestamp and history against the legacy snapshot', async () => {
    const provisional = { ...failure, reason: SoftBounceReason.Ambiguous };
    const legacy = {
      ...softBounced,
      updatedAt: undefined,
      history: [provisional],
    };
    dynamoSend.mockResolvedValueOnce({});

    await expect(updateEmailStatus(legacy, delivery)).resolves.toEqual({
      kind: 'status',
      ignoredBounces: [provisional],
    });

    expectCommandInput(
      dynamoSend,
      {
        UpdateExpression:
          'SET #history = :history, #status = :status, #updatedAt = :updatedAt',
        ConditionExpression:
          '#providerMessageId = :previous_providerMessageId AND #status = :previous_status AND attribute_not_exists(#updatedAt) AND #history = :previous_history',
        ExpressionAttributeValues: {
          ':history': [delivery],
          ':status': EmailStatus.Delivered,
          ':updatedAt': delivery.changedAt,
          ':previous_providerMessageId': providerMessageId,
          ':previous_status': EmailStatus.SoftBounce,
          ':previous_history': [provisional],
        },
      },
      0,
    );
  });

  it('only writes history for early Delivery on known failure and replans after a history-only race', async () => {
    const racingHistory = [
      failure,
      { ...delivery, changedAt: '2025-06-01T11:00:00Z' },
    ];
    dynamoSend
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({
        Item: { ...softBounced, history: racingHistory },
      })
      .mockResolvedValueOnce({});

    await expect(
      updateEmailStatus(softBounced, delivery),
    ).resolves.toMatchObject({ kind: 'history' });
    expectCommandInput(
      dynamoSend,
      {
        UpdateExpression: 'SET #history = :history',
        ConditionExpression:
          '#providerMessageId = :previous_providerMessageId AND #status = :previous_status AND #updatedAt = :previous_updatedAt AND #history = :previous_history',
        ExpressionAttributeValues: {
          ':history': [...racingHistory, delivery],
          ':previous_providerMessageId': providerMessageId,
          ':previous_status': EmailStatus.SoftBounce,
          ':previous_updatedAt': failure.changedAt,
          ':previous_history': racingHistory,
        },
      },
      2,
    );
  });

  it('does not retry a stale Delivery write if a Complaint wins the race', async () => {
    const dispatched = { ...softBounced, status: EmailStatus.Dispatched };
    dynamoSend.mockRejectedValueOnce(conflict).mockResolvedValueOnce({
      Item: { ...softBounced, status: EmailStatus.Complaint },
    });

    await expect(
      updateEmailStatus(dispatched, delivery),
    ).resolves.toMatchObject({ kind: 'blocked' });
    expect(dynamoSend).toHaveBeenCalledTimes(2);
  });

  it('does not duplicate Delivery if the same history-only update wins the race', async () => {
    dynamoSend.mockRejectedValueOnce(conflict).mockResolvedValueOnce({
      Item: { ...softBounced, history: [failure, delivery] },
    });

    await expect(updateEmailStatus(softBounced, delivery)).resolves.toEqual({
      kind: 'duplicate',
    });
    expect(dynamoSend).toHaveBeenCalledTimes(2);
  });

  it('returns a retryable error to SQS when a conditional conflict persists', async () => {
    dynamoSend
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ Item: softBounced })
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ Item: softBounced })
      .mockRejectedValueOnce(conflict);

    await expect(
      updateEmailStatus(softBounced, delivery),
    ).rejects.toBeInstanceOf(RetryableEventError);
  });

  it.each([
    { history: [] },
    { history: [failure, { ...failure, changedAt: '2025-06-01T12:30:00Z' }] },
  ])(
    'leaves a legacy record unchanged when its timestamp is not unique (%j)',
    async ({ history }) => {
      await expect(
        updateEmailStatus(
          { ...softBounced, updatedAt: undefined, history },
          delivery,
        ),
      ).resolves.toMatchObject({ kind: 'unknown-timestamp' });
      expect(dynamoSend).not.toHaveBeenCalled();
    },
  );
});

describe('batchUpdateEmailStatuses', () => {
  it('returns early without sending when updates array is empty', async () => {
    await batchUpdateEmailStatuses([]);

    expect(dynamoSend).not.toHaveBeenCalled();
  });

  it('sends a single BatchWriteCommand for updates within the 25-item limit', async () => {
    const email = makeEmailStatusHistoryItem({
      status: EmailStatus.Dispatched,
    });
    dynamoSend.mockResolvedValue({ UnprocessedItems: {} });

    await batchUpdateEmailStatuses([
      {
        item: email,
        status: EmailStatus.Delivered,
        providerMessageId: 'msg-1',
      },
    ]);

    expect(dynamoSend).toHaveBeenCalledTimes(1);
    expectCommandInput(
      dynamoSend,
      {
        RequestItems: {
          'email-table': [
            expect.objectContaining({
              PutRequest: expect.objectContaining({
                Item: expect.objectContaining({
                  emailId: 'email-1',
                  status: EmailStatus.Delivered,
                  providerMessageId: 'msg-1',
                }),
              }),
            }),
          ],
        },
      },
      0,
    );
  });

  it('appends new status to existing history', async () => {
    const email = makeEmailStatusHistoryItem({
      status: EmailStatus.Dispatched,
      history: [
        { status: EmailStatus.Queued, changedAt: '2025-01-01T00:00:00Z' },
      ],
    });
    dynamoSend.mockResolvedValue({ UnprocessedItems: {} });

    await batchUpdateEmailStatuses([
      { item: email, status: EmailStatus.Delivered },
    ]);

    const command = dynamoSend.mock.calls[0][0];
    const putItem =
      command.input.RequestItems['email-table'][0].PutRequest.Item;
    expect(putItem.history).toHaveLength(2);
    expect(putItem.history[0].status).toBe(EmailStatus.Queued);
    expect(putItem.history[1].status).toBe(EmailStatus.Delivered);
  });

  it('splits updates into batches of 25', async () => {
    const emails = Array.from({ length: 30 }, (_, i) =>
      makeEmailStatusHistoryItem({
        emailId: `email-${i}`,
        status: EmailStatus.Dispatched,
      }),
    );
    dynamoSend.mockResolvedValue({ UnprocessedItems: {} });

    await batchUpdateEmailStatuses(
      emails.map((item) => ({ item, status: EmailStatus.Delivered })),
    );

    // 2 batches: 25 + 5
    expect(dynamoSend).toHaveBeenCalledTimes(2);
  });

  it('retries unprocessed items from BatchWriteCommand', async () => {
    const email = makeEmailStatusHistoryItem({
      status: EmailStatus.Dispatched,
    });

    // First call returns unprocessed with proper structure, second call succeeds
    dynamoSend
      .mockResolvedValueOnce({
        UnprocessedItems: {
          'email-table': [
            {
              PutRequest: {
                Item: { emailId: 'email-1' },
              },
            },
          ],
        },
      })
      .mockResolvedValueOnce({ UnprocessedItems: {} });

    await batchUpdateEmailStatuses([
      { item: email, status: EmailStatus.Delivered },
    ]);

    expect(dynamoSend).toHaveBeenCalledTimes(2);
  });

  it('throws AggregateError when a batch fails after max retries', async () => {
    const email = makeEmailStatusHistoryItem({
      emailId: 'email-fail',
      status: EmailStatus.Dispatched,
    });

    // Always return unprocessed items to exhaust retries (MAX_RETRIES = 3, so 4 calls)
    dynamoSend.mockResolvedValue({
      UnprocessedItems: {
        'email-table': [
          {
            PutRequest: {
              Item: { emailId: 'email-fail' },
            },
          },
        ],
      },
    });

    await expect(
      batchUpdateEmailStatuses([
        { item: email, status: EmailStatus.Delivered },
      ]),
    ).rejects.toThrow('Failed to update');
  });

  it('preserves existing providerMessageId when not provided in update', async () => {
    const email = makeEmailStatusHistoryItem({
      status: EmailStatus.Dispatched,
      providerMessageId: 'existing-msg-id',
    } as never);
    dynamoSend.mockResolvedValue({ UnprocessedItems: {} });

    await batchUpdateEmailStatuses([
      { item: email, status: EmailStatus.Delivered },
    ]);

    const command = dynamoSend.mock.calls[0][0];
    const putItem =
      command.input.RequestItems['email-table'][0].PutRequest.Item;
    expect(putItem.providerMessageId).toBe('existing-msg-id');
  });
});
