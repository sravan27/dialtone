import { useState, useEffect } from 'react';
import { getTimerUrgency } from '../constants/orderStatus';
import type { OrderStatus } from '../constants/orderStatus';

interface TimerResult {
  elapsed:     number;   // seconds
  display:     string;   // "MM:SS"
  urgency:     'normal' | 'warning' | 'urgent';
  minutes:     number;
}

/**
 * useElapsedTimer
 * Counts up from a given ISO timestamp.
 * Returns elapsed seconds, formatted display string, and urgency level.
 */
export function useElapsedTimer(
  startIso: string | null,
  status: OrderStatus,
): TimerResult {
  const getElapsed = (): number => {
    if (!startIso) return 0;
    return Math.floor((Date.now() - new Date(startIso).getTime()) / 1000);
  };

  const [elapsed, setElapsed] = useState(getElapsed);

  useEffect(() => {
    if (!startIso) return;
    const id = setInterval(() => setElapsed(getElapsed()), 1000);
    return () => clearInterval(id);
  }, [startIso]);

  const minutes = Math.floor(elapsed / 60);
  const secs    = elapsed % 60;
  const display = `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  const urgency = getTimerUrgency(status, minutes);

  return { elapsed, display, urgency, minutes };
}
