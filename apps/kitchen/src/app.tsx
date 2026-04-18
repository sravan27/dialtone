const columns = [
  {
    title: 'New',
    accent: 'bg-amber-300',
    note: 'Paid orders land here in real time.',
  },
  {
    title: 'Preparing',
    accent: 'bg-sky-300',
    note: 'Tap-to-advance flow comes in M4.',
  },
  {
    title: 'Ready',
    accent: 'bg-emerald-300',
    note: 'Completion state will follow after handoff.',
  },
];

export function App() {
  return (
    <main className="min-h-screen bg-neutral-950 text-neutral-50">
      <section className="mx-auto flex min-h-screen max-w-7xl flex-col gap-8 px-4 py-8 md:px-8">
        <header className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <div>
            <p className="text-sm uppercase tracking-[0.3em] text-amber-300">DialTone Kitchen</p>
            <h1 className="text-4xl font-semibold tracking-tight md:text-5xl">Tablet-first order board scaffold</h1>
          </div>
          <p className="max-w-xl text-base leading-7 text-neutral-300">
            This is the shell for the real-time kitchen board. Realtime subscriptions, audio alerts, and state
            transitions land in M4 after Supabase is online.
          </p>
        </header>

        <div className="grid gap-4 lg:grid-cols-3">
          {columns.map((column) => (
            <section key={column.title} className="rounded-3xl border border-white/10 bg-white/5 p-4 shadow-2xl shadow-black/20">
              <div className="mb-4 flex items-center gap-3">
                <span className={`h-3 w-3 rounded-full ${column.accent}`} />
                <h2 className="text-2xl font-medium">{column.title}</h2>
              </div>
              <div className="rounded-2xl border border-dashed border-white/10 bg-black/20 p-5 text-neutral-300">
                {column.note}
              </div>
            </section>
          ))}
        </div>
      </section>
    </main>
  );
}
