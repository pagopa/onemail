import env from '#config/env';
import { getLogger } from '#config/logger';
import { dynamoClient } from '#connectors/dynamo.connector';
import {
  planEmailStatusTransition,
  type SesStatusEvent,
} from '#services/emailStatusTransition';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import isEmpty from 'lodash-es/isEmpty.js';
import { RetryableEventError } from 'om-common/errors';
import {
  ConfigSetProcessorMetricName,
  publishMetrics,
} from 'om-common/repositories';
import { EmailStatus, type EmailStatusHistoryItem } from 'om-common/types';

const logger = getLogger();

const getEmailById = async (
  emailId: string,
): Promise<EmailStatusHistoryItem | undefined> => {
  const { Item } = await dynamoClient.send(
    new GetCommand({
      TableName: env.aws.emailDbTable,
      Key: { emailId },
      ConsistentRead: true,
    }),
  );
  return Item as EmailStatusHistoryItem | undefined;
};

export const findEmailByProviderMessageId = async (
  providerMessageId: string,
): Promise<EmailStatusHistoryItem | undefined> => {
  // Query the email record by provider message ID using the GSI
  const queryResult = await dynamoClient.send(
    new QueryCommand({
      TableName: env.aws.emailDbTable,
      IndexName: env.aws.emailDbMessageIdGSI,
      KeyConditionExpression: '#providerMessageId = :providerMessageId',
      ProjectionExpression: 'emailId',
      ExpressionAttributeNames: {
        '#providerMessageId': 'providerMessageId',
      },
      ExpressionAttributeValues: {
        ':providerMessageId': providerMessageId,
      },
      Limit: 1,
    }),
  );

  const emailId = queryResult.Items?.[0]?.emailId as string | undefined;
  // The GSI may still point to a previous send attempt.
  const item = emailId === undefined ? undefined : await getEmailById(emailId);
  if (item?.providerMessageId === providerMessageId) {
    return item;
  }

  publishMetrics([{ name: ConfigSetProcessorMetricName.EmailNotFound }]);
  logger.warn('No email record found for provider message Id', {
    providerMessageId,
  });
  return undefined;
};

export type StatusUpdateResult =
  | { kind: 'status' | 'history'; ignoredBounces: SesStatusEvent[] }
  | { kind: 'ignored-bounce' | 'duplicate' | 'blocked' | 'unknown-timestamp' };

const MAX_CONFLICT_RETRIES = 2;

export const updateEmailStatus = async (
  snapshot: EmailStatusHistoryItem,
  event: SesStatusEvent,
): Promise<StatusUpdateResult> => {
  const { emailId, providerMessageId } = snapshot;
  let current = snapshot;
  for (let attempt = 0; ; attempt++) {
    const plan = planEmailStatusTransition(current, event);
    if (plan.kind === 'unknown-timestamp') {
      logger.warn('Cannot determine current email status timestamp', {
        emailId,
        status: current.status,
      });
    }
    if (plan.kind !== 'status' && plan.kind !== 'history') return plan;

    // History-only writes leave status and updatedAt unchanged.
    const expected = {
      providerMessageId,
      status: current.status,
      updatedAt: current.updatedAt,
      history: current.history,
    };
    const values: Record<string, unknown> = { ':history': plan.history };
    const condition = Object.entries(expected).map(([field, value]) => {
      if (value === undefined) return `attribute_not_exists(#${field})`;
      values[`:previous_${field}`] = value;
      return `#${field} = :previous_${field}`;
    });
    const statusUpdate =
      plan.kind === 'status'
        ? ', #status = :status, #updatedAt = :updatedAt'
        : '';
    if (plan.kind === 'status') {
      values[':status'] = event.status;
      values[':updatedAt'] = event.changedAt;
    }

    try {
      await dynamoClient.send(
        new UpdateCommand({
          TableName: env.aws.emailDbTable,
          Key: { emailId },
          ConditionExpression: condition.join(' AND '),
          UpdateExpression: `SET #history = :history${statusUpdate}`,
          ExpressionAttributeNames: {
            '#providerMessageId': 'providerMessageId',
            '#status': 'status',
            '#updatedAt': 'updatedAt',
            '#history': 'history',
          },
          ExpressionAttributeValues: values,
        }),
      );
      return { kind: plan.kind, ignoredBounces: plan.ignoredBounces };
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;

      const staleStatus = new RetryableEventError(
        'Email status changed during event processing',
        { emailId, providerMessageId },
        error,
      );
      if (attempt === MAX_CONFLICT_RETRIES) throw staleStatus;

      const latest = await getEmailById(emailId);
      if (!latest || latest.providerMessageId !== providerMessageId) {
        throw staleStatus;
      }
      if (
        latest.status === EmailStatus.Queued &&
        event.status !== EmailStatus.EventProcessingFailed
      ) {
        return { kind: 'blocked' };
      }
      current = latest;
    }
  }
};

export interface EmailStatusUpdate {
  item: EmailStatusHistoryItem;
  status: EmailStatus;
  providerMessageId?: string;
}

const DYNAMO_BATCH_LIMIT = 25;
const MAX_RETRIES = 3;

/**
 * Batch-update email statuses using BatchWriteCommand requests.
 * Retries only unprocessed items with exponential backoff.
 */
const processBatchWithRetry = async (
  tableName: string,
  initialRequests: { PutRequest: { Item: EmailStatusHistoryItem } }[],
): Promise<void> => {
  let pendingRequests = initialRequests;
  let retryCount = 0;

  while (pendingRequests.length > 0 && retryCount <= MAX_RETRIES) {
    const response = await dynamoClient.send(
      new BatchWriteCommand({
        RequestItems: {
          [tableName]: pendingRequests,
        },
      }),
    );

    // Extract unprocessed items directly
    const unprocessedRequests =
      (response.UnprocessedItems?.[tableName] as typeof initialRequests) ?? [];

    if (unprocessedRequests.length === 0) {
      return;
    }

    retryCount++;
    pendingRequests = unprocessedRequests;

    if (retryCount > MAX_RETRIES) {
      throw new Error(
        `Failed to update ${pendingRequests.length} email statuses after ${MAX_RETRIES} retries. Email IDs: ${pendingRequests
          .map((req) => req.PutRequest.Item.emailId)
          .join(', ')}`,
      );
    }

    logger.warn(
      'Retrying unprocessed email status updates after DynamoDB throttling',
      {
        retryCount,
        emailIds: pendingRequests.map((req) => req.PutRequest.Item.emailId),
      },
    );
  }
};

/**
 * Batch-update email statuses using BatchWriteCommand requests.
 * Chunks requests into batches of 25 and retries unprocessed items.
 * Individual batch failures are logged and then propagated to the caller.
 */
export const batchUpdateEmailStatuses = async (
  updates: EmailStatusUpdate[],
): Promise<void> => {
  const tableName = env.aws.emailDbTable;
  const now = new Date().toISOString();

  if (isEmpty(updates)) {
    return;
  }

  const items = updates.map(({ item, status, providerMessageId }) => {
    // Append the new status to the existing history array
    const updatedHistory = item.history ? [...item.history] : [];
    updatedHistory.push({
      status,
      changedAt: now,
    });

    return {
      PutRequest: {
        Item: {
          ...item,
          status,
          updatedAt: now,
          ...(providerMessageId ? { providerMessageId } : {}),
          history: updatedHistory,
        },
      },
    };
  });

  const batches: (typeof items)[] = [];
  for (let i = 0; i < items.length; i += DYNAMO_BATCH_LIMIT) {
    batches.push(items.slice(i, i + DYNAMO_BATCH_LIMIT));
  }

  const results = await Promise.allSettled(
    batches.map((batch) => processBatchWithRetry(tableName, batch)),
  );
  const failedBatchErrors: Error[] = [];

  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      const failedEmailIds = batches[index].map(
        (i) => i.PutRequest.Item.emailId,
      );
      logger.error('BatchWriteCommand failed for batch', {
        batchIndex: index,
        emailIds: failedEmailIds,
        error: result.reason?.message || result.reason,
      });

      failedBatchErrors.push(
        result.reason instanceof Error
          ? result.reason
          : new Error(String(result.reason)),
      );
    }
  }

  if (failedBatchErrors.length > 0) {
    throw new AggregateError(
      failedBatchErrors,
      `Failed to update ${failedBatchErrors.length} email status batch${failedBatchErrors.length > 1 ? 'es' : ''}.`,
    );
  }
};
