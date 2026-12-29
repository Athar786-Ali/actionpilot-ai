'use client';

import { useState, useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { Eye, Wifi, WifiOff, Monitor } from 'lucide-react';

// ═══════════════════════════════════════════════════════════════
// LIVE FEED — Real-time Agent Telemetry
// ═══════════════════════════════════════════════════════════════
// Connects to the backend Socket.io server, subscribes to a job's
// telemetry channel, and renders live screenshots from the headless
// browser as a video-like feed.

interface LiveFeedProps {
  jobId: string;
  isActive: boolean; // true while job is RUNNING / PENDING
}

type ConnectionStatus = 'connecting' | 'live' | 'disconnected' | 'ended';

export default function LiveFeed({ jobId, isActive }: LiveFeedProps) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [frameCount, setFrameCount] = useState(0);
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    if (!jobId) return;

    // Connect to the Socket.io server on the backend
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
      console.log('[LiveFeed] Connected, subscribing to job:', jobId);
      setStatus('live');
      // Subscribe to this job's telemetry channel
      socket.emit('telemetry:subscribe', { jobId });
    });

    socket.on('telemetry:subscribed', (data: { channel: string }) => {
      console.log('[LiveFeed] Subscribed to channel:', data.channel);
    });

    // Receive live screenshot frames
    socket.on('telemetry:frame', (data: { frame: string; timestamp: number }) => {
      // frame is base64-encoded image data (already has no data: prefix from Python)
      // browser-use captures as PNG base64 by default
      const src = data.frame.startsWith('data:')
        ? data.frame
        : `data:image/png;base64,${data.frame}`;
      setFrameUrl(src);
      setFrameCount((c) => c + 1);
      setStatus('live');
    });

    socket.on('disconnect', () => {
      console.log('[LiveFeed] Disconnected');
      setStatus('disconnected');
    });

    socket.on('connect_error', () => {
      setStatus('disconnected');
    });

    // Cleanup on unmount
    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [jobId]);

  // When job finishes, mark stream as ended
  useEffect(() => {
    if (!isActive && frameCount > 0) {
      setStatus('ended');
    }
  }, [isActive, frameCount]);

  // Status badge config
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
          {frameCount > 0 && (
            <span className="text-[10px] font-mono text-zinc-600">
              {frameCount} frames
            </span>
          )}
        </div>

        {/* Connection status badge */}
        <span
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${s.color}`}
        >
          {s.icon}
          {s.label}
        </span>
      </div>

      {/* Feed area */}
      <div className="relative bg-black/40 flex items-center justify-center"
           style={{ minHeight: '300px' }}>
        {frameUrl ? (
          <img
            src={frameUrl}
            alt="Live browser feed"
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

        {/* Live overlay indicator */}
        {status === 'live' && frameUrl && (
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
    </div>
  );
}
