import Redis, { type RedisOptions } from 'ioredis';
import { env } from './env';

const isTls = env.REDIS_URL.startsWith('rediss://');

const redisOptions: RedisOptions = {
  maxRetriesPerRequest: null, // Required by BullMQ
  enableReadyCheck: false,
  retryStrategy: (times: number): number => {
    const delay = Math.min(times * 200, 5000);
    return delay;
  },
  ...(isTls ? { tls: {} } : {}),
};

/** Shared connection for BullMQ and general Redis operations */
export const redisConnection = new Redis(env.REDIS_URL, redisOptions);

/** Dedicated publisher for HITL Pub/Sub — must be a separate connection */
export const redisPublisher = new Redis(env.REDIS_URL, redisOptions);

/** Dedicated subscriber for HITL Pub/Sub — must be a separate connection */
export const redisSubscriber = new Redis(env.REDIS_URL, redisOptions);

redisConnection.on('connect', () => console.log('🔗 Redis connected (main)'));
redisConnection.on('error', (err) => console.error('❌ Redis error (main):', err.message));
redisPublisher.on('connect', () => console.log('🔗 Redis connected (publisher)'));
redisPublisher.on('error', (err) => console.error('❌ Redis error (publisher):', err.message));
redisSubscriber.on('connect', () => console.log('🔗 Redis connected (subscriber)'));
redisSubscriber.on('error', (err) => console.error('❌ Redis error (subscriber):', err.message));
