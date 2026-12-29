'use client';

import { useState, useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import {
  Eye,
  Wifi,
  WifiOff,
  Monitor,
  ChevronLeft,
  ChevronRight,
  Play,
  Pause,
} from 'lucide-react';

// ═══════════════════════════════════════════════════════════════
// LIVE FEED — Real-time Agent Telemetry + Frame Replay Filmstrip
// ═══════════════════════════════════════════════════════════════
// Streams screenshots from the remote browser via Socket.io,
// stores captured frames in memory (deduplicating identical frames
// for a clean timeline), and lets users scrub / replay / click
// thumbnails to inspect every captured moment.

interface LiveFeedProps {
  jobId: string;
  isActive: boolean; // true while job is RUNNING / PENDING
}

interface CapturedFrame {
  src: string;
  timestamp: number;
  index: number; // 1-based arrival number
}

type ConnectionStatus = 'connecting' | 'live' | 'disconnected' | 'ended';

const MAX_STORED_FRAMES = 40;

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

export default function LiveFeed({ jobId, isActive }: LiveFeedProps) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [frames, setFrames] = useState<CapturedFrame[]>([]);
  const [totalReceived, setTotalReceived] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [followLive, setFollowLive] = useState(true);
  const [isPlaying, setIsPlaying] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const lastSrcRef = useRef<string | null>(null);
  const followLiveRef = useRef(true);
  const arrivalRef = useRef(0);
  const activeThumbRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    followLiveRef.current = followLive;
  }, [followLive]);

  // Reset state and connect whenever jobId changes
  useEffect(() => {
    if (!jobId) return;

    setFrames([]);
    setTotalReceived(0);
    setSelectedIdx(0);
    setFollowLive(true);
    setIsPlaying(false);
    setStatus('connecting');
    lastSrcRef.current = null;
    arrivalRef.current = 0;

    const backendUrl =
      process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
    const socket = io(backendUrl, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 10,
      reconnectionDelay: 2000,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setStatus('live');
      socket.emit('telemetry:subscribe', { jobId });
    });

    socket.on(
      'telemetry:frame',
      (data: { frame: string; timestamp?: number }) => {
        const src = data.frame.startsWith('data:')
          ? data.frame
          : `data:image/png;base64,${data.frame}`;
        const ts = data.timestamp || Date.now();
        arrivalRef.current += 1;
        const arrivalNum = arrivalRef.current;

        setTotalReceived(arrivalNum);
        setStatus('live');

        // Keep unique frames so every thumbnail represents a real visual state
        if (lastSrcRef.current === src) return;
        lastSrcRef.current = src;

        setFrames((prev) => {
          const next = [
            ...prev,
            { src, timestamp: ts, index: arrivalNum },
          ].slice(-MAX_STORED_FRAMES);
          if (followLiveRef.current) {
            setSelectedIdx(next.length - 1);
          }
          return next;
        });
      }
    );

    socket.on('disconnect', () => {
      setStatus('disconnected');
    });

    socket.on('connect_error', () => {
      setStatus('disconnected');
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [jobId]);

  // When job finishes, mark stream as ended
  useEffect(() => {
    if (!isActive && totalReceived > 0) {
      setStatus('ended');
    }
  }, [isActive, totalReceived]);

  // Auto-play timer for frame replay
  useEffect(() => {
    if (!isPlaying || frames.length <= 1) return;
    const timer = window.setInterval(() => {
      setSelectedIdx((prev) => {
        if (prev + 1 >= frames.length) {
          setIsPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 900);
    return () => window.clearInterval(timer);
  }, [isPlaying, frames.length]);

  // Keep active thumbnail visible inside filmstrip scroll container
  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({
      behavior: 'smooth',
      inline: 'nearest',
      block: 'nearest',
    });
  }, [selectedIdx]);

  const safeIdx = Math.min(selectedIdx, Math.max(frames.length - 1, 0));
  const currentFrame = frames[safeIdx] ?? null;
  const hasMultipleFrames = frames.length > 1;

  const handleSelectFrame = (idx: number) => {
    setIsPlaying(false);
    setSelectedIdx(idx);
    setFollowLive(idx === frames.length - 1);
  };

  const handleTogglePlay = () => {
    if (!hasMultipleFrames) return;
    setFollowLive(false);
    if (!isPlaying && safeIdx >= frames.length - 1) {
      setSelectedIdx(0);
    }
    setIsPlaying((p) => !p);
  };

  const handleJumpLive = () => {
    setIsPlaying(false);
    setFollowLive(true);
    setSelectedIdx(Math.max(frames.length - 1, 0));
  };

  const statusConfig: Record<
    ConnectionStatus,
    { label: string; color: string; icon: React.ReactNode }
  > = {
    connecting: {
      label: 'Connecting...',
      color: 'text-yellow-400 bg-yellow-400/10 border-yellow-400/30',
      icon: <Wifi className="w-3 h-3 animate-pulse" />,
    },
    live: {
      label: 'Live',
      color: 'text-emerald-400 bg-emerald-400/10 border-emerald-400/30',
      icon: (
        <span className="relative flex h-2 w-2">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
          <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-400" />
        </span>
      ),
    },
    disconnected: {
      label: 'Disconnected',
      color: 'text-red-400 bg-red-400/10 border-red-400/30',
      icon: <WifiOff className="w-3 h-3" />,
    },
    ended: {
      label: 'Stream Ended',
      color: 'text-zinc-400 bg-zinc-400/10 border-zinc-400/30',
      icon: <Monitor className="w-3 h-3" />,
    },
  };

  const s = statusConfig[status];

  return (
    <div className="mt-4 glass rounded-2xl overflow-hidden animate-in fade-in slide-in-from-bottom-2 duration-500">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800/80 bg-zinc-900/50">
        <div className="flex items-center gap-2">
          <Eye className="w-4 h-4 text-cyan-400" />
          <span className="text-sm font-semibold text-zinc-300">
            Agent Live Feed
          </span>
          {totalReceived > 0 && (
            <span className="text-[10px] font-mono text-zinc-500">
              {totalReceived} received
              {frames.length > 0 ? ` · ${frames.length} captured` : ''}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {status === 'live' && !followLive && hasMultipleFrames && (
            <button
              type="button"
              onClick={handleJumpLive}
              className="px-2 py-0.5 rounded-full text-[10px] font-semibold text-emerald-300 bg-emerald-500/15 border border-emerald-500/40 hover:bg-emerald-500/25 transition-colors"
            >
              Jump to Live
            </button>
          )}
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${s.color}`}
          >
            {s.icon}
            {s.label}
          </span>
        </div>
      </div>

      {/* Main Feed area */}
      <div
        className="relative bg-black/40 flex items-center justify-center"
        style={{ minHeight: '300px' }}
      >
        {currentFrame ? (
          <img
            src={currentFrame.src}
            alt={`Browser frame ${safeIdx + 1}`}
            className="w-full h-auto max-h-[500px] object-contain"
            style={{ imageRendering: 'auto' }}
          />
        ) : (
          <div className="flex flex-col items-center justify-center py-16 text-zinc-600">
            <Monitor className="w-10 h-10 mb-3 text-zinc-700" />
            <span className="text-sm">
              {status === 'connecting'
                ? 'Connecting to agent feed...'
                : status === 'live'
                  ? 'Waiting for first frame...'
                  : 'No feed available'}
            </span>
          </div>
        )}

        {/* Frame timestamp badge */}
        {currentFrame && (
          <div className="absolute bottom-3 left-3 px-2 py-1 rounded-md bg-black/65 backdrop-blur-sm text-[10px] font-mono text-zinc-200">
            Frame {safeIdx + 1}/{frames.length}
            {currentFrame.timestamp ? ` · ${formatTime(currentFrame.timestamp)}` : ''}
          </div>
        )}

        {/* Live overlay indicator */}
        {status === 'live' && currentFrame && followLive && (
          <div className="absolute top-3 right-3 flex items-center gap-1.5 px-2 py-1 rounded-md bg-black/60 backdrop-blur-sm">
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-500 opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-red-500" />
            </span>
            <span className="text-[10px] font-bold text-white uppercase tracking-wider">
              Live
            </span>
          </div>
        )}
      </div>

      {/* Replay controls & thumbnail filmstrip */}
      {frames.length > 0 && (
        <div className="px-4 py-3 border-t border-zinc-800/80 bg-zinc-950/60 space-y-2.5">
          {hasMultipleFrames ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleSelectFrame(Math.max(safeIdx - 1, 0))}
                disabled={safeIdx === 0}
                className="p-1.5 rounded-lg bg-zinc-800/80 hover:bg-zinc-700 disabled:opacity-35 text-zinc-200 transition-colors"
                aria-label="Previous frame"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={handleTogglePlay}
                className="p-1.5 rounded-lg bg-indigo-600/80 hover:bg-indigo-500 text-white transition-colors"
                aria-label={isPlaying ? 'Pause replay' : 'Play replay'}
              >
                {isPlaying ? (
                  <Pause className="w-3.5 h-3.5" />
                ) : (
                  <Play className="w-3.5 h-3.5" />
                )}
              </button>

              <button
                type="button"
                onClick={() =>
                  handleSelectFrame(Math.min(safeIdx + 1, frames.length - 1))
                }
                disabled={safeIdx >= frames.length - 1}
                className="p-1.5 rounded-lg bg-zinc-800/80 hover:bg-zinc-700 disabled:opacity-35 text-zinc-200 transition-colors"
                aria-label="Next frame"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>

              <input
                type="range"
                min={0}
                max={frames.length - 1}
                value={safeIdx}
                onChange={(e) => handleSelectFrame(Number(e.target.value))}
                className="flex-1 accent-indigo-500 cursor-pointer"
                aria-label="Frame timeline"
              />

              <span className="text-[10px] font-mono text-zinc-400 tabular-nums w-12 text-right">
                {safeIdx + 1}/{frames.length}
              </span>
            </div>
          ) : (
            <p className="text-[11px] text-zinc-500">
              Only 1 unique visual state captured ({totalReceived} frames received — page didn&apos;t change between captures).
            </p>
          )}

          {/* Clickable filmstrip */}
          <div className="flex items-center gap-2 overflow-x-auto pb-1">
            {frames.map((f, idx) => {
              const active = idx === safeIdx;
              return (
                <button
                  key={`${f.index}-${f.timestamp}`}
                  ref={active ? activeThumbRef : null}
                  type="button"
                  onClick={() => handleSelectFrame(idx)}
                  className={`relative shrink-0 w-24 h-14 rounded-lg overflow-hidden border transition-all ${
                    active
                      ? 'border-indigo-400 ring-2 ring-indigo-500/40'
                      : 'border-zinc-800 opacity-65 hover:opacity-100 hover:border-zinc-600'
                  }`}
                  aria-label={`View frame ${idx + 1}`}
                >
                  <img
                    src={f.src}
                    alt={`Thumbnail ${idx + 1}`}
                    className="w-full h-full object-cover"
                  />
                  <span className="absolute bottom-0.5 right-1 px-1 rounded bg-black/75 text-[9px] font-mono text-zinc-200">
                    #{idx + 1}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
