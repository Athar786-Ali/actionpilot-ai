import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().optional().default(''),
  // Legacy local-dev fallbacks (used only when REDIS_URL is not set)
  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),
  BULLMQ_QUEUE_NAME: z.string().default('actionpilot_jobs'),
  REDIS_HITL_CHANNEL_PREFIX: z.string().default('actionpilot:hitl:'),
  TELEMETRY_CHANNEL_PREFIX: z.string().default('agent-telemetry:'),
  WEBHOOK_SECRET: z.string().default('your-webhook-secret-key'),
  // Comma-separated list of allowed frontend origins for Express & Socket.IO CORS
  FRONTEND_URL: z.string().default('http://localhost:3000'),
  // Optional URL to wake a sleeping free-tier worker Web Service when jobs are queued
  WORKER_HEALTH_URL: z.string().optional().default(''),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('❌ Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const resolvedRedisUrl =
  parsed.data.REDIS_URL.trim() ||
  `redis://${parsed.data.REDIS_PASSWORD ? `:${encodeURIComponent(parsed.data.REDIS_PASSWORD)}@` : ''}${parsed.data.REDIS_HOST}:${parsed.data.REDIS_PORT}`;

if (
  !resolvedRedisUrl.startsWith('redis://') &&
  !resolvedRedisUrl.startsWith('rediss://')
) {
  console.error('❌ Invalid REDIS_URL: must start with redis:// or rediss://');
  process.exit(1);
}

export const env = {
  ...parsed.data,
  REDIS_URL: resolvedRedisUrl,
};
