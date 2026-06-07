/**
 * Public /accept-invite page (#263). Where the Supabase staff-invite email
 * link lands. The Supabase client has `detectSessionInUrl: true`, so by the
 * time this mounts the invite token in the URL hash has been exchanged for a
 * session — the recipient is signed in but has no password yet.
 *
 * This page collects a password (`supabase.auth.updateUser`) and then drops
 * them into the app via the role-aware root redirect. If there's no session
 * (link reused, expired, or opened directly), it explains and points to
 * sign-in.
 */

import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { Button } from '../components/ui/button';
import { FieldError, Input, Label } from '../components/ui/input';

type Phase = 'checking' | 'ready' | 'no-session';

export function AcceptInvitePage() {
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>('checking');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    // The hash exchange may not be complete on first paint; check now and
    // also subscribe so we flip to ready the moment the session lands.
    void supabase.auth.getSession().then(({ data }) => {
      if (active && data.session) setPhase('ready');
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (active && session) setPhase('ready');
    });
    // If nothing arrives shortly, assume there's no valid invite session.
    const timer = setTimeout(() => {
      if (active) setPhase((p) => (p === 'checking' ? 'no-session' : p));
    }, 2500);
    return () => {
      active = false;
      sub.subscription.unsubscribe();
      clearTimeout(timer);
    };
  }, []);

  async function onSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    const { error: updateErr } = await supabase.auth.updateUser({ password });
    setBusy(false);
    if (updateErr) {
      setError(updateErr.message);
      return;
    }
    navigate('/', { replace: true });
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-stone-50 px-4 dark:bg-stone-950">
      <div className="w-full max-w-sm space-y-8">
        <div className="space-y-1">
          <p className="text-xs uppercase tracking-widest text-emerald-600 dark:text-emerald-400">DialTone</p>
          <h1 className="text-2xl font-semibold text-stone-900 dark:text-stone-100">Set your password</h1>
          <p className="text-sm text-stone-600 dark:text-stone-400">
            Choose a password to finish setting up your account.
          </p>
        </div>

        {phase === 'checking' && <p className="text-sm text-stone-500">Verifying your invite…</p>}

        {phase === 'no-session' && (
          <div className="space-y-4">
            <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
              This invite link is invalid or has already been used. If you've already
              set a password, sign in instead.
            </p>
            <Button type="button" onClick={() => navigate('/sign-in', { replace: true })}>
              Go to sign in
            </Button>
          </div>
        )}

        {phase === 'ready' && (
          <form onSubmit={(e) => void onSubmit(e)} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="password">New password</Label>
              <Input
                id="password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 8 characters"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="confirm">Confirm password</Label>
              <Input
                id="confirm"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                placeholder="Re-enter your password"
              />
            </div>
            <FieldError message={error ?? undefined} />
            <Button type="submit" loading={busy} className="w-full">
              Set password & continue
            </Button>
          </form>
        )}
      </div>
    </div>
  );
}
