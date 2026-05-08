import { useEffect, useState } from 'react';
import type { Database } from '@dialtone/shared';
import { getTimerUrgency, type TimerUrgency } from '../lib/board';

type OrderStatus = Database['public']['Enums']['order_status'];

interface TimerResult {
  display: string;
  elapsed: number;
  minutes: number;
  urgency: TimerUrgency;
}

export function useElapsedTimer(startIso: string | null, status: OrderStatus): TimerResult {
  const computeElapsed = (): number => {
    if (!startIso) return 0;
    return Math.max(0, Math.floor((Date.now() - new Date(startIso).getTime()) / 1000));
  };

  const [elapsed, setElapsed] = useState(computeElapsed);

  useEffect(() => {
    setElapsed(computeElapsed);
    if (!startIso) return;
    const id = setInterval(() => setElapsed(computeElapsed), 1000);
    return () => clearInterval(id);
    // computeElapsed closes over startIso; depending on it is sufficient.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startIso]);

  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  const display = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  const urgency = getTimerUrgency(status, minutes);

  return { display, elapsed, minutes, urgency };
}
