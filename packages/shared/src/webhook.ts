import { z } from 'zod';

export const webhookDataSchema = z
  .object({
    orderId: z.string().min(1).optional(),
    customerId: z.string().min(1).optional(),
    simulate: z.string().optional(),
  })
  .passthrough();

export const webhookSchema = z.object({
  eventId: z.string().min(1).max(255),
  type: z.string().min(1).max(255),
  data: webhookDataSchema,
});

export type WebhookPayload = z.infer<typeof webhookSchema>;
