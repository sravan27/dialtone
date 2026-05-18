import { useEffect, type ReactNode } from 'react';
import { cn } from '@dialtone/shared';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /** Maximum width Tailwind class. Defaults to 'max-w-lg'. */
  maxWidth?: string;
}

/**
 * Accessible modal dialog with a dark scrim overlay.
 * Closes on Escape key or backdrop click.
 *
 * @param open - Whether the modal is visible.
 * @param onClose - Called when the user dismisses the modal.
 * @param title - Heading text shown at the top of the panel.
 * @param maxWidth - Tailwind max-width class for the panel. Defaults to 'max-w-lg'.
 */
export function Modal({ open, onClose, title, children, maxWidth = 'max-w-lg' }: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Scrim */}
      <div
        className="absolute inset-0 bg-stone-900/50 backdrop-blur-sm dark:bg-black/70"
        onClick={onClose}
        aria-hidden="true"
      />
      {/* Panel. `max-h-[calc(100dvh-2rem)]` plus `overflow-y-auto` is a
          safety net — most modal bodies fit naturally and never trigger
          the panel scroll. The ItemPicker on /orders/new has its own
          inner `max-h-[55vh] overflow-y-auto` that wins for that case. */}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        className={cn(
          'relative w-full overflow-y-auto rounded-2xl border border-stone-200 bg-white p-4 shadow-xl md:p-6 dark:border-white/10 dark:bg-stone-900',
          'max-h-[calc(100dvh-2rem)]',
          maxWidth,
        )}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2
            id="modal-title"
            className="text-lg font-semibold text-stone-900 dark:text-stone-100"
          >
            {title}
          </h2>
          <button
            onClick={onClose}
            className="-mr-1 inline-flex h-9 w-9 items-center justify-center rounded-md text-stone-500 hover:text-stone-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] dark:text-stone-400 dark:hover:text-stone-200"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
