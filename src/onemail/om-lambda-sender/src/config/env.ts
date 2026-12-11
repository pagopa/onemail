import { SQS_QUEUE_ARN } from '#utils/constants';

export default {
  projectVersion: process.env.npm_package_version || '1.0.0',
  aws: {
    emailDbTable:
      process.env.AWS_EMAIL_DB_TABLE ??
      throwMissingRequiredEnvVar('AWS_EMAIL_DB_TABLE'),
    emailDbRequestIdGSI:
      process.env.AWS_EMAIL_DB_REQUEST_ID_GSI ??
      throwMissingRequiredEnvVar('AWS_EMAIL_DB_REQUEST_ID_GSI'),
    attachmentsBucket:
      process.env.AWS_ATTACHMENTS_BUCKET ??
      throwMissingRequiredEnvVar('AWS_ATTACHMENTS_BUCKET'),
  },
  ses: {
    contactListEnabled: process.env.SES_CONTACT_LIST_ENABLED === 'true',
    contactListName: process.env.SES_CONTACT_LIST_NAME,
    contactListTopicName: process.env.SES_CONTACT_LIST_TOPIC_NAME,
    sesMultiRegionEndpointId: process.env.SES_MULTI_REGION_ENDPOINT_ID,
  },
  pocSes: readPocSesConfig(),
  sqs: {
    highPriorityQueueARN:
      process.env[SQS_QUEUE_ARN.high] ??
      throwMissingRequiredEnvVar('SQS_HIGH_PRIORITY_QUEUE_ARN'),
    lowPriorityQueueARN:
      process.env[SQS_QUEUE_ARN.low] ??
      throwMissingRequiredEnvVar('SQS_LOW_PRIORITY_QUEUE_ARN'),
  },
};

function throwMissingRequiredEnvVar(varName: string): never {
  throw new Error(`Missing required env var: ${varName}`);
}

function readPocSesConfig() {
  if (process.env.POC_SES_ENABLED === 'true') {
    throw new Error(
      'The SES fake was removed. Remove POC_SES_ENABLED and explicitly configure POC_ACCEPTED_TIMEOUT_ENABLED for real SES dry-run.',
    );
  }

  const enabled = process.env.POC_ACCEPTED_TIMEOUT_ENABLED;

  if (enabled === undefined || enabled === 'false') {
    return undefined;
  }

  if (enabled !== 'true') {
    throw new Error('POC_ACCEPTED_TIMEOUT_ENABLED must be true or false');
  }

  const runId = process.env.POC_RUN_ID;
  if (!runId || !/^[a-z0-9-]{1,20}$/.test(runId)) {
    throw new Error(
      'POC_RUN_ID must contain 1-20 lowercase letters, digits or hyphens',
    );
  }

  return { runId };
}
