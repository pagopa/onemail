import type { AttachmentBytesByKey } from '#types/attachmentBytes.type';

import env from '#config/env';
import { sesClient } from '#connectors/ses.connector';
import { SubscriptionValidationError } from '#errors/subscriptionValidation.error';
import { getAttachment } from '#repositories/attachment.repository';
import {
  preparePocAcceptance,
  recordPocAcceptance,
} from '#repositories/pocAcceptance.repository';
import {
  mapDbHighPriorityItemToSesModel,
  mapDbLowPriorityItemToSesModel,
} from '#utils/dbMapper';
import {
  BulkEmailStatus,
  ListManagementOptions,
  SendBulkEmailCommand,
  SendEmailCommand,
} from '@aws-sdk/client-sesv2';
import { publishMetrics, SenderMetricName } from 'om-common/repositories';
import { EmailStatusHistoryItem } from 'om-common/types';
import { SES_SIMULATOR } from 'om-common/utils';

import { BulkSendResult } from '../types/bulkSendResult.type.js';

export const sendHighPriorityEmail = async (
  input: EmailStatusHistoryItem,
): Promise<string | undefined> => {
  if (env.pocSes) {
    if (!input.dryRun || input.content.to.email !== SES_SIMULATOR.SUCCESS) {
      throw new Error('PoC requires dryRun=true and the SES success simulator');
    }
    await preparePocAcceptance(input.emailId, env.pocSes.runId);
  }
  // used to determine the campaign subscription options (if any)
  const listManagementOptions = getListManagementOptions(input);
  // attach attachments to the email
  const attachmentBytes = await fetchAttachments([input]);
  //1. from dynamodb to ses model
  const sesInput = mapDbHighPriorityItemToSesModel(
    input,
    attachmentBytes,
    listManagementOptions,
  );

  //2. send email with ses connector
  //const command = new SendEmailCommand(sesInput);
  const command = new SendEmailCommand(
    env.ses.sesMultiRegionEndpointId
      ? { ...sesInput, EndpointId: env.ses.sesMultiRegionEndpointId }
      : sesInput,
  );
  const { MessageId } = await sesClient.send(command);
  if (env.pocSes) {
    if (!MessageId) {
      throw new Error('POC_SES_SUCCESS_WITHOUT_MESSAGE_ID');
    }
    const injectTimeout = await recordPocAcceptance(
      input.emailId,
      env.pocSes.runId,
      MessageId,
    );
    if (injectTimeout) {
      const error = new Error('POC_RESPONSE_LOST_AFTER_ACCEPTANCE');
      error.name = 'TimeoutError';
      throw error;
    }
  }
  return MessageId;
};

export const sendLowPriorityEmail = async (
  items: EmailStatusHistoryItem[],
): Promise<BulkSendResult> => {
  if (env.pocSes) {
    throw new Error('Accepted-timeout PoC supports only high-priority dry-run');
  }
  // Low-priority emails does not support campaign subscription topics
  if (items.some((item) => item.subscriptionTopicName !== undefined)) {
    throw new SubscriptionValidationError(
      'Campaign emails with a subscription topic must use the high-priority SendEmail path.',
    );
  }

  const attachmentBytes = await fetchAttachments(items);
  //1. from dynamodb to ses model
  const sesInput = mapDbLowPriorityItemToSesModel(items, attachmentBytes);

  //2. send email with ses connector
  const command = new SendBulkEmailCommand(
    env.ses.sesMultiRegionEndpointId
      ? { ...sesInput, EndpointId: env.ses.sesMultiRegionEndpointId }
      : sesInput,
  );
  const { BulkEmailEntryResults } = await sesClient.send(command);

  //3. correlate results with input items (positional mapping)
  const result: BulkSendResult = { successful: [], failed: [] };
  BulkEmailEntryResults?.forEach((entryResult, index) => {
    const itemResult = { item: items[index], result: entryResult };
    if (entryResult.Status === BulkEmailStatus.SUCCESS) {
      result.successful.push(itemResult);
    } else {
      result.failed.push(itemResult);
    }
  });

  return result;
};

// Retrieves the list management options for a campaign email, if applicable. And validate them
function getListManagementOptions(
  item: EmailStatusHistoryItem,
): ListManagementOptions | undefined {
  const topicName = item.subscriptionTopicName;
  // if no subscription topic is specified, ignore campaign list management for this email
  if (topicName === undefined || !topicName.trim()) return undefined;
  // campaign emails must use a SES template
  if (!item.content.template) {
    throw new SubscriptionValidationError(
      'Campaign emails must use a SES template and not raw HTML.',
    );
  }
  // if topic name is specified into DB, validate that list management is enabled and correctly configured
  if (
    !env.ses.contactListEnabled ||
    !env.ses.contactListName ||
    !env.ses.contactListTopicName
  ) {
    throw new SubscriptionValidationError(
      'Campaign email subscription management is not enabled in this environment.',
    );
  }
  if (topicName !== env.ses.contactListTopicName) {
    throw new SubscriptionValidationError(
      `Campaign subscription topic '${topicName}' is not enabled in this environment.`,
    );
  }

  return {
    ContactListName: env.ses.contactListName,
    TopicName: topicName,
  };
}

const fetchAttachments = async (
  items: EmailStatusHistoryItem[],
): Promise<AttachmentBytesByKey | undefined> => {
  // High priority passes a single-item array. Low priority passes multiple emails from the same request, where attachments are shared, so reading the first item is enough.
  const attachments = items[0]?.content.attachments;
  if (!attachments?.length) return undefined;

  const uniqueAttachments = [
    ...new Map(attachments.map((attachment) => [attachment.s3Key, attachment])),
  ];
  try {
    const bucket = env.aws.attachmentsBucket;
    const fetched = await Promise.all(
      uniqueAttachments.map(
        async ([key, attachment]) =>
          [key, await getAttachment(bucket, attachment.s3Key)] as const,
      ),
    );
    return new Map(fetched);
  } catch (error) {
    publishMetrics([{ name: SenderMetricName.AttachmentFetchFailed }]);
    throw error;
  }
};
