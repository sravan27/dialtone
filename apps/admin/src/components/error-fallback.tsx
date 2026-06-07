/**
 * Full-screen fallback rendered by the root `Sentry.ErrorBoundary` when a
 * React render error escapes a page. The error itself is already reported to
 * Sentry by the boundary; this just gives the operator a way out (reload)
 * instead of a blank screen.
 */
export function ErrorFallback() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-stone-50 px-6 text-center dark:bg-stone-950">
      <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">
        Something went wrong
      </h1>
      <p className="max-w-md text-sm text-stone-600 dark:text-stone-400">
        The page hit an unexpected error and our team has been notified. Reload
        to try again.
      </p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="rounded-md bg-emerald-500 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-400"
      >
        Reload
      </button>
    </div>
  );
}
