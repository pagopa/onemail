import {
  dynamoStreamRecordHandler,
  handleFinalizedEmail,
  toFinalizedEmail,
} from '#services/emailRetention.service';
import { FINAL_EMAIL_STATUSES } from '#utils/constants';
import { PermanentEventError } from 'om-common/errors';
import { EmailPriority, EmailStatus } from 'om-common/types';
import { describe, expect, it, vi } from 'vitest';

import { makeStreamImage, makeStreamRecord } from '../__helpers__/fixtures.js';

const hasNonFinalEmailsInRequest = vi.hoisted(() => vi.fn());
const deleteAttachments = vi.hoisted(() => vi.fn());

vi.mock('#repositories/email.repository', () => ({
  hasNonFinalEmailsInRequest,
}));
vi.mock('#repositories/attachment.repository', () => ({
  deleteAttachments,
}));

describe('toFinalizedEmail', () => {
  it.each(FINAL_EMAIL_STATUSES)(
    'maps an email in final status %s',
    (status) => {
      expect(toFinalizedEmail(makeStreamImage({ status }))).toEqual({
        emailId: 'email-1',
        requestId: 'request-1',
        priority: EmailPriority.HIGH,
        status,
        attachmentKeys: ['tenant/attachment-1/file.pdf'],
      });
    },
  );

  it.each([EmailStatus.Queued, EmailStatus.Dispatched])(
    'throws a permanent error for non-final status %s',
    (status) => {
      expect(() => toFinalizedEmail(makeStreamImage({ status }))).toThrow(
        PermanentEventError,
      );
    },
  );

  it('returns no attachment keys when the content has no attachments', () => {
    const image = makeStreamImage();
    delete image.content;

    expect(toFinalizedEmail(image).attachmentKeys).toEqual([]);
  });
});

describe('handleFinalizedEmail', () => {
  const finalizedEmail = (overrides = {}) => ({
    emailId: 'email-1',
    requestId: 'request-1',
    priority: EmailPriority.HIGH,
    status: EmailStatus.Delivered,
    attachmentKeys: ['tenant/attachment-1/file.pdf'],
    ...overrides,
  });

  it('deletes attachments without updating the email record', async () => {
    await handleFinalizedEmail(finalizedEmail());

    expect(deleteAttachments).toHaveBeenCalledWith([
      'tenant/attachment-1/file.pdf',
    ]);
  });

  it('deletes high-priority attachments without checking the request', async () => {
    const keys = ['tenant/a1/one.pdf', 'tenant/a2/two.pdf'];

    await handleFinalizedEmail(finalizedEmail({ attachmentKeys: keys }));

    expect(hasNonFinalEmailsInRequest).not.toHaveBeenCalled();
    expect(deleteAttachments).toHaveBeenCalledWith(keys);
  });

  it('does not touch S3 when the email has no attachments', async () => {
    await handleFinalizedEmail(finalizedEmail({ attachmentKeys: [] }));

    expect(hasNonFinalEmailsInRequest).not.toHaveBeenCalled();
    expect(deleteAttachments).not.toHaveBeenCalled();
  });

  it('keeps low-priority attachments while other emails of the request are open', async () => {
    hasNonFinalEmailsInRequest.mockResolvedValue(true);

    await handleFinalizedEmail(finalizedEmail({ priority: EmailPriority.LOW }));

    expect(hasNonFinalEmailsInRequest).toHaveBeenCalledWith(
      'request-1',
      'email-1',
    );
    expect(deleteAttachments).not.toHaveBeenCalled();
  });

  it('deletes low-priority attachments when the whole request is finalized', async () => {
    hasNonFinalEmailsInRequest.mockResolvedValue(false);

    await handleFinalizedEmail(
      finalizedEmail({
        priority: EmailPriority.LOW,
        status: EmailStatus.MaxRetriesReached,
      }),
    );

    expect(deleteAttachments).toHaveBeenCalledWith([
      'tenant/attachment-1/file.pdf',
    ]);
  });

  it('propagates attachment deletion errors so the record is retried', async () => {
    deleteAttachments.mockRejectedValueOnce(new Error('S3 unavailable'));

    await expect(handleFinalizedEmail(finalizedEmail())).rejects.toThrow(
      'S3 unavailable',
    );
  });
});

describe('dynamoStreamRecordHandler', () => {
  it.each([
    EmailStatus.Delivered,
    EmailStatus.SoftBounce,
    EmailStatus.NonRetryableSoftBounce,
    EmailStatus.MaxRetriesReached,
  ])('deletes attachments on MODIFY with final status %s', async (status) => {
    await dynamoStreamRecordHandler(makeStreamRecord('100', { status }));

    expect(deleteAttachments).toHaveBeenCalledWith([
      'tenant/attachment-1/file.pdf',
    ]);
  });

  it('skips records that are not MODIFY events', async () => {
    await dynamoStreamRecordHandler(makeStreamRecord('100', {}, 'REMOVE'));

    expect(deleteAttachments).not.toHaveBeenCalled();
  });

  it('skips records of emails that are not finalized', async () => {
    await dynamoStreamRecordHandler(
      makeStreamRecord('100', { status: EmailStatus.Dispatched }),
    );

    expect(deleteAttachments).not.toHaveBeenCalled();
  });

  it('skips malformed stream images without retrying the record', async () => {
    const record = makeStreamRecord('101');
    delete record.dynamodb?.NewImage?.requestId;

    await expect(dynamoStreamRecordHandler(record)).resolves.toBeUndefined();

    expect(deleteAttachments).not.toHaveBeenCalled();
  });
});
