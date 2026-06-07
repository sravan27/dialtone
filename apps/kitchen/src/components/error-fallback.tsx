/**
 * Full-screen fallback for the root `Sentry.ErrorBoundary`. The kitchen runs
 * unattended on a tablet, so a blank white screen on a render crash is the
 * worst case — give staff a clear "Reload" affordance. The error is already
 * captured by the boundary before this renders.
 */
export function ErrorFallback() {
  return (
    <main className="font-condensed flex min-h-screen flex-col items-center justify-center gap-5 bg-stone-950 px-6 text-center text-stone-50">
      <h1 className="text-2xl font-bold uppercase tracking-wide">
        Display error
      </h1>
      <p className="max-w-md text-base text-stone-400">
        The kitchen display hit an unexpected error and has been reported.
        Reload to get back to the board.
      </p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="rounded-lg bg-amber-500 px-6 py-3 text-lg font-semibold text-stone-950 hover:bg-amber-400"
      >
        Reload
      </button>
    </main>
  );
}
