import type { EmailEvent, EmailStatusHistoryItem } from 'om-common/types';

import { CapitalizedSesBounceSubType } from '#types/ses.type';
import { EmailStatus } from 'om-common/types';

export const SoftBounceReason = {
  Failure: 'TransientFailure',
  Ambiguous: 'TransientAmbiguous',
  Undetermined: 'SesUndetermined',
} as const;

export type SesStatusEvent = EmailEvent & {
  feedbackId?: string;
  providerMessageId?: string;
};

type Transition =
  | {
      kind: 'status' | 'history';
      history: SesStatusEvent[];
      ignoredBounces: SesStatusEvent[];
    }
  | { kind: 'ignored-bounce' | 'duplicate' | 'blocked' | 'unknown-timestamp' };

const isProvisionalBounce = ({ status, reason }: SesStatusEvent): boolean =>
  status === EmailStatus.SoftBounce &&
  (reason === SoftBounceReason.Ambiguous ||
    reason === SoftBounceReason.Undetermined);

const isExplicitFailure = ({ status, reason }: SesStatusEvent): boolean =>
  status === EmailStatus.SoftBounce && reason === SoftBounceReason.Failure;

const isAutoReply = ({ status, reason }: SesStatusEvent): boolean =>
  status === EmailStatus.Delivered &&
  reason === CapitalizedSesBounceSubType.AutoReply;

const timestamp = (event: EmailEvent): number => Date.parse(event.changedAt);

const isOlderThanCurrentComplaint = (
  item: EmailStatusHistoryItem,
  event: SesStatusEvent,
  previousTime: number,
): boolean =>
  item.status === EmailStatus.Complaint && timestamp(event) <= previousTime;

export const isRepeatedEvent = (
  item: EmailStatusHistoryItem,
  event: SesStatusEvent,
): boolean =>
  item.history?.some(
    (previous: SesStatusEvent) =>
      previous.status === event.status &&
      ((event.feedbackId !== undefined &&
        previous.feedbackId === event.feedbackId &&
        previous.providerMessageId === event.providerMessageId) ||
        (event.status === EmailStatus.Delivered &&
          !isAutoReply(event) &&
          !isAutoReply(previous) &&
          previous.changedAt === event.changedAt &&
          (previous.providerMessageId === undefined ||
            previous.providerMessageId === event.providerMessageId))),
  ) ?? false;

type Decision =
  | 'status'
  | 'reconcile'
  | 'history'
  | 'ignored-bounce'
  | 'blocked';

const isSameAttempt = (
  first: SesStatusEvent,
  second: SesStatusEvent,
): boolean => first.providerMessageId === second.providerMessageId;

const currentTimestamp = (item: EmailStatusHistoryItem): number => {
  if (item.updatedAt !== undefined) return Date.parse(item.updatedAt);
  const entries = item.history?.filter(({ status }) => status === item.status);
  return entries?.length === 1 ? timestamp(entries[0]) : NaN;
};

const canReplaceProvisional = (
  item: EmailStatusHistoryItem,
  event: SesStatusEvent,
  previousTime: number,
): boolean => {
  if (timestamp(event) >= previousTime) return true;

  // Compare the failure against the state before this attempt's provisional bounces.
  const predecessor = [...(item.history ?? [])]
    .reverse()
    .find(
      (entry) => !isSameAttempt(entry, event) || !isProvisionalBounce(entry),
    );
  return (
    !predecessor ||
    predecessor.status === EmailStatus.Dispatched ||
    timestamp(event) >= timestamp(predecessor)
  );
};

const shouldIgnoreProvisionalBounce = (
  item: EmailStatusHistoryItem,
  event: SesStatusEvent,
  eventTime: number,
  previousTime: number,
  currentBounce: SesStatusEvent | undefined,
): boolean =>
  isOlderThanCurrentComplaint(item, event, previousTime) ||
  (item.status === EmailStatus.Delivered && eventTime > previousTime) ||
  (currentBounce !== undefined && isExplicitFailure(currentBounce));

const findCurrentOutcome = (
  item: EmailStatusHistoryItem,
  event: SesStatusEvent,
  previousTime: number,
): SesStatusEvent | undefined => {
  if (
    item.status !== EmailStatus.SoftBounce &&
    item.status !== EmailStatus.Delivered
  )
    return undefined;
  return item.history?.find(
    (entry: SesStatusEvent) =>
      isSameAttempt(entry, event) &&
      timestamp(entry) === previousTime &&
      entry.status === item.status,
  );
};

const decideDelivery = (
  event: SesStatusEvent,
  previousTime: number,
  currentBounce: SesStatusEvent | undefined,
  currentIsAutoReply: boolean,
): Decision => {
  if (isAutoReply(event)) {
    return currentBounce && isProvisionalBounce(currentBounce)
      ? 'reconcile'
      : 'blocked';
  }
  if (currentIsAutoReply) return 'reconcile';
  if (!currentBounce || timestamp(event) >= previousTime) return 'blocked';
  if (isProvisionalBounce(currentBounce)) return 'reconcile';
  return isExplicitFailure(currentBounce) ? 'history' : 'blocked';
};

const decideStatusChange = (
  item: EmailStatusHistoryItem,
  event: SesStatusEvent,
  previousTime: number,
): Decision => {
  // Dispatched uses the sender's clock, not the SES event clock.
  if (item.status === EmailStatus.Dispatched) return 'status';

  const eventTime = timestamp(event);
  const currentOutcome = findCurrentOutcome(item, event, previousTime);
  const currentBounce =
    item.status === EmailStatus.SoftBounce ? currentOutcome : undefined;
  const currentIsAutoReply =
    currentOutcome !== undefined && isAutoReply(currentOutcome);

  if (event.status === EmailStatus.Delivered) {
    return decideDelivery(
      event,
      previousTime,
      currentBounce,
      currentIsAutoReply,
    );
  }

  if (
    isProvisionalBounce(event) &&
    (currentIsAutoReply ||
      shouldIgnoreProvisionalBounce(
        item,
        event,
        eventTime,
        previousTime,
        currentBounce,
      ))
  )
    return 'ignored-bounce';

  if (
    isExplicitFailure(event) &&
    currentBounce &&
    isProvisionalBounce(currentBounce) &&
    canReplaceProvisional(item, event, previousTime)
  ) {
    return 'reconcile';
  }

  return !currentIsAutoReply &&
    isComparedOutcome(item.status, event.status) &&
    eventTime < previousTime
    ? 'blocked'
    : 'status';
};

const isComparedOutcome = (
  current: EmailStatus,
  incoming: EmailStatus,
): boolean => {
  switch (current) {
    case EmailStatus.Delivered:
      return (
        incoming === EmailStatus.SoftBounce ||
        incoming === EmailStatus.HardBounce ||
        incoming === EmailStatus.Complaint
      );
    case EmailStatus.SoftBounce:
      return incoming === EmailStatus.SoftBounce;
    default:
      return false;
  }
};

export const planEmailStatusTransition = (
  item: EmailStatusHistoryItem,
  event: SesStatusEvent,
): Transition => {
  if (isRepeatedEvent(item, event)) return { kind: 'duplicate' };

  const previousTime = currentTimestamp(item);
  if (!Number.isFinite(previousTime)) return { kind: 'unknown-timestamp' };

  const eventTime = timestamp(event);
  if (!Number.isFinite(eventTime)) return { kind: 'blocked' };

  const decision = decideStatusChange(item, event, previousTime);
  if (decision === 'ignored-bounce' || decision === 'blocked')
    return { kind: decision };

  const sameAttempt = (entry: SesStatusEvent): boolean =>
    isSameAttempt(entry, event);
  const supersededBounce = (entry: SesStatusEvent): boolean =>
    decision !== 'status' &&
    sameAttempt(entry) &&
    isProvisionalBounce(entry) &&
    (isAutoReply(event) || timestamp(entry) > eventTime);
  const supersededAutoReply = (entry: SesStatusEvent): boolean =>
    event.status === EmailStatus.Delivered &&
    !isAutoReply(event) &&
    sameAttempt(entry) &&
    isAutoReply(entry);
  const history = item.history ?? [];
  return {
    kind: decision === 'history' ? 'history' : 'status',
    history: [
      ...history.filter(
        (entry) => !supersededBounce(entry) && !supersededAutoReply(entry),
      ),
      event,
    ],
    ignoredBounces: history.filter(supersededBounce),
  };
};
