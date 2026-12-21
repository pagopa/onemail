import {
  CapitalizedSesBounceSubType,
  CapitalizedSesBounceType,
  CapitalizedSesConfigurationSetEventType,
} from '#types/ses.type';
import z from 'zod';

// TODO: consider moving this schema and this type to a shared package on common package
const MailSchema = z.object({
  timestamp: z.string(),
  messageId: z.string(),
});

const SesTimestampSchema = z
  .string()
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    'Invalid SES timestamp',
  );

const BounceSchema = z.object({
  bounceType: z.enum(CapitalizedSesBounceType),
  bounceSubType: z.enum(CapitalizedSesBounceSubType).nullish(),
  feedbackId: z.string(),
  bouncedRecipients: z.array(
    z.object({
      emailAddress: z.string(), // string because could be name <email>
      action: z.string().optional(),
      diagnosticCode: z.string().optional(),
    }),
  ),
  timestamp: SesTimestampSchema,
});

const ComplaintSchema = z.object({
  complainedRecipients: z.array(
    z.object({
      emailAddress: z.string(), // string because could be name <email>
    }),
  ),
  timestamp: SesTimestampSchema,
  feedbackId: z.string(),
  complaintSubType: z.string().nullish(),
});

const DeliverySchema = z.object({
  timestamp: SesTimestampSchema,
});

const RejectSchema = z.object({
  reason: z.string().nullable(),
});

const RenderingFailureSchema = z.object({
  templateName: z.string(),
  errorMessage: z.string().nullable(),
});

const EventBaseSchema = z.object({
  mail: MailSchema,
});

export const EventTypeSchema = z.object({
  eventType: z.string(),
});

export const ConfSetEventItemSchema = z.discriminatedUnion('eventType', [
  EventBaseSchema.extend({
    eventType: z.literal(CapitalizedSesConfigurationSetEventType.Bounce),
    bounce: BounceSchema,
  }),
  EventBaseSchema.extend({
    eventType: z.literal(CapitalizedSesConfigurationSetEventType.Complaint),
    complaint: ComplaintSchema,
  }),
  EventBaseSchema.extend({
    eventType: z.literal(CapitalizedSesConfigurationSetEventType.Delivery),
    delivery: DeliverySchema,
  }),
  EventBaseSchema.extend({
    eventType: z.literal(CapitalizedSesConfigurationSetEventType.Reject),
    reject: RejectSchema,
  }),
  EventBaseSchema.extend({
    eventType: z.literal(
      CapitalizedSesConfigurationSetEventType.RenderingFailure,
    ),
    failure: RenderingFailureSchema,
  }),
]);

export type ConfSetEventItem = z.infer<typeof ConfSetEventItemSchema>;

export type ConfSetBounceEventItem = Extract<
  ConfSetEventItem,
  { eventType: 'Bounce' }
>;
