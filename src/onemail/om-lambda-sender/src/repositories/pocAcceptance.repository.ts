import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SES_SIMULATOR } from 'om-common/utils';

import env from '#config/env';
import { getNamedLogger } from '#config/logger';
import { dynamoClient } from '#connectors/dynamo.connector';

const logger = getNamedLogger('pocAcceptance');

export async function preparePocAcceptance(
  emailId: string,
  runId: string,
): Promise<void> {
  try {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: env.aws.emailDbTable,
        Key: { emailId },
        UpdateExpression:
          'SET #runId = if_not_exists(#runId, :runId), #acceptances = if_not_exists(#acceptances, :emptyMap)',
        ConditionExpression: [
          'attribute_exists(#emailId)',
          '(attribute_not_exists(#runId) OR #runId = :runId)',
          '#dryRun = :true',
          '#content.#to.#email = :recipient',
        ].join(' AND '),
        ExpressionAttributeNames: {
          '#emailId': 'emailId',
          '#runId': 'pocRunId',
          '#acceptances': 'pocAcceptances',
          '#dryRun': 'dryRun',
          '#content': 'content',
          '#to': 'to',
          '#email': 'email',
        },
        ExpressionAttributeValues: {
          ':runId': runId,
          ':emptyMap': {},
          ':true': true,
          ':recipient': SES_SIMULATOR.SUCCESS,
        },
      }),
    );
  } catch (error) {
    logger.error('PoC preparation failed; stop this run', { emailId, runId, error });
    throw new Error('POC_LEDGER_PREPARATION_FAILED', { cause: error });
  }
}

// Records real SES successes before the PoC hides the first result from the caller.
export async function recordPocAcceptance(
  emailId: string,
  runId: string,
  providerMessageId: string,
): Promise<boolean> {
  let timeoutMessageId: unknown;
  try {
    const result = await dynamoClient.send(
      new UpdateCommand({
        TableName: env.aws.emailDbTable,
        Key: { emailId },
        UpdateExpression:
          'SET #acceptances.#messageId = :acceptance, #timeoutMessageId = if_not_exists(#timeoutMessageId, :messageId)',
        ConditionExpression:
          '#runId = :runId AND attribute_type(#acceptances, :mapType) AND (size(#acceptances) < :limit OR attribute_exists(#acceptances.#messageId))',
        ExpressionAttributeNames: {
          '#acceptances': 'pocAcceptances',
          '#messageId': providerMessageId,
          '#timeoutMessageId': 'pocTimeoutMessageId',
          '#runId': 'pocRunId',
        },
        ExpressionAttributeValues: {
          ':acceptance': {
            messageId: providerMessageId,
            recordedAt: new Date().toISOString(),
          },
          ':messageId': providerMessageId,
          ':runId': runId,
          ':mapType': 'M',
          ':limit': 20,
        },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    timeoutMessageId = result.Attributes?.pocTimeoutMessageId;
  } catch (error) {
    logger.error('Real SES success could not be recorded; stop this run', {
      emailId,
      runId,
      providerMessageId,
      error,
    });
    throw new Error('POC_LEDGER_WRITE_FAILED_AFTER_SES_SUCCESS', { cause: error });
  }

  if (typeof timeoutMessageId !== 'string') {
    logger.error('Invalid PoC ledger after real SES success', {
      emailId,
      runId,
      providerMessageId,
    });
    throw new Error('POC_LEDGER_INVALID_TIMEOUT_MESSAGE_ID');
  }

  const injectTimeout = timeoutMessageId === providerMessageId;
  logger.info('PoC real SES acceptance recorded', {
    emailId,
    runId,
    providerMessageId,
    injectTimeout,
  });
  return injectTimeout;
}
