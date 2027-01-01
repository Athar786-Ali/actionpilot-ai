import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma';
import { redisPublisher } from '../config/redis';
import { env } from '../config/env';
import { jobQueue } from '../workers/jobQueue';
import type {
  CreateJobPayload,
  SubmitOtpPayload,
  ApiResponse,
  JobResponse,
  HITLPubSubMessage,
} from '../types';

// ── Worker Auto-Wake Helper (for free-tier sleeping workers) ─────
const WORKER_WAKE_THROTTLE_MS = 30_000;
let lastWorkerWakeAt = 0;

function wakeWorker(force = false): void {
  const url = env.WORKER_HEALTH_URL.trim();
  if (!url) return;

  const now = Date.now();
  if (!force && now - lastWorkerWakeAt < WORKER_WAKE_THROTTLE_MS) return;
  lastWorkerWakeAt = now;

  // Fire-and-forget wake-up GET (Render Free Web Service wakes on HTTP, not Redis)
  fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(60_000),
  })
    .then((resp) => {
      console.log(`🔔 Worker wake-up ping → HTTP ${resp.status}`);
    })
    .catch((err: Error) => {
      console.warn(`⚠️ Worker wake-up ping failed: ${err.message}`);
    });
}

// ── Validation Schemas ──────────────────────────────────────────
const createJobSchema = z.object({
  prompt: z.string().min(1, 'Prompt is required').max(4096, 'Prompt too long'),
});

const submitOtpSchema = z.object({
  otp: z.string().min(1, 'OTP is required').max(20, 'OTP too long'),
});

// ── POST /api/jobs ──────────────────────────────────────────────
export async function createJob(
  req: Request,
  res: Response<ApiResponse<JobResponse>>,
  next: NextFunction
): Promise<void> {
  try {
    const validation = createJobSchema.safeParse(req.body as CreateJobPayload);
    if (!validation.success) {
      res.status(400).json({
        success: false,
        error: validation.error.errors.map((e) => e.message).join(', '),
      });
      return;
    }

    const { prompt } = validation.data;

    // 1. Persist the job in Postgres
    const job = await prisma.job.create({
      data: { prompt },
    });

    // 2. Enqueue to BullMQ for the Python worker
    await jobQueue.add(
      `job-${job.id}`,
      { jobId: job.id, prompt: job.prompt },
      { jobId: job.id }
    );

    // 3. Wake the worker Web Service immediately if it spun down on a free tier
    wakeWorker(true);

    console.log(`🚀 Job ${job.id} created and enqueued`);

    res.status(201).json({
      success: true,
      data: {
        id: job.id,
        prompt: job.prompt,
        status: job.status,
        resultData: job.resultData,
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ── GET /api/jobs/:id ───────────────────────────────────────────
export async function getJobById(
  req: Request<{ id: string }>,
  res: Response<ApiResponse<JobResponse & { auditLogs: unknown[] }>>,
  next: NextFunction
): Promise<void> {
  try {
    const { id } = req.params;

    const job = await prisma.job.findUnique({
      where: { id },
      include: {
        auditLogs: {
          orderBy: { timestamp: 'asc' },
        },
      },
    });

    if (!job) {
      res.status(404).json({ success: false, error: 'Job not found' });
      return;
    }

    // If a job is still waiting to be picked up, keep nudging the worker awake (throttled)
    if (job.status === 'PENDING') {
      wakeWorker(false);
    }

    res.status(200).json({
      success: true,
      data: {
        id: job.id,
        prompt: job.prompt,
        status: job.status,
        resultData: job.resultData,
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
        auditLogs: job.auditLogs,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ── POST /api/jobs/:id/submit-otp ───────────────────────────────
export async function submitOtp(
  req: Request<{ id: string }>,
  res: Response<ApiResponse<{ message: string }>>,
  next: NextFunction
): Promise<void> {
  try {
    const { id } = req.params;
    const validation = submitOtpSchema.safeParse(req.body as SubmitOtpPayload);

    if (!validation.success) {
      res.status(400).json({
        success: false,
        error: validation.error.errors.map((e) => e.message).join(', '),
      });
      return;
    }

    // Verify the job exists and is actually paused for HITL
    const job = await prisma.job.findUnique({ where: { id } });

    if (!job) {
      res.status(404).json({ success: false, error: 'Job not found' });
      return;
    }

    if (job.status !== 'PAUSED_FOR_HITL') {
      res.status(409).json({
        success: false,
        error: `Job is not paused for human input. Current status: ${job.status}`,
      });
      return;
    }

    // Update job status back to RUNNING
    await prisma.job.update({
      where: { id },
      data: { status: 'RUNNING' },
    });

    // Publish OTP to Redis Pub/Sub so the Python worker can resume
    const channel = `${env.REDIS_HITL_CHANNEL_PREFIX}${id}`;
    const message: HITLPubSubMessage = {
      jobId: id,
      otp: validation.data.otp,
      timestamp: new Date().toISOString(),
    };

    await redisPublisher.publish(channel, JSON.stringify(message));

    console.log(`🔑 OTP published for job ${id} on channel ${channel}`);

    // Also log to audit trail
    await prisma.auditLog.create({
      data: {
        jobId: id,
        actionType: 'HITL_OTP_SUBMITTED',
        description: 'Human operator submitted OTP/verification code',
      },
    });

    res.status(200).json({
      success: true,
      data: { message: 'OTP submitted and published to worker' },
    });
  } catch (err) {
    next(err);
  }
}

// ── POST /api/jobs/:id/cancel ───────────────────────────────────
export async function cancelJob(
  req: Request<{ id: string }>,
  res: Response<ApiResponse<{ message: string; status: string }>>,
  next: NextFunction
): Promise<void> {
  try {
    const { id } = req.params;

    const job = await prisma.job.findUnique({ where: { id } });
    if (!job) {
      res.status(404).json({ success: false, error: 'Job not found' });
      return;
    }

    if (job.status === 'COMPLETED' || job.status === 'FAILED') {
      res.status(409).json({
        success: false,
        error: `Job already finished with status: ${job.status}`,
      });
      return;
    }

    const wasPausedForHitl = job.status === 'PAUSED_FOR_HITL';

    // 1. Mark job as FAILED (cancelled) in Postgres immediately
    await prisma.job.update({
      where: { id },
      data: {
        status: 'FAILED',
        resultData: { error: 'Cancelled by user', cancelled: true },
      },
    });

    await prisma.auditLog.create({
      data: {
        jobId: id,
        actionType: 'JOB_CANCELLED',
        description: 'Task stopped by user request',
      },
    });

    // 2. If still queued in BullMQ, remove it before the worker ever picks it up
    try {
      const queuedJob = await jobQueue.getJob(id);
      if (queuedJob) {
        const state = await queuedJob.getState();
        if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
          await queuedJob.remove();
          console.log(`🗑️ Removed queued BullMQ job ${id} (${state})`);
        }
      }
    } catch (queueErr) {
      console.warn(`⚠️ Could not remove BullMQ job ${id}:`, queueErr);
    }

    // 3. Signal the running Python worker to stop immediately via Redis Pub/Sub
    const cancelChannel = `actionpilot:cancel:${id}`;
    await redisPublisher.publish(
      cancelChannel,
      JSON.stringify({ jobId: id, action: 'CANCEL', timestamp: new Date().toISOString() })
    );

    // 4. Also unblock HITL subscriber if the agent is waiting for OTP/CAPTCHA
    if (wasPausedForHitl) {
      const hitlChannel = `${env.REDIS_HITL_CHANNEL_PREFIX}${id}`;
      await redisPublisher.publish(
        hitlChannel,
        JSON.stringify({
          jobId: id,
          otp: '__ACTIONPILOT_CANCEL__',
          timestamp: new Date().toISOString(),
        })
      );
    }

    console.log(`🛑 Cancel signal published for job ${id}`);

    res.status(200).json({
      success: true,
      data: { message: 'Stop signal sent to worker', status: 'FAILED' },
    });
  } catch (err) {
    next(err);
  }
}
