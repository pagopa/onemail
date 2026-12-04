import env from '#config/env';
import { EmailHighPriorityBodyDTO } from '#dtos/email/emailHighPriority.dto';
import { EmailLowPriorityBodyDTO } from '#dtos/email/emailLowPriority.dto';
import { APP_ENV_VALUES } from '#utils/constants';
import { isTemplatedEmail } from '#utils/emailTypeGuard';
import { randomUUID } from 'node:crypto';
import {
  DbEmailContent,
  EmailAttachmentRef,
  EmailContent,
  EmailPriority,
  EmailStatus,
  EmailStatusHistoryItem,
  TemplateContent,
  TenantConfigurationItem,
} from 'om-common/types';
import { SES_SIMULATOR } from 'om-common/utils';

const computeExpirationTime = (createdAt: string): number =>
  Math.floor(Date.parse(createdAt) / 1000) + env.emailRetentionDays * 86400;

export function mapEmailLowPriorityToDbItem(
  body: EmailLowPriorityBodyDTO,
  requestId: string,
  tenantConfiguration: TenantConfigurationItem,
  dryRun: boolean,
  attachments?: EmailAttachmentRef[],
): EmailStatusHistoryItem[] {
  const templateId = body.templateId;
  // 1. Initialize dbTemplate and emailHistoryList
  let dbTemplate: TemplateContent | undefined;
  const emailHistoryList: EmailStatusHistoryItem[] = [];
  const initialStatus: EmailStatus = EmailStatus.Queued;
  const lowPriority: EmailPriority = EmailPriority.LOW;
  const now = new Date().toISOString();
  const expirationTime = computeExpirationTime(now);

  body.sendingInfo.forEach((element) => {
    dbTemplate = {
      id: templateId,
      // stringified JSON of the original object
      matchedAttributes: element.templateAttributes
        ? JSON.stringify(element.templateAttributes)
        : undefined,
    };
    // 2. Content builder
    const content: DbEmailContent = {
      from: body.from,
      to: dryRun ? { email: SES_SIMULATOR.SUCCESS } : element.to,
      replyTo: body.replyTo,
      extendedHeaders: element.extendedHeaders,
      template: dbTemplate,
      attachments,
    };

    // 3. add to emailHistoryList
    emailHistoryList.push({
      emailId: randomUUID(),
      expiration_time: expirationTime,
      requestId: requestId,
      priority: lowPriority,
      status: initialStatus,
      history: [
        {
          status: initialStatus,
          changedAt: now,
        },
      ],
      content: content,
      tag: body.tag,
      clientId: tenantConfiguration.clientId,
      dryRun: dryRun,
      configSetName: tenantConfiguration.configSetName,
      tenantName: tenantConfiguration.tenantName,
    });
  });

  return emailHistoryList;
}

export function mapEmailTransactionalToDbItem(
  body: EmailHighPriorityBodyDTO,
  requestId: string,
  tenantConfiguration: TenantConfigurationItem,
  dryRun: boolean,
  attachments?: EmailAttachmentRef[],
): EmailStatusHistoryItem {
  const now = new Date().toISOString();
  const expirationTime = computeExpirationTime(now);

  // 1. Mutually exclusive mapping of Template and Body
  let dbTemplate: TemplateContent | undefined;
  let dbBody: EmailContent | undefined;
  let dbEmailSubject: string | undefined;

  if (isTemplatedEmail(body)) {
    dbTemplate = {
      id: body.templateContent.templateId,
      // stringified JSON of the original object
      matchedAttributes: body.templateContent.templateAttributes
        ? JSON.stringify(body.templateContent.templateAttributes)
        : undefined,
    };
  } else {
    dbBody = {
      html: body.emailContent.html,
      text: body.emailContent.text,
    };
    dbEmailSubject = body.emailContent.subject;
  }

  // 2. Content builder
  const content: DbEmailContent = {
    subject: dbEmailSubject,
    from: body.from,
    to: dryRun ? { email: SES_SIMULATOR.SUCCESS } : body.to,
    extendedHeaders: body.extendedHeaders,
    template: dbTemplate,
    body: dbBody,
    attachments,
  };

  // 3. Building the final DB item
  const initialStatus: EmailStatus = EmailStatus.Queued;
  const highPriority: EmailPriority = EmailPriority.HIGH;

  return {
    emailId: randomUUID(),
    expiration_time: expirationTime,
    requestId: requestId,
    priority: highPriority,
    status: initialStatus,
    history: [
      {
        status: initialStatus,
        changedAt: now,
      },
    ],
    content: content,
    tag: body.tag,
    clientId: tenantConfiguration.clientId,
    dryRun: dryRun,
    configSetName: tenantConfiguration.configSetName,
    tenantName: tenantConfiguration.tenantName,
    //! TODO: remove
    // TEMPORARY: PROD-only test of SES subscription management. Remove after testing.
    ...(env.server.environment === APP_ENV_VALUES.production &&
    tenantConfiguration.tenantName === 'oml-p-tenant-news-ioapp'
      ? { subscriptionTopicName: 'it-wallet' }
      : {}),
  };
}
