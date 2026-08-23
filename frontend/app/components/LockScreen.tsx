'use client';

import { useState } from 'react';
import Cookies from 'js-cookie';
import { Lock, Loader2, ShieldAlert } from 'lucide-react';

// ═══════════════════════════════════════════════════════════════
// LOCK SCREEN — Master Password Gate
// ═══════════════════════════════════════════════════════════════
// Simple cookie-based authentication. The master password is
// checked client-side. On success, a cookie is set for 7 days.

const MASTER_PASSWORD = 'NITW2026';
const AUTH_COOKIE = 'ap_auth';

interface LockScreenProps {
  onUnlock: () => void;
}

export default function LockScreen({ onUnlock }: LockScreenProps) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  const handleSubmit = () => {
    if (!password.trim()) {
      setError('Please enter the access password');
      return;
    }

    setChecking(true);
    setError('');

    // Simulate a brief check delay for UX
    setTimeout(() => {
      if (password === MASTER_PASSWORD) {
        // Set auth cookie (expires in 7 days)
        Cookies.set(AUTH_COOKIE, '1', { expires: 7, sameSite: 'lax' });
        onUnlock();
      } else {
        setError('Incorrect password. Access denied.');
        setPassword('');
      }
      setChecking(false);
    }, 400);
  };

  return (
    <div className="relative min-h-screen flex items-center justify-center overflow-hidden">
      {/* Ambient background */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-[40%] -left-[20%] w-[70%] h-[70%] rounded-full bg-indigo-600/[0.07] blur-[120px]" />
        <div className="absolute -bottom-[30%] -right-[20%] w-[60%] h-[60%] rounded-full bg-cyan-500/[0.05] blur-[120px]" />
      </div>

      {/* Grid overlay */}
      <div
        className="pointer-events-none fixed inset-0 opacity-[0.03]"
        style={{
          backgroundImage:
            'linear-gradient(rgba(255,255,255,0.1) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.1) 1px, transparent 1px)',
          backgroundSize: '60px 60px',
        }}
      />

      {/* Lock card */}
      <div className="relative z-10 w-full max-w-sm glass rounded-2xl p-8 shadow-2xl shadow-indigo-500/10 animate-in fade-in zoom-in duration-500">
        {/* Icon */}
        <div className="flex justify-center mb-6">
          <div className="relative">
            <div className="absolute inset-0 bg-indigo-500/20 rounded-full blur-xl animate-pulse" />
            <div className="relative bg-indigo-500/10 border border-indigo-500/30 rounded-full p-4">
              <ShieldAlert className="w-8 h-8 text-indigo-400" />
            </div>
          </div>
        </div>

        {/* Title */}
        <h1 className="text-xl font-bold text-center mb-1">
          <span className="bg-gradient-to-r from-indigo-400 to-cyan-400 bg-clip-text text-transparent">
            ActionPilot AI
          </span>
        </h1>
        <p className="text-sm text-zinc-500 text-center mb-6">
          Enter the master password to access the dashboard
        </p>

        {/* Input */}
        <div className="space-y-3">
          <div className="relative">
            <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSubmit()}
              placeholder="Master password"
              autoFocus
              className="w-full pl-10 pr-4 py-3 bg-zinc-900/80 border border-zinc-700 rounded-xl text-white placeholder:text-zinc-600 focus:outline-none focus:border-indigo-500/50 focus:ring-2 focus:ring-indigo-500/20 transition-all duration-200 text-sm"
            />
          </div>

          {error && (
            <p className="text-xs text-red-400 text-center">{error}</p>
          )}

          <button
            onClick={handleSubmit}
            disabled={checking || !password.trim()}
            className="w-full flex items-center justify-center gap-2 py-3 px-4 bg-gradient-to-r from-indigo-600 to-indigo-500 hover:from-indigo-500 hover:to-indigo-400 disabled:from-zinc-700 disabled:to-zinc-700 disabled:text-zinc-500 text-white font-semibold rounded-xl transition-all duration-200 shadow-lg shadow-indigo-500/25 hover:shadow-indigo-500/40 disabled:shadow-none text-sm"
          >
            {checking ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Lock className="w-4 h-4" />
            )}
            {checking ? 'Verifying...' : 'Unlock Dashboard'}
          </button>
        </div>
      </div>
    </div>
  );
}
