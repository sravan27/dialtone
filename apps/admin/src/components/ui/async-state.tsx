import type { ReactNode } from 'react';
import { Button } from './button';
import { Spinner } from './spinner';

function StateShell({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border border-stone-200 bg-white p-8 text-center dark:border-stone-800 dark:bg-stone-900/50">
      {children}
    </div>
  );
}

export function LoadingState({ message }: { message: string }) {
  return (
    <StateShell>
      <div className="flex flex-col items-center gap-3">
        <Spinner size="lg" />
        <p className="text-sm text-stone-500">{message}</p>
      </div>
    </StateShell>
  );
}

export function EmptyState({ message }: { message: string }) {
  return (
    <StateShell>
      <p className="text-sm text-stone-500">{message}</p>
    </StateShell>
  );
}

export function ErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <StateShell>
      <div className="space-y-3">
        <p className="text-sm font-medium text-red-700 dark:text-red-300">{message}</p>
        <div className="flex justify-center">
          <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      </div>
    </StateShell>
  );
}