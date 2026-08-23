import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),
  BULLMQ_QUEUE_NAME: z.string().default('actionpilot:jobs'),
  REDIS_HITL_CHANNEL_PREFIX: z.string().default('actionpilot:hitl:'),
  TELEMETRY_CHANNEL_PREFIX: z.string().default('agent-telemetry:'),
  WEBHOOK_SECRET: z.string().default('your-webhook-secret-key'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
