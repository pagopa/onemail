import type { SQSRecord } from 'aws-lambda';
import type { EmailStatusHistoryItem } from 'om-common/types';

import { getLogger, getNamedLogger } from '#config/logger';
import {
  ConfSetBounceEventItem,
  ConfSetEventItem,
  ConfSetEventItemSchema,
  EventTypeSchema,
} from '#dtos/confSetEventItem.dto';
import { addToBlacklist } from '#repositories/blacklist.repository';
import {
  findEmailByProviderMessageId,
  type StatusUpdateResult,
  updateEmailStatus,
} from '#repositories/email.repository';
import {
  isRepeatedEvent,
  planEmailStatusTransition,
  type SesStatusEvent,
  SoftBounceReason,
} from '#services/emailStatusTransition';
import {
  CapitalizedSesBounceSubType,
  CapitalizedSesBounceType,
  CapitalizedSesConfigurationSetEventType,
} from '#types/ses.type';
import {
  EMAIL_NOT_FOUND_MAX_ATTEMPTS,
  INTERNAL_MAX_ATTEMPTS,
} from '#utils/constants';
import { PermanentEventError, RetryableEventError } from 'om-common/errors';
import {
  ConfigSetProcessorMetricName,
  publishMetrics,
} from 'om-common/repositories';
import { EmailStatus } from 'om-common/types';

const logger = getLogger();

const extractEventPayload = (recordBody: string): Record<string, unknown> => {
  const parsedRecordBody = JSON.parse(recordBody);
  return Object.hasOwn(parsedRecordBody, 'detail')
    ? parsedRecordBody.detail
    : parsedRecordBody;
};

const throwInvalidRecord = (
  message: string,
  options?: {
    record?: unknown;
    error?: string;
    publishMetrics?: boolean;
    silent?: boolean;
  },
): never => {
  if (options?.publishMetrics !== false) {
    publishMetrics([{ name: ConfigSetProcessorMetricName.InvalidRecord }]);
  }
  throw new PermanentEventError(message, {
    record: options?.record,
    error: options?.error,
    silent: options?.silent,
  });
};

const validateRecord = (record: SQSRecord): ConfSetEventItem => {
  let parsedBody: Record<string, unknown>;
  try {
    parsedBody = extractEventPayload(record.body);
  } catch {
    throw throwInvalidRecord('Invalid record payload', { record: record.body });
  }

  // Stage 1: extract eventType only
  const eventTypeResult = EventTypeSchema.safeParse(parsedBody);
  if (!eventTypeResult.success) {
    const error = eventTypeResult.error.issues
      .map((issue) => `${issue.path.join('.')} - ${issue.message}`)
      .join('; ');
    throw throwInvalidRecord('Invalid record payload', {
      record: record.body,
      error,
    });
  }

  const { eventType } = eventTypeResult.data;

  // Stage 2: if eventType is known, parse with the full schema — failure is an error
  const isKnownEventType = Object.values(
    CapitalizedSesConfigurationSetEventType,
  ).includes(eventType as CapitalizedSesConfigurationSetEventType);

  if (!isKnownEventType) {
    // silent: true — unknown event types are expected noise, suppress logger.error
    throw throwInvalidRecord('Unknown event type', {
      publishMetrics: false,
      silent: true,
    });
  }

  const result = ConfSetEventItemSchema.safeParse(parsedBody);
  if (!result.success) {
    const error = result.error.issues
      .map((issue) => `${issue.path.join('.')} - ${issue.message}`)
      .join('; ');
    throw throwInvalidRecord('Invalid record payload for known event type', {
      record: record.body,
      error,
    });
  }

  return result.data;
};

const normalizeAddress = (address: string): string => {
  const mailbox = (address.match(/<([^<>]+)>\s*$/)?.[1] ?? address).trim();
  const domainStart = mailbox.lastIndexOf('@') + 1;
  return (
    mailbox.slice(0, domainStart) + mailbox.slice(domainStart).toLowerCase()
  );
};

const toStatusEvent = (
  event: ConfSetEventItem,
  recipient: string,
): SesStatusEvent => {
  const providerMessageId = event.mail.messageId;
  switch (event.eventType) {
    case CapitalizedSesConfigurationSetEventType.Bounce: {
      const {
        bounceType,
        bounceSubType,
        bouncedRecipients,
        timestamp,
        feedbackId,
      } = event.bounce;
      const bounce = { providerMessageId, feedbackId, changedAt: timestamp };
      if (bounceType === CapitalizedSesBounceType.Permanent) {
        return {
          ...bounce,
          status: EmailStatus.HardBounce,
          reason: bounceSubType ?? undefined,
        };
      }
      if (bounceType === CapitalizedSesBounceType.Undetermined) {
        return {
          ...bounce,
          status: EmailStatus.SoftBounce,
          reason: SoftBounceReason.Undetermined,
        };
      }

      if (bounceSubType === CapitalizedSesBounceSubType.AutoReply) {
        return {
          ...bounce,
          status: EmailStatus.Delivered,
          reason: bounceSubType,
        };
      }

      const target = normalizeAddress(recipient);
      const failed = bouncedRecipients.some(
        ({ emailAddress, action }) =>
          action === 'failed' && normalizeAddress(emailAddress) === target,
      );
      return {
        ...bounce,
        status: EmailStatus.SoftBounce,
        reason: failed ? SoftBounceReason.Failure : SoftBounceReason.Ambiguous,
      };
    }
    case CapitalizedSesConfigurationSetEventType.Complaint:
      return {
        providerMessageId,
        feedbackId: event.complaint.feedbackId,
        changedAt: event.complaint.timestamp,
        status: EmailStatus.Complaint,
        reason: event.complaint.complaintSubType ?? undefined,
      };
    case CapitalizedSesConfigurationSetEventType.Delivery:
      return {
        providerMessageId,
        changedAt: event.delivery.timestamp,
        status: EmailStatus.Delivered,
      };
    case CapitalizedSesConfigurationSetEventType.Reject:
      return {
        changedAt: new Date().toISOString(),
        status: EmailStatus.Rejected,
        reason: event.reject.reason ?? 'Bad content',
      };
    case CapitalizedSesConfigurationSetEventType.RenderingFailure: {
      const { templateName, errorMessage } = event.failure;
      const message = `Template rendering failure "${templateName}"`;
      return {
        changedAt: new Date().toISOString(),
        status: EmailStatus.Rejected,
        reason: errorMessage ? `${message}: ${errorMessage}` : message,
      };
    }
  }
};

const addHardBouncedRecipientsToBlacklist = async (
  event: ConfSetBounceEventItem,
  emailRecord: EmailStatusHistoryItem,
): Promise<void> => {
  // Blacklist failures must not retry the SES event.
  await Promise.all(
    event.bounce.bouncedRecipients.map(({ emailAddress }) =>
      addToBlacklist({
        emailAddress,
        tenantName: emailRecord.tenantName,
      }).catch((error: unknown) => {
        logger.error('Failed to add hard bounced address to the blacklist', {
          emailId: emailRecord.emailId,
          error,
        });
      }),
    ),
  );
};

const reportIgnoredBounces = (
  result: StatusUpdateResult,
  event: SesStatusEvent,
  emailRecord: EmailStatusHistoryItem,
): void => {
  if (result.kind === 'blocked' || result.kind === 'unknown-timestamp') {
    if (
      event.status === EmailStatus.SoftBounce ||
      event.status === EmailStatus.HardBounce
    ) {
      logger.info('SES bounce not applied to email status', {
        emailId: emailRecord.emailId,
        feedbackId: event.feedbackId,
        outcome: result.kind,
      });
      publishMetrics([
        {
          name:
            event.status === EmailStatus.SoftBounce
              ? ConfigSetProcessorMetricName.EmailSoftBounce
              : ConfigSetProcessorMetricName.EmailHardBounce,
          dimensions: {
            tenantName: emailRecord.tenantName,
            clientId: emailRecord.clientId,
            outcome: 'NotApplied',
          },
        },
      ]);
    }
    return;
  }
  const ignoredBounces =
    result.kind === 'ignored-bounce'
      ? [event]
      : 'ignoredBounces' in result
        ? result.ignoredBounces
        : [];
  for (const bounce of ignoredBounces) {
    logger.info('Ignoring provisional SES bounce', {
      emailId: emailRecord.emailId,
      providerMessageId: bounce.providerMessageId,
      feedbackId: bounce.feedbackId,
      reason: bounce.reason,
    });
    publishMetrics([
      {
        name: ConfigSetProcessorMetricName.EmailSoftBounce,
        dimensions: {
          tenantName: emailRecord.tenantName,
          clientId: emailRecord.clientId,
          outcome: 'Ignored',
        },
      },
    ]);
  }
};

const handleMissingEmailRecord = (
  providerMessageId: string,
  currentAttempt: number,
): never => {
  if (currentAttempt > EMAIL_NOT_FOUND_MAX_ATTEMPTS) {
    publishMetrics([
      { name: ConfigSetProcessorMetricName.ExhaustedInternalRetries },
    ]);
    throw new PermanentEventError(
      'Email record not found after max internal retries',
      { providerMessageId },
    );
  }

  // SES events may arrive before the sender's write is visible in the eventually consistent DynamoDB GSI.
  throw new RetryableEventError('Email record not found', {
    providerMessageId,
    attempt: currentAttempt,
  });
};

async function checkIfMaxInternalAttemptsReached(
  currentAttempt: number,
  email: EmailStatusHistoryItem,
  event: SesStatusEvent,
): Promise<void> {
  if (currentAttempt <= INTERNAL_MAX_ATTEMPTS) return;

  const identifier = email.emailId;

  // A superseded bounce replay must not become a technical failure.
  if (event.status === EmailStatus.SoftBounce) {
    const plan = planEmailStatusTransition(email, event);
    if (plan.kind === 'ignored-bounce' || plan.kind === 'blocked') {
      reportIgnoredBounces(plan, event, email);
      throw new PermanentEventError('SES bounce already superseded', {
        emailId: identifier,
        silent: true,
      });
    }
  }

  // For delivery evidence, try the normal transition and report the retry error;
  // otherwise, mark as failed with EventProcessingFailed status
  const update =
    event.status === EmailStatus.Delivered
      ? event
      : {
          changedAt: new Date().toISOString(),
          status: EmailStatus.EventProcessingFailed,
          reason: 'Max internal event processing retries exceeded',
        };
  const result = await updateEmailStatus(email, update);
  reportIgnoredBounces(result, update, email);

  publishMetrics([
    {
      name: ConfigSetProcessorMetricName.ExhaustedInternalRetries,
      dimensions: { tenantName: email.tenantName, clientId: email.clientId },
    },
  ]);
  throw new PermanentEventError('Record exceeded max internal retries', {
    emailId: identifier,
  });
}

export const sqsEventHandler = async (record: SQSRecord): Promise<void> => {
  const logger = getNamedLogger(sqsEventHandler.name);
  logger.info('Start');

  const currentAttempt = Number(
    record.attributes?.ApproximateReceiveCount ?? 1,
  );

  try {
    const eventItem = validateRecord(record);

    const emailRecord = await findEmailByProviderMessageId(
      eventItem.mail.messageId,
    );
    if (!emailRecord) {
      return handleMissingEmailRecord(eventItem.mail.messageId, currentAttempt);
    }

    const event = toStatusEvent(eventItem, emailRecord.content.to.email);
    if (isRepeatedEvent(emailRecord, event)) return;
    await checkIfMaxInternalAttemptsReached(currentAttempt, emailRecord, event);

    // Legacy resends may still be queued during rollout.
    if (EmailStatus.Queued === emailRecord.status) {
      publishMetrics([
        { name: ConfigSetProcessorMetricName.EmailAlreadyQueued },
      ]);
      throw new PermanentEventError(
        'Ignoring SES event for an email already queued',
        {
          emailId: emailRecord.emailId,
        },
      );
    }

    const result = await updateEmailStatus(emailRecord, event);
    reportIgnoredBounces(result, event, emailRecord);
    if (result.kind === 'duplicate') return;

    if (
      eventItem.eventType === CapitalizedSesConfigurationSetEventType.Bounce &&
      event.status === EmailStatus.HardBounce
    ) {
      if (
        eventItem.bounce.bounceSubType ===
        CapitalizedSesBounceSubType.UnsubscribedRecipient
      ) {
        return;
      }
      await addHardBouncedRecipientsToBlacklist(eventItem, emailRecord);
    }

    if (result.kind !== 'status' && result.kind !== 'history') return;
    if (
      eventItem.eventType === CapitalizedSesConfigurationSetEventType.Bounce &&
      event.status === EmailStatus.Delivered
    ) {
      // AutoReply is delivery evidence, not a bounce or a Delivery notification.
      return;
    }
    const metric = {
      [CapitalizedSesConfigurationSetEventType.Bounce]:
        event.status === EmailStatus.HardBounce
          ? ConfigSetProcessorMetricName.EmailHardBounce
          : ConfigSetProcessorMetricName.EmailSoftBounce,
      [CapitalizedSesConfigurationSetEventType.Complaint]:
        ConfigSetProcessorMetricName.EmailComplaint,
      [CapitalizedSesConfigurationSetEventType.Delivery]:
        ConfigSetProcessorMetricName.EmailDelivered,
      [CapitalizedSesConfigurationSetEventType.Reject]:
        ConfigSetProcessorMetricName.EmailRejected,
      [CapitalizedSesConfigurationSetEventType.RenderingFailure]:
        ConfigSetProcessorMetricName.EmailRenderingFailure,
    }[eventItem.eventType];
    publishMetrics([
      {
        name: metric,
        dimensions: {
          tenantName: emailRecord.tenantName,
          clientId: emailRecord.clientId,
        },
      },
    ]);

    logger.info('End');
  } catch (error) {
    // For permanent errors swallow the error to avoid retries
    if (error instanceof PermanentEventError) {
      if (!error.context.silent) {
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
