const statusItems = [
  'Monorepo scaffold is in place.',
  'Shared Supabase client and types package is ready for M2 wiring.',
  'Tailwind and Sentry are configured from the first commit.',
];

export function App() {
  return (
    <main className="min-h-screen bg-stone-950 text-stone-50">
      <section className="mx-auto flex min-h-screen max-w-5xl flex-col justify-center gap-10 px-6 py-16 md:px-10">
        <div className="space-y-4">
          <p className="text-sm uppercase tracking-[0.3em] text-emerald-300">DialTone Admin</p>
          <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-balance md:text-6xl">
            Admin dashboard scaffolded for menu, hours, and operator workflows.
          </h1>
          <p className="max-w-2xl text-lg leading-8 text-stone-300">
            M1 sets the structure, not the product surface. The next milestone plugs this app into Supabase auth,
            restaurant settings, and the first menu management screens.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          {statusItems.map((item) => (
            <article key={item} className="rounded-2xl border border-white/10 bg-white/5 p-5 backdrop-blur-sm">
              <p className="text-sm leading-6 text-stone-200">{item}</p>
            </article>
          ))}
        </div>
      </section>
    </main>
  );
}
