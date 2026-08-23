import express from 'express';
import { createServer } from 'http';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { Server as SocketIOServer } from 'socket.io';
import { env } from './config/env';
import { redisConnection, redisSubscriber } from './config/redis';
import { errorHandler } from './middleware/errorHandler';
import jobRoutes from './routes/jobRoutes';
import webhookRoutes from './routes/webhookRoutes';

const app = express();

// ── Global Middleware ───────────────────────────────────────────
app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// ── Health Check ────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'actionpilot-api-backend',
    timestamp: new Date().toISOString(),
  });
});

// ── API Routes ──────────────────────────────────────────────────
app.use('/api/jobs', jobRoutes);
app.use('/api/webhooks', webhookRoutes);

// ── Error Handler ───────────────────────────────────────────────
app.use(errorHandler);

// ── HTTP Server + Socket.io ─────────────────────────────────────
const httpServer = createServer(app);

const io = new SocketIOServer(httpServer, {
  cors: {
    origin: '*', // Allow Next.js dev server
    methods: ['GET', 'POST'],
  },
});

// ── Socket.io: Live Agent Telemetry ─────────────────────────────
// Each frontend client connects with a jobId.
// We subscribe to the Redis Pub/Sub channel for that job and
// forward screenshot frames to the client in real-time.

// Track which channels have active listeners (channel → Set<socketId>)
const channelSockets = new Map<string, Set<string>>();

// Single Redis message handler — routes frames to the right sockets
redisSubscriber.on('message', (channel: string, message: string) => {
  const sockets = channelSockets.get(channel);
  if (!sockets || sockets.size === 0) return;

  // Emit the base64 screenshot frame to all connected clients for this job
  for (const socketId of sockets) {
    io.to(socketId).emit('telemetry:frame', {
      channel,
      frame: message, // base64-encoded screenshot
      timestamp: Date.now(),
    });
  }
});

io.on('connection', (socket) => {
  console.log(`🔌 Socket connected: ${socket.id}`);

  let subscribedChannel: string | null = null;

  // Client sends { jobId } to start watching a job's live feed
  socket.on('telemetry:subscribe', (data: { jobId: string }) => {
    const { jobId } = data;
    if (!jobId) return;

    const channel = `${env.TELEMETRY_CHANNEL_PREFIX}${jobId}`;
    subscribedChannel = channel;

    // Track this socket for this channel
    if (!channelSockets.has(channel)) {
      channelSockets.set(channel, new Set());
      // First subscriber — actually subscribe to Redis
      redisSubscriber.subscribe(channel).catch((err: Error) => {
        console.error(`❌ Redis subscribe error for ${channel}:`, err.message);
      });
      console.log(`📡 Subscribed to Redis channel: ${channel}`);
    }
    channelSockets.get(channel)!.add(socket.id);

    socket.emit('telemetry:subscribed', { channel, jobId });
    console.log(`👁️  Socket ${socket.id} watching job ${jobId}`);
  });

  // Cleanup on disconnect
  socket.on('disconnect', () => {
    console.log(`🔌 Socket disconnected: ${socket.id}`);

    if (subscribedChannel) {
      const sockets = channelSockets.get(subscribedChannel);
      if (sockets) {
        sockets.delete(socket.id);
        // If no more clients are watching this channel, unsubscribe from Redis
        if (sockets.size === 0) {
          channelSockets.delete(subscribedChannel);
          redisSubscriber.unsubscribe(subscribedChannel).catch((err: Error) => {
            console.error(`❌ Redis unsubscribe error:`, err.message);
          });
          console.log(`📡 Unsubscribed from Redis channel: ${subscribedChannel}`);
        }
      }
    }
  });
});

// ── Server Bootstrap ────────────────────────────────────────────
async function bootstrap(): Promise<void> {
  try {
    // Verify Redis connectivity
    await redisConnection.ping();
    console.log('✅ Redis ping successful');

    httpServer.listen(env.PORT, () => {
      console.log(`
  ╔══════════════════════════════════════════════╗
  ║   🤖 ActionPilot AI — API Gateway           ║
  ║   🌐 http://localhost:${env.PORT}                ║
  ║   📋 Environment: ${env.NODE_ENV.padEnd(22)}║
  ║   📡 Socket.io: Telemetry enabled           ║
  ╚══════════════════════════════════════════════╝
      `);
    });
  } catch (err) {
    console.error('❌ Failed to start server:', err);
    process.exit(1);
  }
}

bootstrap();

// ── Graceful Shutdown ───────────────────────────────────────────
const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT'];
signals.forEach((signal) => {
  process.on(signal, async () => {
    console.log(`\n📴 Received ${signal}, shutting down gracefully...`);
    io.close();
    await redisSubscriber.quit();
    await redisConnection.quit();
    process.exit(0);
  });
});
