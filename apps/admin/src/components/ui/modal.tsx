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
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
        aria-hidden="true"
      />
      {/* Panel */}
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        className={cn(
          'relative w-full rounded-2xl border border-white/10 bg-stone-900 p-6 shadow-xl',
          maxWidth,
        )}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2
            id="modal-title"
            className="text-lg font-semibold text-stone-100"
          >
            {title}
          </h2>
          <button
            onClick={onClose}
            className="rounded-md p-1 text-stone-400 hover:text-stone-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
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
