import {
  sendHighPriorityEmail,
  sendLowPriorityEmail,
} from '#services/email.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { makeEmailStatusHistoryItem } from '../__helpers__/emailFixtures.js';

const sesSend = vi.hoisted(() => vi.fn());
const getAttachment = vi.hoisted(() => vi.fn());
const publishMetrics = vi.hoisted(() => vi.fn());
const mapDbHighPriorityItemToSesModel = vi.hoisted(() => vi.fn());
const mapDbLowPriorityItemToSesModel = vi.hoisted(() => vi.fn());
const envConfig = vi.hoisted(() => ({
  aws: { attachmentsBucket: 'bucket-a' },
  ses: {
    contactListEnabled: true,
    contactListName: 'onemail-contact-list',
    contactListTopicName: 'it-wallet',
    sesMultiRegionEndpointId: undefined as string | undefined,
  },
}));

vi.mock('#connectors/ses.connector', () => ({
  sesClient: { send: sesSend },
}));
vi.mock('#repositories/attachment.repository', () => ({
  getAttachment,
}));
vi.mock('#config/env', () => ({
  default: envConfig,
}));
vi.mock('#utils/dbMapper', () => ({
  mapDbHighPriorityItemToSesModel,
  mapDbLowPriorityItemToSesModel,
}));
vi.mock('om-common/repositories', () => ({
  publishMetrics,
  SenderMetricName: {
    AttachmentFetchFailed: 'AttachmentFetchFailed',
  },
}));

describe('campaign email subscription management', () => {
  beforeEach(() => {
    envConfig.ses.contactListEnabled = true;
    vi.clearAllMocks();
    mapDbHighPriorityItemToSesModel.mockReturnValue({});
    sesSend.mockResolvedValue({ MessageId: 'ses-message-id' });
  });

  it('uses the topic stored on the high-priority email history item', async () => {
    await sendHighPriorityEmail(
      makeEmailStatusHistoryItem({
        subscriptionTopicName: 'it-wallet',
        content: {
          from: { email: 'sender@example.com' },
          to: { email: 'user@example.com' },
          template: { id: 'campaign-template' },
        },
      }),
    );

    expect(mapDbHighPriorityItemToSesModel).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      { ContactListName: 'onemail-contact-list', TopicName: 'it-wallet' },
    );
  });

  it('rejects campaign messages that do not use a template', async () => {
    await expect(
      sendHighPriorityEmail(
        makeEmailStatusHistoryItem({
          subscriptionTopicName: 'it-wallet',
        }),
      ),
    ).rejects.toThrow(
      'Campaign emails must use a SES template and not raw HTML.',
    );

    expect(sesSend).not.toHaveBeenCalled();
  });

  it('rejects a topic that is not enabled in the environment', async () => {
    await expect(
      sendHighPriorityEmail(
        makeEmailStatusHistoryItem({
          subscriptionTopicName: 'unknown-topic',
          content: {
            from: { email: 'sender@example.com' },
            to: { email: 'user@example.com' },
            template: { id: 'campaign-template' },
          },
        }),
      ),
    ).rejects.toThrow(
      "Campaign subscription topic 'unknown-topic' is not enabled in this environment.",
    );

    expect(sesSend).not.toHaveBeenCalled();
  });

  it('rejects campaign messages when subscription management is disabled', async () => {
    envConfig.ses.contactListEnabled = false;

    await expect(
      sendHighPriorityEmail(
        makeEmailStatusHistoryItem({
          subscriptionTopicName: 'it-wallet',
          content: {
            from: { email: 'sender@example.com' },
            to: { email: 'user@example.com' },
            template: { id: 'campaign-template' },
          },
        }),
      ),
    ).rejects.toThrow(
      'Campaign email subscription management is not enabled in this environment.',
    );

    expect(sesSend).not.toHaveBeenCalled();
  });

  it('rejects campaign messages on the low-priority bulk path', async () => {
    await expect(
      sendLowPriorityEmail([
        makeEmailStatusHistoryItem({
          subscriptionTopicName: 'it-wallet',
        }),
      ]),
    ).rejects.toThrow(
      'Campaign emails with a subscription topic must use the high-priority SendEmail path.',
    );

    expect(sesSend).not.toHaveBeenCalled();
  });
});
