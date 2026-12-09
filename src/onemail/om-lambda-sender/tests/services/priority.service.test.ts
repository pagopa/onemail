import { SqsEventItemHigh } from '#dtos/sqsEventItem.dto';
import { DryRunValidationError } from '#errors/dryRunValidation.error';
import { SubscriptionValidationError } from '#errors/subscriptionValidation.error';
import { handleEmailRecordByPriority } from '#services/priority.service';
import {
  BadRequestException,
  BulkEmailStatus,
  MailFromDomainNotVerifiedException,
  MessageRejected,
  SESv2ServiceException,
} from '@aws-sdk/client-sesv2';
import { EmailPriority, EmailStatus } from 'om-common/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  makeEmailStatusHistoryItem,
  makeQueueRecord,
} from '../__helpers__/emailFixtures.js';

const getEmailById = vi.hoisted(() => vi.fn());
const getEmailsByRequestId = vi.hoisted(() => vi.fn());
const updateEmailStatus = vi.hoisted(() => vi.fn());
const batchUpdateEmailStatuses = vi.hoisted(() => vi.fn());
const sendHighPriorityEmail = vi.hoisted(() => vi.fn());
const sendLowPriorityEmail = vi.hoisted(() => vi.fn());
const publishMetrics = vi.hoisted(() => vi.fn());

vi.mock('#repositories/email.repository', () => ({
  getEmailById,
  getEmailsByRequestId,
  updateEmailStatus,
  batchUpdateEmailStatuses,
}));
vi.mock('#services/email.service', () => ({
  sendHighPriorityEmail,
  sendLowPriorityEmail,
}));
vi.mock('om-common/repositories', () => ({
  publishMetrics,
  SenderMetricName: {
    InvalidRecord: 'InvalidRecord',
    EmailNotFound: 'EmailNotFound',
    EmailBatchNotFound: 'EmailBatchNotFound',
    HighPriorityDryRunError: 'HighPriorityDryRunError',
    HighPriorityRejected: 'HighPriorityRejected',
    HighPriorityDispatched: 'HighPriorityDispatched',
    EmailWithAttachmentsDispatched: 'EmailWithAttachmentsDispatched',
    LowPriorityDryRunError: 'LowPriorityDryRunError',
    LowPriorityRejected: 'LowPriorityRejected',
    LowPriorityDispatched: 'LowPriorityDispatched',
    LowPriorityRetryableFailure: 'LowPriorityRetryableFailure',
    HighPriorityExhaustedInternalRetries:
      'HighPriorityExhaustedInternalRetries',
    LowPriorityExhaustedInternalRetries: 'LowPriorityExhaustedInternalRetries',
  },
}));

beforeEach(() => {
  getEmailById.mockReset();
  getEmailsByRequestId.mockReset();
  updateEmailStatus.mockReset();
  batchUpdateEmailStatuses.mockReset();
  sendHighPriorityEmail.mockReset();
  sendLowPriorityEmail.mockReset();
  publishMetrics.mockReset();
});

describe('priority.service high priority flows', () => {
  it('discards invalid records and publishes the invalid metric', async () => {
    await handleEmailRecordByPriority({ body: 'not-json' } as never, true);

    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'InvalidRecord' }]);
  });

  it('marks high priority emails as dry-run errors when SES validation fails', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockRejectedValue(
      new DryRunValidationError('invalid dry-run'),
    );

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: 'email-1' }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: 'email-1',
      status: EmailStatus.DryRunError,
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityDryRunError',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('rejects high priority emails without retry when subscription validation fails', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockRejectedValue(
      new SubscriptionValidationError('topic not enabled'),
    );

    await expect(
      handleEmailRecordByPriority(
        makeQueueRecord({ emailId: 'email-1' }),
        true,
      ),
    ).resolves.toBeUndefined();

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: 'email-1',
      status: EmailStatus.Rejected,
      reason: 'SubscriptionValidationError',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityRejected',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('marks high priority emails as dispatched when SES accepts them', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockResolvedValue('ses-message-id');

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: email.emailId }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: email.emailId,
      status: EmailStatus.Dispatched,
      providerMessageId: 'ses-message-id',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityDispatched',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('skips and restores a queued high-priority email already delivered', async () => {
    const email = makeEmailStatusHistoryItem({
      status: EmailStatus.Queued,
      history: [
        {
          status: EmailStatus.Delivered,
          changedAt: '2025-06-01T12:00:00Z',
        },
      ],
    });
    getEmailById.mockResolvedValue(email);

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: email.emailId }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: email.emailId,
      status: EmailStatus.Delivered,
      reason: 'Retry skipped: email was already delivered',
    });
    expect(sendHighPriorityEmail).not.toHaveBeenCalled();
    expect(publishMetrics).not.toHaveBeenCalled();
  });

  it('dispatches high priority emails with attachments', async () => {
    const email = makeEmailStatusHistoryItem({
      content: {
        from: { email: 'sender@example.com' },
        to: { email: 'user@example.com' },
        body: { html: '<p>Hello</p>' },
        attachments: [
          {
            filename: 'document.txt',
            contentType: 'text/plain',
            s3Key: 'key-a',
          },
        ],
      },
    });
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockResolvedValue('ses-message-id');

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: email.emailId }),
      true,
    );

    expect(sendHighPriorityEmail).toHaveBeenCalledWith(email);
    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: email.emailId,
      status: EmailStatus.Dispatched,
      providerMessageId: 'ses-message-id',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityDispatched',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('marks high priority emails as rejected when SES returns a non-retryable error', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockRejectedValue(
      new BadRequestException({ message: 'bad request', $metadata: {} }),
    );

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: 'email-1' }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: 'email-1',
      status: EmailStatus.Rejected,
      reason: 'BadRequestException',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityRejected',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('marks high priority emails as rejected when SES returns no message id', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockResolvedValue(undefined);

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: email.emailId }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: email.emailId,
      status: EmailStatus.Rejected,
      reason: 'Unknown SES error',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityRejected',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });
});

describe('priority.service high priority SES rejection and guard clauses', () => {
  it('marks high priority emails as rejected when domain is not verified by SES', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockRejectedValue(
      new MailFromDomainNotVerifiedException({
        message: 'domain not verified',
        $metadata: {},
      }),
    );

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: 'email-1' }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: 'email-1',
      status: EmailStatus.Rejected,
      reason: 'MailFromDomainNotVerifiedException',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityRejected',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('marks high priority emails as rejected when message is rejected by SES', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockRejectedValue(
      new MessageRejected({
        message: 'message rejected',
        $metadata: {},
      }),
    );

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: 'email-1' }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: 'email-1',
      status: EmailStatus.Rejected,
      reason: 'MessageRejected',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityRejected',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('discards schema-invalid high priority records and publishes the invalid metric', async () => {
    await handleEmailRecordByPriority(
      makeQueueRecord({ wrongField: 'value' } as unknown as SqsEventItemHigh),
      true,
    );

    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'InvalidRecord' }]);
  });

  it('publishes EmailNotFound and returns early when DB has no record', async () => {
    getEmailById.mockResolvedValue(undefined);

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: 'email-1' }),
      true,
    );

    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'EmailNotFound' }]);
  });

  it('marks high priority emails as rejected when access is denied by SES', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    const accessDenied = new SESv2ServiceException({
      name: 'AccessDeniedException',
      message: 'User is not authorized to perform ses:SendEmail',
      $metadata: {},
      $fault: 'client',
    });
    accessDenied.name = 'AccessDeniedException';
    sendHighPriorityEmail.mockRejectedValue(accessDenied);

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: 'email-1' }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: 'email-1',
      status: EmailStatus.Rejected,
      reason:
        'AccessDeniedException: not authorized to perform the requested SES action',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityRejected',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('marks high priority emails as rejected when SES template is not found', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    const notFound = new SESv2ServiceException({
      name: 'NotFoundException',
      message: 'Template does not exist',
      $metadata: {},
      $fault: 'client',
    });
    notFound.name = 'NotFoundException';
    sendHighPriorityEmail.mockRejectedValue(notFound);

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: 'email-1' }),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: 'email-1',
      status: EmailStatus.Rejected,
      reason:
        'NotFoundException: a SES resource referenced by the email was not found',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityRejected',
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('rethrows unknown SES errors for high priority without updating email status', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);
    sendHighPriorityEmail.mockRejectedValue(
      new Error('unexpected SES failure'),
    );

    await expect(
      handleEmailRecordByPriority(
        makeQueueRecord({ emailId: email.emailId }),
        true,
      ),
    ).rejects.toThrow('SES transient failure');
    expect(updateEmailStatus).not.toHaveBeenCalled();
  });
});

describe('priority.service low priority flows', () => {
  it('discards invalid low priority records and publishes the invalid metric', async () => {
    await handleEmailRecordByPriority({ body: 'not-json' } as never, false);

    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'InvalidRecord' }]);
  });

  it('discards schema-invalid low priority records and publishes the invalid metric', async () => {
    await handleEmailRecordByPriority(
      makeQueueRecord({ wrongField: 'value' } as unknown as SqsEventItemHigh),
      false,
    );

    expect(publishMetrics).toHaveBeenCalledWith([{ name: 'InvalidRecord' }]);
  });

  it('publishes EmailBatchNotFound and returns early when DB has no records', async () => {
    getEmailsByRequestId.mockResolvedValue([]);

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }),
      false,
    );

    expect(publishMetrics).toHaveBeenCalledWith([
      { name: 'EmailBatchNotFound' },
    ]);
  });

  it('restores delivered emails and excludes them from a low-priority batch', async () => {
    const deliveredEmail = makeEmailStatusHistoryItem({
      emailId: 'email-delivered',
      priority: EmailPriority.LOW,
      status: EmailStatus.Queued,
      history: [
        {
          status: EmailStatus.Delivered,
          changedAt: '2025-06-01T12:00:00Z',
        },
      ],
    });
    const pendingEmail = makeEmailStatusHistoryItem({
      emailId: 'email-pending',
      priority: EmailPriority.LOW,
    });
    getEmailsByRequestId.mockResolvedValue([deliveredEmail, pendingEmail]);
    sendLowPriorityEmail.mockResolvedValue({ successful: [], failed: [] });

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }),
      false,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: deliveredEmail.emailId,
      status: EmailStatus.Delivered,
      reason: 'Retry skipped: email was already delivered',
    });
    expect(sendLowPriorityEmail).toHaveBeenCalledWith([pendingEmail]);
  });

  it('does not send a low-priority batch when every email was already delivered', async () => {
    const deliveredEmail = makeEmailStatusHistoryItem({
      priority: EmailPriority.LOW,
      status: EmailStatus.Queued,
      history: [
        {
          status: EmailStatus.Delivered,
          changedAt: '2025-06-01T12:00:00Z',
        },
      ],
    });
    getEmailsByRequestId.mockResolvedValue([deliveredEmail]);

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: deliveredEmail.requestId }),
      false,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: deliveredEmail.emailId,
      status: EmailStatus.Delivered,
      reason: 'Retry skipped: email was already delivered',
    });
    expect(sendLowPriorityEmail).not.toHaveBeenCalled();
  });

  it('marks whole low priority batches as dry-run errors', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    sendLowPriorityEmail.mockRejectedValue(
      new DryRunValidationError('invalid batch'),
    );

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }),
      false,
    );

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      { item: emails[0], status: EmailStatus.DryRunError },
      { item: emails[1], status: EmailStatus.DryRunError },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityDryRunError',
        value: 2,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });

  it('rejects whole low priority batches without retry when subscription validation fails', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    sendLowPriorityEmail.mockRejectedValue(
      new SubscriptionValidationError('bulk path not allowed'),
    );

    await expect(
      handleEmailRecordByPriority(
        makeQueueRecord({ requestId: 'request-1' }),
        false,
      ),
    ).resolves.toBeUndefined();

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      {
        item: emails[0],
        status: EmailStatus.Rejected,
        reason: 'SubscriptionValidationError',
      },
      {
        item: emails[1],
        status: EmailStatus.Rejected,
        reason: 'SubscriptionValidationError',
      },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityRejected',
        value: 2,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });

  it('marks whole low priority batches as rejected on non-retryable SES errors', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    sendLowPriorityEmail.mockRejectedValue(
      new BadRequestException({ message: 'bad request', $metadata: {} }),
    );

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }),
      false,
    );

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      {
        item: emails[0],
        status: EmailStatus.Rejected,
        reason: 'BadRequestException',
      },
      {
        item: emails[1],
        status: EmailStatus.Rejected,
        reason: 'BadRequestException',
      },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityRejected',
        value: 2,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });
});

describe('priority.service low priority SES entry result flows', () => {
  it('throws when retryable failures remain and updates all statuses', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    sendLowPriorityEmail.mockResolvedValue({
      successful: [
        {
          item: emails[0],
          result: {
            Status: BulkEmailStatus.SUCCESS,
            MessageId: 'ses-message-1',
          },
        },
      ],
      failed: [
        {
          item: emails[1],
          result: {
            Status: BulkEmailStatus.FAILED,
            Error: 'temporary issue',
          },
        },
      ],
    });

    await expect(
      handleEmailRecordByPriority(
        makeQueueRecord({ requestId: 'request-1' }),
        false,
      ),
    ).rejects.toThrow('Retryable per-email SES failures');

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      {
        item: emails[0],
        status: EmailStatus.Dispatched,
        providerMessageId: 'ses-message-1',
      },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityDispatched',
        value: 1,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
      {
        name: 'LowPriorityRetryableFailure',
        value: 1,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });

  it('completes low priority processing when all updates are final', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    sendLowPriorityEmail.mockResolvedValue({
      successful: [
        {
          item: emails[0],
          result: {
            Status: BulkEmailStatus.SUCCESS,
            MessageId: 'ses-message-1',
          },
        },
      ],
      failed: [
        {
          item: emails[1],
          result: {
            Status: BulkEmailStatus.MESSAGE_REJECTED,
            Error: 'hard failure',
          },
        },
      ],
    });

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }),
      false,
    );

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      {
        item: emails[0],
        status: EmailStatus.Dispatched,
        providerMessageId: 'ses-message-1',
      },
      {
        item: emails[1],
        status: EmailStatus.Rejected,
        reason: 'hard failure',
      },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityDispatched',
        value: 1,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
      {
        name: 'LowPriorityRejected',
        value: 1,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });
});

describe('priority.service low priority SES rejection and guard clauses', () => {
  it('marks whole low priority batches as rejected when access is denied by SES', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    const accessDenied = new SESv2ServiceException({
      name: 'AccessDeniedException',
      message: 'User is not authorized to perform ses:SendBulkEmail',
      $metadata: {},
      $fault: 'client',
    });
    accessDenied.name = 'AccessDeniedException';
    sendLowPriorityEmail.mockRejectedValue(accessDenied);

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }),
      false,
    );

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      {
        item: emails[0],
        status: EmailStatus.Rejected,
        reason:
          'AccessDeniedException: not authorized to perform the requested SES action',
      },
      {
        item: emails[1],
        status: EmailStatus.Rejected,
        reason:
          'AccessDeniedException: not authorized to perform the requested SES action',
      },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityRejected',
        value: 2,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });

  it('marks whole low priority batches as rejected when SES template is not found', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    const notFound = new SESv2ServiceException({
      name: 'NotFoundException',
      message: 'Template does not exist',
      $metadata: {},
      $fault: 'client',
    });
    notFound.name = 'NotFoundException';
    sendLowPriorityEmail.mockRejectedValue(notFound);

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }),
      false,
    );

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      {
        item: emails[0],
        status: EmailStatus.Rejected,
        reason:
          'NotFoundException: a SES resource referenced by the email was not found',
      },
      {
        item: emails[1],
        status: EmailStatus.Rejected,
        reason:
          'NotFoundException: a SES resource referenced by the email was not found',
      },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityRejected',
        value: 2,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });

  it('rethrows unknown SES errors for low priority without updating email statuses', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);
    sendLowPriorityEmail.mockRejectedValue(new Error('unexpected SES failure'));

    await expect(
      handleEmailRecordByPriority(
        makeQueueRecord({ requestId: 'request-1' }),
        false,
      ),
    ).rejects.toThrow('SES transient failure');
    expect(batchUpdateEmailStatuses).not.toHaveBeenCalled();
  });
});

describe('priority.service internal retry exhaustion', () => {
  it('marks high priority email as rejected and publishes exhausted metric when max attempts exceeded', async () => {
    const email = makeEmailStatusHistoryItem();
    getEmailById.mockResolvedValue(email);

    await handleEmailRecordByPriority(
      makeQueueRecord({ emailId: email.emailId }, 6),
      true,
    );

    expect(updateEmailStatus).toHaveBeenCalledWith({
      emailId: email.emailId,
      status: EmailStatus.Rejected,
      reason: 'Max internal retries exceeded',
    });
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityExhaustedInternalRetries',
        value: 1,
        dimensions: { clientId: email.clientId, tenantName: email.tenantName },
      },
    ]);
  });

  it('marks all low priority emails as rejected and publishes exhausted metric when max attempts exceeded', async () => {
    const emails = [
      makeEmailStatusHistoryItem({
        emailId: 'email-1',
        priority: EmailPriority.LOW,
      }),
      makeEmailStatusHistoryItem({
        emailId: 'email-2',
        priority: EmailPriority.LOW,
      }),
    ];
    getEmailsByRequestId.mockResolvedValue(emails);

    await handleEmailRecordByPriority(
      makeQueueRecord({ requestId: 'request-1' }, 6),
      false,
    );

    expect(batchUpdateEmailStatuses).toHaveBeenCalledWith([
      {
        item: emails[0],
        status: EmailStatus.Rejected,
        reason: 'Max internal retries exceeded',
      },
      {
        item: emails[1],
        status: EmailStatus.Rejected,
        reason: 'Max internal retries exceeded',
      },
    ]);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityExhaustedInternalRetries',
        value: 2,
        dimensions: {
          clientId: emails[0].clientId,
          tenantName: emails[0].tenantName,
        },
      },
    ]);
  });
});
