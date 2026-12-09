import type { SQSRecord } from 'aws-lambda';

import { getNamedLogger } from '#config/logger';
import {
  SqsEventItemHigh,
  SqsEventItemHighSchema,
  SqsEventItemLow,
  SqsEventItemLowSchema,
} from '#dtos/sqsEventItem.dto';
import { DryRunValidationError } from '#errors/dryRunValidation.error';
import { SubscriptionValidationError } from '#errors/subscriptionValidation.error';
import {
  batchUpdateEmailStatuses,
  getEmailById,
  getEmailsByRequestId,
  updateEmailStatus,
} from '#repositories/email.repository';
import { BulkSendResult } from '#types/bulkSendResult.type';
import { RetryableBulkEmailStatuses } from '#types/retryableSESStatus.type';
import { INTERNAL_MAX_ATTEMPTS } from '#utils/constants';
import {
  BadRequestException,
  MailFromDomainNotVerifiedException,
  MessageRejected,
  SESv2ServiceException,
} from '@aws-sdk/client-sesv2';
import isEmpty from 'lodash-es/isEmpty.js';
import isNil from 'lodash-es/isNil.js';
import { PermanentEventError, RetryableEventError } from 'om-common/errors';
import { publishMetrics, SenderMetricName } from 'om-common/repositories';
import {
  EmailPriority,
  EmailStatus,
  type EmailStatusHistoryItem,
} from 'om-common/types';

import {
  sendHighPriorityEmail,
  sendLowPriorityEmail,
} from './email.service.js';

export const handleEmailRecordByPriority = async (
  record: SQSRecord,
  isHighPriority: boolean,
): Promise<void> => {
  try {
    const currentAttempt = Number(
      record.attributes?.ApproximateReceiveCount ?? 1,
    );
    return await (isHighPriority
      ? handleHighPriority(record, currentAttempt)
      : handleLowPriority(record, currentAttempt));
  } catch (error) {
    // For permanent errors swallow the error to avoid retries
    if (error instanceof PermanentEventError) {
      if (!error.context.silent) {
        const logger = getNamedLogger(
          isHighPriority ? handleHighPriority.name : handleLowPriority.name,
        );
        logger.error(`Permanent error: ${error.message}`, {
          ...error.context,
          retryable: false,
        });
      }
      return;
    }
    // For other errors (retryable) just re-throw to trigger the retry mechanism of the batch processor
    throw error;
  }
};

const hasBeenDelivered = (email: EmailStatusHistoryItem): boolean =>
  email.status === EmailStatus.Delivered ||
  email.history.some((event) => event.status === EmailStatus.Delivered);

const markEmailAsAlreadyDelivered = async (
  email: EmailStatusHistoryItem,
): Promise<void> => {
  if (email.status !== EmailStatus.Delivered) {
    await updateEmailStatus({
      emailId: email.emailId,
      status: EmailStatus.Delivered,
      reason: 'Retry skipped: email was already delivered',
    });
  }

  getNamedLogger(markEmailAsAlreadyDelivered.name).warn(
    'Skipping retry for an already delivered email',
    { emailId: email.emailId },
  );
};

const handleHighPriority = async (
  record: SQSRecord,
  currentAttempt: number,
): Promise<void> => {
  const logger = getNamedLogger(handleHighPriority.name);
  logger.info('Start');

  // 1. Validate the SQS record and parse the item
  const parsedRecord = await validateRecord(record, SqsEventItemHighSchema);
  const { emailId } = parsedRecord as SqsEventItemHigh;

  // 2. Fetch the email details from DB
  const email = await getEmailById(emailId);
  if (!email) {
    publishMetrics([
      {
        name: SenderMetricName.EmailNotFound,
      },
    ]);
    throw new PermanentEventError('Email not found in DB', { emailId });
  }
  logger.debug('Email fetched from DB', { emailId });

  if (hasBeenDelivered(email)) {
    await markEmailAsAlreadyDelivered(email);
    return;
  }

  // 3. Check max attempts before sending
  await checkIfMaxInternalAttemptsReached(currentAttempt, EmailPriority.HIGH, [
    email,
  ]);

  const metricDimensions = {
    clientId: email.clientId,
    tenantName: email.tenantName,
  };

  // 4. Send the email with SES
  let providerMessageId: string | undefined;
  try {
    providerMessageId = await sendHighPriorityEmail(email);
  } catch (error) {
    if (error instanceof DryRunValidationError) {
      await updateEmailStatus({ emailId, status: EmailStatus.DryRunError });
      publishMetrics([
        {
          name: SenderMetricName.HighPriorityDryRunError,
          dimensions: metricDimensions,
        },
      ]);
      throw new PermanentEventError('Dry-run validation failed', {
        emailId,
        error: error.message,
      });
    }

    const rejection = getRejection(error);
    if (rejection) {
      await updateEmailStatus({
        emailId,
        status: EmailStatus.Rejected,
        reason: rejection.reason,
      });
      publishMetrics([
        {
          name: SenderMetricName.HighPriorityRejected,
          dimensions: metricDimensions,
        },
      ]);
      throw new PermanentEventError('Email rejected', {
        emailId,
        error: rejection.message,
      });
    }

    throw new RetryableEventError(
      'SES transient failure',
      { emailId, attempt: currentAttempt },
      error,
    );
  }

  // 5. Update the email status in DB
  if (!providerMessageId) {
    await updateEmailStatus({
      emailId,
      status: EmailStatus.Rejected,
      reason: 'Unknown SES error',
    });
    publishMetrics([
      {
        name: SenderMetricName.HighPriorityRejected,
        dimensions: metricDimensions,
      },
    ]);
    throw new PermanentEventError('Email rejected', {
      emailId,
      error: 'Unknown SES error',
    });
  }

  logger.debug('Email accepted by SES', {
    emailId,
    providerMessageId,
  });
  await updateEmailStatus({
    emailId,
    status: EmailStatus.Dispatched,
    providerMessageId,
  });
  publishMetrics([
    {
      name: SenderMetricName.HighPriorityDispatched,
      dimensions: metricDimensions,
    },
  ]);

  logger.info('End');
};

const handleLowPriority = async (
  record: SQSRecord,
  currentAttempt: number,
): Promise<void> => {
  const logger = getNamedLogger(handleLowPriority.name);
  logger.info('Start');

  // 1. Validate the SQS record and parse the item
  const parsedRecord = await validateRecord(record, SqsEventItemLowSchema);
  const { requestId } = parsedRecord as SqsEventItemLow;

  // 2. Fetch all emails for this requestId from DB
  const emails = await getEmailsByRequestId(requestId);
  if (isEmpty(emails)) {
    publishMetrics([
      {
        name: SenderMetricName.EmailBatchNotFound,
      },
    ]);
    throw new PermanentEventError('Emails not found in DB', { requestId });
  }
  logger.debug('Emails fetched from DB', {
    requestId,
    count: emails.length,
  });

  const alreadyDeliveredEmails = emails.filter(hasBeenDelivered);
  const emailsToSend = emails.filter((email) => !hasBeenDelivered(email));
  await Promise.all(alreadyDeliveredEmails.map(markEmailAsAlreadyDelivered));
  if (emailsToSend.length === 0) {
    return;
  }

  // 3. Check max attempts before sending
  await checkIfMaxInternalAttemptsReached(
    currentAttempt,
    EmailPriority.LOW,
    emailsToSend,
  );
  const metricDimensions = {
    clientId: emailsToSend[0].clientId,
    tenantName: emailsToSend[0].tenantName,
  };

  // 4. Send bulk email with SES
  let sesSendResult: BulkSendResult;
  try {
    sesSendResult = await sendLowPriorityEmail(emailsToSend);
  } catch (error) {
    if (error instanceof DryRunValidationError) {
      await batchUpdateEmailStatuses(
        emailsToSend.map((email) => ({
          item: email,
          status: EmailStatus.DryRunError,
        })),
      );
      publishMetrics([
        {
          name: SenderMetricName.LowPriorityDryRunError,
          value: emailsToSend.length,
          dimensions: metricDimensions,
        },
      ]);
      throw new PermanentEventError('Dry-run validation failed', {
        requestId,
        error: error.message,
      });
    }

    const rejection = getRejection(error);
    if (rejection) {
      // Whole batch rejected — mark all items
      await batchUpdateEmailStatuses(
        emailsToSend.map((email) => ({
          item: email,
          status: EmailStatus.Rejected,
          reason: rejection.reason,
        })),
      );
      publishMetrics([
        {
          name: SenderMetricName.LowPriorityRejected,
          value: emailsToSend.length,
          dimensions: metricDimensions,
        },
      ]);
      throw new PermanentEventError('Email rejected', {
        requestId,
        error: rejection.message,
      });
    }

    throw new RetryableEventError(
      'SES transient failure',
      { requestId, attempt: currentAttempt },
      error,
    );
  }

  const { successful, failed } = sesSendResult;
  logger.debug('Emails accepted by SES', {
    requestId,
    successful: successful.length,
    failed: failed.length,
  });

  const retryableFailures = [];
  const nonRetryableFailures = [];
  for (const entry of failed) {
    const isRetryableError =
      !isNil(entry.result.Status) &&
      (RetryableBulkEmailStatuses as string[]).includes(entry.result.Status);

    logger.error('Email rejected by SES', {
      emailId: entry.item.emailId,
      error: entry.result.Error,
      retryable: isRetryableError,
    });

    if (isRetryableError) {
      retryableFailures.push(entry);
    } else {
      nonRetryableFailures.push(entry);
    }
  }

  // 5. Batch update statuses in DB
  const updates = [
    ...successful.map((entry) => ({
      item: entry.item,
      status: EmailStatus.Dispatched,
      providerMessageId: entry.result.MessageId,
    })),
    ...nonRetryableFailures.map((entry) => ({
      item: entry.item,
      status: EmailStatus.Rejected,
      reason: entry.result.Error,
    })),
  ];

  await batchUpdateEmailStatuses(updates);

  const metrics = [
    {
      name: SenderMetricName.LowPriorityDispatched,
      value: successful.length,
      dimensions: metricDimensions,
    },
    {
      name: SenderMetricName.LowPriorityRejected,
      value: nonRetryableFailures.length,
      dimensions: metricDimensions,
    },
    {
      name: SenderMetricName.LowPriorityRetryableFailure,
      value: retryableFailures.length,
      dimensions: metricDimensions,
    },
  ].filter((m) => m.value > 0);

  if (metrics.length > 0) {
    publishMetrics(metrics);
  }

  if (retryableFailures.length > 0) {
    throw new RetryableEventError('Retryable per-email SES failures', {
      requestId,
      attempt: currentAttempt,
    });
  }

  logger.info('End');
};

async function checkIfMaxInternalAttemptsReached(
  currentAttempt: number,
  priority: EmailPriority,
  emails: EmailStatusHistoryItem[],
): Promise<void> {
  const isHighPriority = priority === EmailPriority.HIGH;
  const maxAttempts = isHighPriority
    ? INTERNAL_MAX_ATTEMPTS.high
    : INTERNAL_MAX_ATTEMPTS.low;
  if (currentAttempt <= maxAttempts) return;

  const clientId = emails[0].clientId;
  const tenantName = emails[0].tenantName;
  const identifier = isHighPriority ? emails[0].emailId : emails[0].requestId;

  if (isHighPriority) {
    await updateEmailStatus({
      emailId: identifier,
      status: EmailStatus.Rejected,
      reason: 'Max internal retries exceeded',
    });
  } else {
    await batchUpdateEmailStatuses(
      emails.map((item) => ({
        item,
        status: EmailStatus.Rejected,
        reason: 'Max internal retries exceeded',
      })),
    );
  }

  publishMetrics([
    {
      name: isHighPriority
        ? SenderMetricName.HighPriorityExhaustedInternalRetries
        : SenderMetricName.LowPriorityExhaustedInternalRetries,
      value: emails.length,
      dimensions: { clientId, tenantName },
    },
  ]);
  throw new PermanentEventError(
    'Record exceeded max internal retries',
    isHighPriority ? { emailId: identifier } : { requestId: identifier },
  );
}

// Maps errors that must not be retried to the rejection reason
function getRejection(
  error: unknown,
): { message: string; reason: string } | undefined {
  // domain errors
  if (error instanceof SubscriptionValidationError) {
    return { message: error.message, reason: error.name };
  }
  // ses errors
  if (error instanceof BadRequestException) {
    return {
      message: `BadRequestException: ${error.message}`,
      reason: 'BadRequestException',
    };
  }
  if (error instanceof MailFromDomainNotVerifiedException) {
    return {
      message: `MailFromDomainNotVerifiedException: ${error.message}`,
      reason: 'MailFromDomainNotVerifiedException',
    };
  }
  if (error instanceof MessageRejected) {
    return {
      message: `MessageRejected: ${error.message}`,
      reason: 'MessageRejected',
    };
  }
  // TODO: handle SES exceptions related to tenant configuration in ecs-dispatcher,
  // before reaching lambda sender
  if (
    error instanceof SESv2ServiceException &&
    error.name === 'AccessDeniedException'
  ) {
    return {
      message: `AccessDeniedException: ${error.message}`,
      reason:
        'AccessDeniedException: not authorized to perform the requested SES action',
    };
  }
  if (
    error instanceof SESv2ServiceException &&
    error.name === 'NotFoundException'
  ) {
    return {
      message: `NotFoundException: ${error.message}`,
      reason:
        'NotFoundException: a SES resource referenced by the email was not found',
    };
  }
  return undefined;
}

async function validateRecord(
  record: SQSRecord,
  schema: typeof SqsEventItemHighSchema | typeof SqsEventItemLowSchema,
): Promise<SqsEventItemHigh | SqsEventItemLow> {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(record.body);
  } catch {
    publishMetrics([{ name: SenderMetricName.InvalidRecord }]);
    throw new PermanentEventError('Invalid JSON payload', {
      record: record.body,
    });
  }

  const result = schema.safeParse(parsedBody);
  if (!result.success) {
    const errorMessage = result.error.issues
      .map((issue) => `${issue.path.join('.')} - ${issue.message}`)
      .join('; ');
    publishMetrics([{ name: SenderMetricName.InvalidRecord }]);
    throw new PermanentEventError('Invalid payload', {
      error: errorMessage,
      record: record.body,
    });
  }

  return result.data;
}
