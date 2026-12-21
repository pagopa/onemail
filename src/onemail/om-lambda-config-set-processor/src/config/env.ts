export default {
  projectVersion: process.env.npm_package_version || '1.0.0',
  aws: {
    emailDbTable:
      process.env.AWS_EMAIL_DB_TABLE ??
      throwMissingRequiredEnvVar('AWS_EMAIL_DB_TABLE'),
    emailDbMessageIdGSI:
      process.env.AWS_EMAIL_DB_MESSAGE_ID_GSI ??
      throwMissingRequiredEnvVar('AWS_EMAIL_DB_MESSAGE_ID_GSI'),
    blacklistDbTable:
      process.env.AWS_BLACKLIST_DB_TABLE ??
      throwMissingRequiredEnvVar('AWS_BLACKLIST_DB_TABLE'),
  },
};

function throwMissingRequiredEnvVar(varName: string): never {
  throw new Error(`Missing required env var: ${varName}`);
}
