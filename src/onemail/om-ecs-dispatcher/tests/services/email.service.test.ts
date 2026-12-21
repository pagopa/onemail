import env from '#config/env';
import {
  getEmailStatus,
  sanitizeHtmlContent,
  sanitizeTemplateContent,
  sendEmailLowPriority,
  sendEmailTransactional,
} from '#services/email.service';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { EmailPriority, EmailStatus } from 'om-common/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  expectCommandInput,
  getNthCommand,
} from '../../../testing/commandAssertions.js';
import {
  makeHighPriorityEmailDto,
  makeLowPriorityEmailDto,
  makeTenantConfiguration,
} from '../__helpers__/dtoFactories.js';

const dynamoSend = vi.hoisted(() => vi.fn());
const sqsSend = vi.hoisted(() => vi.fn());
const randomUUID = vi.hoisted(() => vi.fn());
const publishMetrics = vi.hoisted(() => vi.fn());
const putAttachment = vi.hoisted(() => vi.fn());
const deleteAttachment = vi.hoisted(() => vi.fn());
const validateAttachments = vi.hoisted(() => vi.fn());
const findBlacklistedAddresses = vi.hoisted(() => vi.fn());
const getByTemplateName = vi.hoisted(() => vi.fn());

vi.mock('#repositories/template.repository', () => ({
  templateRepository: { getByTemplateName },
}));

vi.mock('#connectors/dynamo.connector', () => ({
  dynamoClient: { send: dynamoSend },
}));
vi.mock('#connectors/sqs.connector', () => ({
  sqsClient: { send: sqsSend },
}));
vi.mock('#repositories/attachment.repository', () => ({
  putAttachment,
  deleteAttachment,
}));
vi.mock('#repositories/blacklist.repository', () => ({
  findBlacklistedAddresses,
}));
vi.mock('#utils/attachmentValidator', () => ({ validateAttachments }));
vi.mock('node:crypto', () => ({ randomUUID }));
vi.mock('om-common/repositories', () => ({
  DispatcherMetricName: {
    HighPriorityAccepted: 'HighPriorityAccepted',
    LowPriorityAccepted: 'LowPriorityAccepted',
    EmailStatusNotFound: 'EmailStatusNotFound',
    MultipleTenantForClient: 'MultipleTenantForClient',
    TenantConfigurationNotFound: 'TenantConfigurationNotFound',
    UnauthorizedTenant: 'UnauthorizedTenant',
    AttachmentRejected: 'AttachmentRejected',
    BlacklistHit: 'BlacklistHit',
    BlacklistCheckFailed: 'BlacklistCheckFailed',
  },
  publishMetrics,
}));

beforeEach(() => {
  vi.clearAllMocks();
  env.aws.templateRegistry.enabled = false;
  validateAttachments.mockResolvedValue([]);
  findBlacklistedAddresses.mockResolvedValue(new Map());
});

describe('email.service - template registry', () => {
  const templateName = 'ced_welcome_v1';
  const sendTemplate = (priority: 'high' | 'low', dryRun = false) =>
    priority === 'high'
      ? sendEmailTransactional(
          makeHighPriorityEmailDto({
            emailContent: undefined,
            templateContent: { templateId: templateName },
          }),
          dryRun,
          'tenant-a',
        )
      : sendEmailLowPriority(
          makeLowPriorityEmailDto({ templateId: templateName }),
          dryRun,
          'tenant-a',
        );

  beforeEach(() => {
    env.aws.templateRegistry.enabled = true;
    dynamoSend.mockResolvedValue({});
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    randomUUID.mockReturnValue('request-id');
  });

  it.each(['high', 'low'] as const)(
    'accepts an owned %s priority template',
    async (priority) => {
      getByTemplateName.mockResolvedValue({
        templateName,
        tenantName: 'tenant-a',
        lastModifiedDate: '2026-10-13T00:00:00.000Z',
        status: 'ACTIVE',
      });
      await sendTemplate(priority);
      expect(getByTemplateName).toHaveBeenCalledWith(templateName);
      expect(dynamoSend).toHaveBeenCalledTimes(2);
      expect(sqsSend).toHaveBeenCalledOnce();
    },
  );

  it.each(['high', 'low'] as const)(
    'rejects a missing %s priority template before writes',
    async (priority) => {
      getByTemplateName.mockResolvedValue(undefined);
      await expect(sendTemplate(priority)).rejects.toMatchObject({
        statusCode: 404,
        errorCode: 'R001',
      });
      expect(dynamoSend).toHaveBeenCalledOnce();
      expect(sqsSend).not.toHaveBeenCalled();
      expect(putAttachment).not.toHaveBeenCalled();
    },
  );

  it.each(['high', 'low'] as const)(
    'rejects a logically retired %s priority template before writes',
    async (priority) => {
      getByTemplateName.mockResolvedValue({
        templateName,
        tenantName: 'tenant-a',
        lastModifiedDate: '2026-10-13T00:00:00.000Z',
        status: 'RETIRED',
        retiredAt: '2026-10-20T00:00:00Z',
      });
      await expect(sendTemplate(priority)).rejects.toMatchObject({
        statusCode: 404,
        errorCode: 'R001',
      });
      expect(dynamoSend).toHaveBeenCalledOnce();
      expect(sqsSend).not.toHaveBeenCalled();
      expect(putAttachment).not.toHaveBeenCalled();
    },
  );

  it.each(['high', 'low'] as const)(
    'rejects an unknown %s priority template status before writes',
    async (priority) => {
      getByTemplateName.mockResolvedValue({
        templateName,
        tenantName: 'tenant-a',
        lastModifiedDate: '2026-10-13T00:00:00.000Z',
        status: 'PENDING',
      });
      await expect(sendTemplate(priority)).rejects.toMatchObject({
        statusCode: 404,
        errorCode: 'R001',
      });
      expect(dynamoSend).toHaveBeenCalledOnce();
      expect(sqsSend).not.toHaveBeenCalled();
      expect(putAttachment).not.toHaveBeenCalled();
    },
  );

  it.each([
    { status: undefined },
    { status: 'RETIRED' },
    { status: 'ACTIVE', retiredAt: '2026-10-20T00:00:00Z' },
  ])('rejects unusable template metadata: %j', async (metadata) => {
    getByTemplateName.mockResolvedValue({
      templateName,
      tenantName: 'tenant-a',
      ...metadata,
    });

    await expect(sendTemplate('high')).rejects.toMatchObject({
      statusCode: 404,
      errorCode: 'R001',
    });
    expect(dynamoSend).toHaveBeenCalledOnce();
    expect(sqsSend).not.toHaveBeenCalled();
    expect(putAttachment).not.toHaveBeenCalled();
  });

  it.each(['high', 'low'] as const)(
    'rejects a foreign %s priority template before writes',
    async (priority) => {
      getByTemplateName.mockResolvedValue({
        tenantName: 'tenant-other',
        status: 'ACTIVE',
      });
      await expect(sendTemplate(priority)).rejects.toMatchObject({
        statusCode: 401,
        errorCode: 'T001',
      });
      expect(dynamoSend).toHaveBeenCalledOnce();
      expect(sqsSend).not.toHaveBeenCalled();
    },
  );

  it.each(['high', 'low'] as const)(
    'propagates the registry error for %s priority on outage',
    async (priority) => {
      const error = new Error('DynamoDB unavailable');
      getByTemplateName.mockRejectedValue(error);
      await expect(sendTemplate(priority)).rejects.toBe(error);
      expect(dynamoSend).toHaveBeenCalledOnce();
      expect(sqsSend).not.toHaveBeenCalled();
    },
  );

  it.each(['high', 'low'] as const)(
    'checks %s priority dry-run templates too',
    async (priority) => {
      getByTemplateName.mockResolvedValue(undefined);
      await expect(sendTemplate(priority, true)).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(sqsSend).not.toHaveBeenCalled();
    },
  );

  it('leaves direct-body sends unchanged when enabled', async () => {
    await sendEmailTransactional(makeHighPriorityEmailDto(), false, 'tenant-a');
    expect(getByTemplateName).not.toHaveBeenCalled();
    expect(sqsSend).toHaveBeenCalledOnce();
  });

  it('uses the authenticated configuration tenant rather than the header value', async () => {
    dynamoSend.mockReset();
    dynamoSend.mockResolvedValueOnce({
      Items: [
        { ...makeTenantConfiguration(), tenantName: 'configured-tenant' },
      ],
    });
    getByTemplateName.mockResolvedValue({
      tenantName: 'tenant-a',
      status: 'ACTIVE',
    });
    await expect(sendTemplate('high')).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(sqsSend).not.toHaveBeenCalled();
  });

  it('bypasses the registry when rollout is disabled', async () => {
    env.aws.templateRegistry.enabled = false;
    await sendTemplate('low');
    expect(getByTemplateName).not.toHaveBeenCalled();
    expect(sqsSend).toHaveBeenCalledOnce();
  });
});

describe('email.service - sendEmailTransactional', () => {
  it('persists the email and publishes the high priority message', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    randomUUID
      .mockReturnValueOnce('request-id-1')
      .mockReturnValueOnce('email-id-1');

    const result = await sendEmailTransactional(
      makeHighPriorityEmailDto(),
      false,
      'tenant-a',
    );

    expect(result).toEqual({ requestId: 'request-id-1' });
    const putCommand = expectCommandInput(
      dynamoSend,
      { TableName: env.aws.emailDbTable },
      1,
    );
    const putItem = (
      putCommand.input as {
        Item: {
          requestId: string;
          emailId: string;
          content: { to: { email: string } };
        };
      }
    ).Item;
    expect(putItem.requestId).toBe('request-id-1');
    expect(putItem.emailId).toBe('email-id-1');
    expect(putItem.content.to.email).toBe('user@example.com');
    expect((putItem as { clientId?: string }).clientId).toBe('client-id-a');

    expectCommandInput(
      sqsSend,
      {
        QueueUrl: env.aws.sqs.highPriorityQueueUrl,
        MessageBody: JSON.stringify({ emailId: 'email-id-1' }),
      },
      0,
    );

    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'HighPriorityAccepted',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });

  it('throws INVALID_TENANT when tenant configuration is missing', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [] });

    await expect(
      sendEmailTransactional(makeHighPriorityEmailDto(), false, 'tenant-a'),
    ).rejects.toMatchObject({
      statusCode: 401,
      errorCode: 'T001',
    });

    expect(sqsSend).not.toHaveBeenCalled();
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'TenantConfigurationNotFound',
        dimensions: { tenantName: 'tenant-a' },
      },
    ]);
  });

  it('throws INVALID_TENANT when more than one tenant configuration exists', async () => {
    dynamoSend.mockResolvedValueOnce({
      Items: [
        makeTenantConfiguration(),
        {
          tenantName: 'tenant-a',
          configSetName: 'config-set-b',
          clientId: 'client-id-b',
        },
      ],
    });

    await expect(
      sendEmailTransactional(makeHighPriorityEmailDto(), false, 'tenant-a'),
    ).rejects.toMatchObject({
      statusCode: 401,
      errorCode: 'T001',
    });

    expect(sqsSend).not.toHaveBeenCalled();
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'MultipleTenantForClient',
        dimensions: { tenantName: 'tenant-a' },
      },
    ]);
  });
});

describe('email.service - transactional attachments', () => {
  it('uploads an attachment before persisting its reference and publishing SQS', async () => {
    const attachment = {
      filename: 'document.pdf',
      contentType: 'application/pdf' as const,
      content: 'ignored-by-mocked-validator',
    };
    const validatedAttachment = {
      filename: attachment.filename,
      contentType: attachment.contentType,
      bytes: Buffer.from('%PDF-1.4'),
    };
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    validateAttachments.mockResolvedValueOnce([validatedAttachment]);
    randomUUID
      .mockReturnValueOnce('request-with-attachment')
      .mockReturnValueOnce('attachment-id')
      .mockReturnValueOnce('email-with-attachment');

    await sendEmailTransactional(
      makeHighPriorityEmailDto({ attachments: [attachment] }),
      false,
      'tenant-a',
    );

    expect(putAttachment).toHaveBeenCalledWith({
      key: 'tenant-a/attachment-id/document.pdf',
      body: validatedAttachment.bytes,
      contentType: 'application/pdf',
    });
    const putCommand = expectCommandInput(
      dynamoSend,
      { TableName: env.aws.emailDbTable },
      1,
    );
    expect(
      (putCommand.input as { Item: { content: { attachments: unknown[] } } })
        .Item.content.attachments,
    ).toMatchObject([
      {
        filename: 'document.pdf',
        s3Key: 'tenant-a/attachment-id/document.pdf',
      },
    ]);
    expect(sqsSend).toHaveBeenCalledTimes(1);
    expect(publishMetrics).not.toHaveBeenCalledWith([
      expect.objectContaining({ name: 'AttachmentRejected' }),
    ]);
  });

  it('does not persist or publish when attachment validation fails', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    validateAttachments.mockRejectedValueOnce(new Error('invalid attachment'));

    await expect(
      sendEmailTransactional(
        makeHighPriorityEmailDto({
          attachments: [
            {
              filename: 'document.pdf',
              contentType: 'application/pdf',
              content: 'invalid',
            },
          ],
        }),
        false,
        'tenant-a',
      ),
    ).rejects.toThrow('invalid attachment');

    expect(putAttachment).not.toHaveBeenCalled();
    expect(sqsSend).not.toHaveBeenCalled();
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'AttachmentRejected',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });

  it('deletes already uploaded attachments when a later upload fails', async () => {
    const firstAttachment = {
      filename: 'first.pdf',
      contentType: 'application/pdf' as const,
      bytes: Buffer.from('%PDF-1.4 first'),
    };
    const secondAttachment = {
      filename: 'second.pdf',
      contentType: 'application/pdf' as const,
      bytes: Buffer.from('%PDF-1.4 second'),
    };
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    validateAttachments.mockResolvedValueOnce([
      firstAttachment,
      secondAttachment,
    ]);
    randomUUID
      .mockReturnValueOnce('request-id')
      .mockReturnValueOnce('first-attachment-id')
      .mockReturnValueOnce('second-attachment-id');
    putAttachment
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('s3 error'));

    await expect(
      sendEmailTransactional(
        makeHighPriorityEmailDto({
          attachments: [
            {
              filename: 'first.pdf',
              contentType: 'application/pdf',
              content: 'ignored',
            },
            {
              filename: 'second.pdf',
              contentType: 'application/pdf',
              content: 'ignored',
            },
          ],
        }),
        false,
        'tenant-a',
      ),
    ).rejects.toThrow('Attachment upload failed');

    expect(putAttachment).toHaveBeenCalledTimes(2);
    expect(deleteAttachment).toHaveBeenCalledTimes(1);
    expect(deleteAttachment).toHaveBeenCalledWith(
      'tenant-a/first-attachment-id/first.pdf',
    );
    expect(dynamoSend).not.toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          TableName: env.aws.emailDbTable,
          Item: expect.anything(),
        }),
      }),
    );
    expect(sqsSend).not.toHaveBeenCalled();
  });

  it('throws a generic upload error when every attachment upload fails', async () => {
    const firstAttachment = {
      filename: 'first.pdf',
      contentType: 'application/pdf' as const,
      bytes: Buffer.from('%PDF-1.4 first'),
    };
    const secondAttachment = {
      filename: 'second.pdf',
      contentType: 'application/pdf' as const,
      bytes: Buffer.from('%PDF-1.4 second'),
    };
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    validateAttachments.mockResolvedValueOnce([
      firstAttachment,
      secondAttachment,
    ]);
    randomUUID
      .mockReturnValueOnce('request-id')
      .mockReturnValueOnce('first-attachment-id')
      .mockReturnValueOnce('second-attachment-id');
    putAttachment
      .mockRejectedValueOnce(new Error('first s3 error'))
      .mockRejectedValueOnce(new Error('second s3 error'));

    await expect(
      sendEmailTransactional(
        makeHighPriorityEmailDto({
          attachments: [
            {
              filename: 'first.pdf',
              contentType: 'application/pdf',
              content: 'ignored',
            },
            {
              filename: 'second.pdf',
              contentType: 'application/pdf',
              content: 'ignored',
            },
          ],
        }),
        false,
        'tenant-a',
      ),
    ).rejects.toThrow('Attachment upload failed');

    expect(putAttachment).toHaveBeenCalledTimes(2);
    expect(deleteAttachment).not.toHaveBeenCalled();
    expect(dynamoSend).toHaveBeenCalledTimes(1);
    expect(sqsSend).not.toHaveBeenCalled();
  });
});

describe('email.service - sendEmailLowPriority', () => {
  it('splits low priority batches over the DynamoDB write limit', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    randomUUID.mockReturnValueOnce('request-id-2');
    for (let index = 1; index <= 26; index += 1) {
      randomUUID.mockReturnValueOnce(`email-id-${index}`);
    }

    const sendingInfo = Array.from({ length: 26 }, (_, index) => ({
      to: { email: `user${index + 1}@example.com` },
      templateAttributes: { item: index + 1 },
    }));

    const result = await sendEmailLowPriority(
      makeLowPriorityEmailDto({ sendingInfo }),
      false,
      'tenant-a',
    );

    expect(result).toEqual({ requestId: 'request-id-2' });
    expect(dynamoSend).toHaveBeenCalledTimes(3);

    const firstBatch = getNthCommand(dynamoSend, 1) as {
      input: { RequestItems: Record<string, unknown[]> };
    };
    const secondBatch = getNthCommand(dynamoSend, 2) as {
      input: { RequestItems: Record<string, unknown[]> };
    };

    expect(firstBatch.input.RequestItems[env.aws.emailDbTable]).toHaveLength(
      25,
    );
    expect(secondBatch.input.RequestItems[env.aws.emailDbTable]).toHaveLength(
      1,
    );

    const firstBatchFirstItem = firstBatch.input.RequestItems[
      env.aws.emailDbTable
    ][0] as {
      PutRequest: {
        Item: {
          clientId: string;
        };
      };
    };
    expect(firstBatchFirstItem.PutRequest.Item.clientId).toBe('client-id-a');

    expectCommandInput(
      sqsSend,
      {
        QueueUrl: env.aws.sqs.lowPriorityQueueUrl,
        MessageBody: JSON.stringify({ requestId: 'request-id-2' }),
      },
      0,
    );

    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'LowPriorityAccepted',
        value: 26,
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });

  it('throws INVALID_TENANT when tenant configuration is missing', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [] });

    await expect(
      sendEmailLowPriority(makeLowPriorityEmailDto(), false, 'tenant-a'),
    ).rejects.toMatchObject({
      statusCode: 401,
      errorCode: 'T001',
    });

    expect(sqsSend).not.toHaveBeenCalled();
  });

  it('uploads one shared attachment for all low-priority recipients', async () => {
    const attachment = {
      filename: 'document.pdf',
      contentType: 'application/pdf' as const,
      content: 'ignored-by-mocked-validator',
    };
    const validatedAttachment = {
      filename: attachment.filename,
      contentType: attachment.contentType,
      bytes: Buffer.from('%PDF-1.4'),
    };
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    validateAttachments.mockResolvedValueOnce([validatedAttachment]);
    randomUUID
      .mockReturnValueOnce('low-request')
      .mockReturnValueOnce('low-attachment-id')
      .mockReturnValueOnce('low-email-1')
      .mockReturnValueOnce('low-email-2');

    const result = await sendEmailLowPriority(
      makeLowPriorityEmailDto({
        attachments: [attachment],
        sendingInfo: [
          { to: { email: 'first@example.com' } },
          { to: { email: 'second@example.com' } },
        ],
      }),
      false,
      'tenant-a',
    );

    expect(result).toEqual({ requestId: 'low-request' });
    expect(putAttachment).toHaveBeenCalledTimes(1);
    const batchCommand = getNthCommand(dynamoSend, 1) as {
      input: {
        RequestItems: Record<
          string,
          {
            PutRequest: {
              Item: { content: { attachments: { s3Key: string }[] } };
            };
          }[]
        >;
      };
    };
    const items = batchCommand.input.RequestItems[env.aws.emailDbTable];
    expect(items[0].PutRequest.Item.content.attachments[0].s3Key).toBe(
      items[1].PutRequest.Item.content.attachments[0].s3Key,
    );
    expect(items[0].PutRequest.Item.content.attachments[0].s3Key).toContain(
      'tenant-a/',
    );
  });

  it('validates dry-run attachments without uploading them', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    validateAttachments.mockResolvedValueOnce([
      {
        filename: 'document.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4'),
      },
    ]);

    await sendEmailLowPriority(
      makeLowPriorityEmailDto({
        attachments: [
          {
            filename: 'document.pdf',
            contentType: 'application/pdf',
            content: 'ignored-by-mocked-validator',
          },
        ],
      }),
      true,
      'tenant-a',
    );

    expect(validateAttachments).toHaveBeenCalledTimes(1);
    expect(putAttachment).not.toHaveBeenCalled();
  });
});

const blacklistOf = (...addresses: string[]) => new Set(addresses);

describe('email.service - high priority blacklist check', () => {
  it('rejects a high priority request whose recipient is blacklisted', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockResolvedValueOnce(
      blacklistOf('user@example.com'),
    );

    await expect(
      sendEmailTransactional(makeHighPriorityEmailDto(), false, 'tenant-a'),
    ).rejects.toMatchObject({
      statusCode: 422,
      errorCode: 'B001',
      message: 'Email address is in blacklist',
    });

    expect(putAttachment).not.toHaveBeenCalled();
    expect(sqsSend).not.toHaveBeenCalled();
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'BlacklistHit',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });

  it('checks the blacklist during a dry run for a non-blacklisted recipient', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    randomUUID
      .mockReturnValueOnce('request-id-dry')
      .mockReturnValueOnce('email-id-dry');

    await sendEmailTransactional(makeHighPriorityEmailDto(), true, 'tenant-a');

    expect(findBlacklistedAddresses).toHaveBeenCalledWith(['user@example.com']);
    expect(sqsSend).toHaveBeenCalledTimes(1);
  });

  it('rejects a high priority dry run whose recipient is blacklisted', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockResolvedValueOnce(
      blacklistOf('user@example.com'),
    );

    await expect(
      sendEmailTransactional(makeHighPriorityEmailDto(), true, 'tenant-a'),
    ).rejects.toMatchObject({ statusCode: 422, errorCode: 'B001' });

    expect(dynamoSend).toHaveBeenCalledTimes(1);
    expect(sqsSend).not.toHaveBeenCalled();
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'BlacklistHit',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });

  it('accepts a high priority request when the recipient is not blacklisted', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    randomUUID
      .mockReturnValueOnce('request-id-ok')
      .mockReturnValueOnce('email-id-ok');

    const result = await sendEmailTransactional(
      makeHighPriorityEmailDto(),
      false,
      'tenant-a',
    );

    expect(findBlacklistedAddresses).toHaveBeenCalledWith(['user@example.com']);
    expect(result).toEqual({ requestId: 'request-id-ok' });
  });

  it('proceeds and reports the failure when the blacklist lookup throws', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockRejectedValueOnce(new Error('Throttled'));
    randomUUID
      .mockReturnValueOnce('request-id-open')
      .mockReturnValueOnce('email-id-open');

    const result = await sendEmailTransactional(
      makeHighPriorityEmailDto(),
      false,
      'tenant-a',
    );

    expect(result).toEqual({ requestId: 'request-id-open' });
    expect(sqsSend).toHaveBeenCalledTimes(1);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'BlacklistCheckFailed',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });

  it('fails open during a dry-run blacklist lookup failure', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockRejectedValueOnce(new Error('Throttled'));
    randomUUID
      .mockReturnValueOnce('request-id-dry-open')
      .mockReturnValueOnce('email-id-dry-open');

    const result = await sendEmailTransactional(
      makeHighPriorityEmailDto(),
      true,
      'tenant-a',
    );

    expect(result).toEqual({ requestId: 'request-id-dry-open' });
    expect(sqsSend).toHaveBeenCalledTimes(1);
    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'BlacklistCheckFailed',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });
});

describe('email.service - low priority blacklist check', () => {
  it('rejects a low priority request when every recipient is blacklisted', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockResolvedValueOnce(
      blacklistOf('user1@example.com', 'user2@example.com'),
    );

    await expect(
      sendEmailLowPriority(
        makeLowPriorityEmailDto({
          sendingInfo: [
            { to: { email: 'user1@example.com' } },
            { to: { email: 'user2@example.com' } },
          ],
        }),
        false,
        'tenant-a',
      ),
    ).rejects.toMatchObject({ statusCode: 422, errorCode: 'B001' });

    expect(putAttachment).not.toHaveBeenCalled();
    expect(sqsSend).not.toHaveBeenCalled();
  });

  it('processes the remaining recipients and reports the discarded ones', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockResolvedValueOnce(
      blacklistOf('user2@example.com'),
    );
    randomUUID
      .mockReturnValueOnce('request-id-partial')
      .mockReturnValueOnce('email-id-partial');

    const result = await sendEmailLowPriority(
      makeLowPriorityEmailDto({
        sendingInfo: [
          { to: { email: 'user1@example.com' } },
          { to: { email: 'user2@example.com' } },
        ],
      }),
      false,
      'tenant-a',
    );

    expect(result).toEqual({
      requestId: 'request-id-partial',
      unhandledEmails: [
        {
          address: 'user2@example.com',
          reason: 'Email address is in blacklist',
        },
      ],
    });

    const writeCommand = getNthCommand(dynamoSend, 1) as {
      input: {
        RequestItems: Record<
          string,
          { PutRequest: { Item: { content: { to: { email: string } } } } }[]
        >;
      };
    };
    const writtenItems = writeCommand.input.RequestItems[env.aws.emailDbTable];
    expect(writtenItems).toHaveLength(1);
    expect(writtenItems[0].PutRequest.Item.content.to.email).toBe(
      'user1@example.com',
    );
  });

  it('filters blacklisted recipients during a dry run and maps accepted recipients to the simulator', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockResolvedValueOnce(
      blacklistOf('user2@example.com'),
    );
    randomUUID
      .mockReturnValueOnce('request-id-dry-partial')
      .mockReturnValueOnce('email-id-dry-partial');

    const result = await sendEmailLowPriority(
      makeLowPriorityEmailDto({
        sendingInfo: [
          { to: { email: 'user1@example.com' } },
          { to: { email: 'user2@example.com' } },
        ],
      }),
      true,
      'tenant-a',
    );

    expect(result).toEqual({
      requestId: 'request-id-dry-partial',
      unhandledEmails: [
        {
          address: 'user2@example.com',
          reason: 'Email address is in blacklist',
        },
      ],
    });

    const writeCommand = getNthCommand(dynamoSend, 1) as {
      input: {
        RequestItems: Record<
          string,
          { PutRequest: { Item: { content: { to: { email: string } } } } }[]
        >;
      };
    };
    const writtenItems = writeCommand.input.RequestItems[env.aws.emailDbTable];
    expect(writtenItems).toHaveLength(1);
    expect(writtenItems[0].PutRequest.Item.content.to.email).toBe(
      'success@simulator.amazonses.com',
    );
  });

  it('rejects a dry-run request when every recipient is blacklisted', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    findBlacklistedAddresses.mockResolvedValueOnce(
      blacklistOf('user1@example.com', 'user2@example.com'),
    );

    await expect(
      sendEmailLowPriority(
        makeLowPriorityEmailDto({
          sendingInfo: [
            { to: { email: 'user1@example.com' } },
            { to: { email: 'user2@example.com' } },
          ],
        }),
        true,
        'tenant-a',
      ),
    ).rejects.toMatchObject({ statusCode: 422, errorCode: 'B001' });

    expect(sqsSend).not.toHaveBeenCalled();
  });

  it('omits unhandledEmails when every recipient is accepted', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    randomUUID
      .mockReturnValueOnce('request-id-clean')
      .mockReturnValueOnce('email-id-clean');

    const result = await sendEmailLowPriority(
      makeLowPriorityEmailDto(),
      false,
      'tenant-a',
    );

    expect(result).toEqual({ requestId: 'request-id-clean' });
  });
});

describe('email.service - getEmailStatus public projection', () => {
  it.each([EmailStatus.NonRetryableSoftBounce, EmailStatus.MaxRetriesReached])(
    'returns persisted %s unchanged in the current status and public history',
    async (status) => {
      const record = {
        emailId: 'legacy-email-id',
        priority: EmailPriority.HIGH,
        tenantName: 'tenant-a',
        status,
        updatedAt: '2026-01-01T10:03:00.000Z',
        content: { to: { email: 'user@example.com' } },
        history: [
          {
            status: EmailStatus.Dispatched,
            changedAt: '2026-01-01T10:01:00.000Z',
            providerMessageId: 'message-id',
          },
          {
            status,
            changedAt: '2026-01-01T10:02:00.000Z',
            reason: 'Original bounce reason',
            feedbackId: 'feedback-id',
            providerMessageId: 'message-id',
          },
        ],
      };
      const persistedRecord = structuredClone(record);
      dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
      dynamoSend.mockResolvedValueOnce({ Items: [record] });

      const result = await getEmailStatus('legacy-request-id', 'tenant-a');

      expect(result).toStrictEqual([
        {
          emailId: 'legacy-email-id',
          priority: EmailPriority.HIGH,
          status,
          to: { email: 'user@example.com' },
          history: [
            {
              status,
              changedAt: '2026-01-01T10:02:00.000Z',
              reason: 'Original bounce reason',
            },
            {
              status: EmailStatus.Dispatched,
              changedAt: '2026-01-01T10:01:00.000Z',
              reason: undefined,
            },
          ],
          attempts: 1,
        },
      ]);
      expect(dynamoSend).toHaveBeenCalledTimes(2);
      expect(dynamoSend).toHaveBeenNthCalledWith(1, expect.any(QueryCommand));
      expect(dynamoSend).toHaveBeenNthCalledWith(2, expect.any(QueryCommand));
      expect(record).toEqual(persistedRecord);
    },
  );
});

describe('email.service - getEmailStatus', () => {
  it('returns the history sorted in descending timestamp order', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    dynamoSend.mockResolvedValueOnce({
      Items: [
        {
          emailId: 'email-id-3',
          requestId: 'request-id-3',
          priority: EmailPriority.HIGH,
          status: EmailStatus.Delivered,
          history: [
            {
              status: EmailStatus.Queued,
              changedAt: '2026-01-01T10:00:00.000Z',
            },
            {
              status: EmailStatus.Delivered,
              changedAt: '2026-01-01T11:00:00.000Z',
            },
          ],
          content: {
            from: { email: 'sender@example.com' },
            to: { email: 'user@example.com' },
            attachments: [
              {
                filename: 'document.pdf',
                contentType: 'application/pdf',
                s3Key: 'tenant-a/document.pdf',
              },
            ],
          },
          clientId: 'client-id',
          dryRun: false,
          tenantName: 'tenant-a',
          configSetName: 'config-set-a',
        },
      ],
    });

    const result = await getEmailStatus('request-id-3', 'tenant-a');

    expectCommandInput(
      dynamoSend,
      {
        TableName: env.aws.emailDbTable,
        IndexName: env.aws.emailDbRequestIdGSI,
      },
      1,
    );
    expect(result).toEqual([
      {
        emailId: 'email-id-3',
        priority: EmailPriority.HIGH,
        status: EmailStatus.Delivered,
        to: { email: 'user@example.com' },
        history: [
          {
            status: EmailStatus.Delivered,
            changedAt: '2026-01-01T11:00:00.000Z',
          },
          {
            status: EmailStatus.Queued,
            changedAt: '2026-01-01T10:00:00.000Z',
          },
        ],
        attempts: 0,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('private-bucket');
    expect(JSON.stringify(result)).not.toContain('tenant-a/document.pdf');
  });

  it('throws an ApiError when the requested email status does not exist', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    dynamoSend.mockResolvedValueOnce({ Items: [] });

    await expect(
      getEmailStatus('missing-request-id', 'tenant-a'),
    ).rejects.toMatchObject({
      name: 'ApiError',
      statusCode: 404,
      errorCode: 'R001',
    });

    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'EmailStatusNotFound',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });

  it('counts Dispatched events in history as attempts', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    dynamoSend.mockResolvedValueOnce({
      Items: [
        {
          emailId: 'email-id-4',
          requestId: 'request-id-4',
          priority: EmailPriority.HIGH,
          status: EmailStatus.Delivered,
          history: [
            {
              status: EmailStatus.Queued,
              changedAt: '2026-01-01T10:00:00.000Z',
            },
            {
              status: EmailStatus.Dispatched,
              changedAt: '2026-01-01T10:01:00.000Z',
            },
            {
              status: EmailStatus.SoftBounce,
              changedAt: '2026-01-01T10:02:00.000Z',
            },
            {
              status: EmailStatus.Dispatched,
              changedAt: '2026-01-01T10:03:00.000Z',
            },
            {
              status: EmailStatus.Delivered,
              changedAt: '2026-01-01T10:04:00.000Z',
            },
          ],
          content: {
            from: { email: 'sender@example.com' },
            to: { email: 'user@example.com' },
          },
          clientId: 'client-id',
          dryRun: false,
          tenantName: 'tenant-a',
          configSetName: 'config-set-a',
        },
      ],
    });

    const result = await getEmailStatus('request-id-4', 'tenant-a');

    expect(result[0].attempts).toBe(2);
  });

  it('throws INVALID_TENANT when the requested status belongs to another tenant', async () => {
    dynamoSend.mockResolvedValueOnce({ Items: [makeTenantConfiguration()] });
    dynamoSend.mockResolvedValueOnce({
      Items: [
        {
          emailId: 'email-id-5',
          requestId: 'request-id-5',
          priority: EmailPriority.HIGH,
          status: EmailStatus.Delivered,
          history: [],
          content: {
            from: { email: 'sender@example.com' },
            to: { email: 'user@example.com' },
          },
          clientId: 'client-id-a',
          dryRun: false,
          configSetName: 'config-set-a',
          tenantName: 'tenant-b',
        },
      ],
    });

    await expect(
      getEmailStatus('request-id-5', 'tenant-a'),
    ).rejects.toMatchObject({
      statusCode: 401,
      errorCode: 'T001',
    });

    expect(publishMetrics).toHaveBeenCalledWith([
      {
        name: 'UnauthorizedTenant',
        dimensions: { tenantName: 'tenant-a', clientId: 'client-id-a' },
      },
    ]);
  });
});

describe('sanitizeTemplateContent', () => {
  it.each([
    ['<p>{{{name}}}</p>', '<p>{{name}}</p>'],
    ['<p>{{& name}}</p>', '<p>{{name}}</p>'],
    ['<p>{{ &name}}</p>', '<p>{{name}}</p>'],
    ['<p>{{\n& name}}</p>', '<p>{{name}}</p>'],
    ['<p>{{{first}}} {{{last}}}</p>', '<p>{{first}} {{last}}</p>'],
  ])(
    'normalizes unescaped placeholders before sanitizing: %s',
    (input, expected) => {
      expect(sanitizeTemplateContent(input)).toEqual({
        sanitizedHtml: expected,
        isSanitized: true,
      });
    },
  );

  it('sanitizes unsafe HTML after normalizing placeholders', () => {
    expect(
      sanitizeTemplateContent(
        '<p onclick="evil()">{{{name}}}</p><script>alert(1)</script>',
      ),
    ).toEqual({
      sanitizedHtml: '<p>{{name}}</p>',
      isSanitized: true,
    });
  });

  it('preserves safe placeholders and does not change raw HTML behavior', () => {
    const html = '<p>{{name}}</p>';
    expect(sanitizeTemplateContent(html)).toEqual({
      sanitizedHtml: html,
      isSanitized: false,
    });
    expect(sanitizeHtmlContent('<p>{{{name}}}</p>')).toEqual({
      sanitizedHtml: '<p>{{{name}}}</p>',
      isSanitized: false,
    });
  });

  it('reports HTML sanitization even when placeholders do not change', () => {
    expect(sanitizeTemplateContent('<p onclick="evil()">{{name}}</p>')).toEqual(
      {
        sanitizedHtml: '<p>{{name}}</p>',
        isSanitized: true,
      },
    );
  });
});

describe('sanitizeHtmlContent', () => {
  it('returns the html unchanged and isSanitized false for clean input', () => {
    const result = sanitizeHtmlContent('<p>Hello World</p>');

    expect(result).toEqual({
      sanitizedHtml: '<p>Hello World</p>',
      isSanitized: false,
    });
  });

  it('preserves html doctype when present and keeps isSanitized false', () => {
    const result = sanitizeHtmlContent(
      '<!DOCTYPE html><html><body><p>Hello World</p></body></html>',
    );

    expect(result).toEqual({
      sanitizedHtml:
        '<!DOCTYPE html>\n<html><body><p>Hello World</p></body></html>',
      isSanitized: false,
    });
  });

  it('keeps style content and returns isSanitized false', () => {
    const result = sanitizeHtmlContent(
      '<style>.hero{color:red}</style><p class="hero">Hi</p>',
    );

    expect(result).toEqual({
      sanitizedHtml: '<style>.hero{color:red}</style><p class="hero">Hi</p>',
      isSanitized: false,
    });
  });

  it('removes script tags and returns isSanitized true', () => {
    const result = sanitizeHtmlContent('<p>Hello</p><script>alert(1)</script>');

    expect(result).toEqual({
      sanitizedHtml: '<p>Hello</p>',
      isSanitized: true,
    });
  });

  it('removes disallowed attributes and returns isSanitized true', () => {
    const result = sanitizeHtmlContent('<p onclick="evil()">Click me</p>');

    expect(result).toEqual({
      sanitizedHtml: '<p>Click me</p>',
      isSanitized: true,
    });
  });
});
