# DialTone — Tech Stack

**Project:** DialTone — AI voice ordering platform for restaurants
**Last updated:** April 17, 2026
**Status:** v1 / MVP scope

---

## Stack at a glance

| Layer | Choice |
|---|---|
| Frontend framework | React 19 + Vite |
| Routing | React Router v7 |
| UI / styling | Tailwind CSS + shadcn/ui |
| Database + auth + realtime | Supabase (Postgres, RLS, Realtime, Auth) |
| Server / webhooks | Supabase Edge Functions (Deno) |
| Voice AI orchestration | Vapi |
| Telephony | Twilio (via Vapi) |
| TTS | ElevenLabs (via Vapi) |
| Knowledge base / RAG | pgvector (Supabase extension) + OpenAI `text-embedding-3-small` |
| Payments | Stripe (Payment Links + Checkout) |
| SMS | Twilio Messaging |
| Validation | Zod |
| Error tracking | Sentry |
| Deployment | Cloudflare Workers with Static Assets (frontend), Supabase Cloud (DB + functions) |
| Package manager / repo | pnpm, pnpm workspace with two apps + shared package |

---

## Frontend

### React 19 + Vite

Plain React with Vite as the build tool. Vite gives near-instant dev server startup, hot module replacement that actually works, and a production build with sensible defaults — no framework opinions to fight. React 19 for stable Suspense, the `use` hook, and improved form handling.

Two separate Vite apps in a pnpm workspace — one for the kitchen tablet (`apps/kitchen`), one for the admin dashboard (`apps/admin`) — with a shared `packages/shared` for types, Supabase client, and UI components. This structure is chosen over a single app with route-based separation because the two UIs have genuinely different concerns: the kitchen tablet needs to work offline-tolerant on cheap hardware with audio alerts and big touch targets, while the admin dashboard is a desktop-first data management UI. Keeping them separate means each can be optimized independently and deployed on its own subdomain (`kitchen.dialtone.menu`, `admin.dialtone.menu`).

### React Router v7

Client-side routing for both apps. v7 is the current stable release and consolidates what used to be split between React Router and Remix. Data routers and loaders are optional but available if/when needed.

### Tailwind CSS + shadcn/ui

Tailwind for speed and consistency. shadcn/ui because it gives production-quality accessible components (dialogs, dropdowns, forms) without locking into a component library — the code lives in the repo and can be customized. Both are the de facto default for new React projects in 2026, which matters for portfolio signal as much as for velocity.

### Zod

Every boundary gets a schema: Vapi tool-call payloads, order submissions, menu updates, form inputs. Voice agents produce unpredictable output — validating before it touches the database is the difference between a demo that works and one that corrupts orders silently. Pairs naturally with TypeScript inference so schemas double as types.

---

## Backend / data layer

### Supabase (Postgres + Auth + Realtime + RLS)

Replaces the original Firebase choice. Four reasons:

1. **Postgres** gives real SQL, joins, and constraints. Orders reference menu items, menu items belong to restaurants, users belong to restaurants — this is relational data, and modeling it in a document store creates avoidable pain.
2. **Row-level security (RLS)** is the right primitive for multi-tenancy. A single `restaurant_id` column on every table plus RLS policies enforces tenant isolation at the database level, not in application code. Harder to accidentally leak data across restaurants.
3. **Realtime** over Postgres changes covers the kitchen display use case — sub-second order updates across devices, same as Firestore snapshots.
4. **Portfolio signal**: Supabase reads as current stack in 2026; Firebase increasingly reads as legacy. Matters for how the project lands with technical buyers scanning the repo.

Trade-off: slightly more setup than Firebase (schema, migrations, RLS policies) but the payoff is a data model that won't need to be rewritten if the project grows.

### Supabase Edge Functions (for Vapi webhooks)

Vapi needs two server endpoints: one to fetch a restaurant's menu (for the agent's function calling), and one to receive the final structured order. These cannot live client-side — they need a trusted environment to validate payloads, enforce pricing, and write to the database with elevated credentials.

Supabase Edge Functions (Deno-based) were chosen over standing up a separate Node service because they live in the same dashboard as the database, deploy with the Supabase CLI, and have direct access to the Postgres connection and service-role key without extra configuration. For two webhook endpoints this is the lowest-friction option. They also run close to the database, which matters for the order-write path where latency compounds (Vapi is already holding a live phone call).

Trade-off: Deno + TypeScript instead of Node, which means slightly different module resolution and fewer npm packages available. For webhook code this is a non-issue — Zod works, the Supabase client works, that's most of what's needed.

---

## Voice AI layer

### Vapi

Orchestrates the voice agent: STT, LLM, TTS, turn-taking, interruption handling, function calling. The alternative — assembling this directly on top of Twilio with separate STT/LLM/TTS providers — is roughly 5x the work for marginal gain at this scope. Vapi's function-calling support is specifically important here: the agent needs to produce a validated structured order referencing real menu item IDs, not a transcript to be parsed later.

### Twilio (via Vapi)

Phone number provisioning and the actual telephony layer. Routed through Vapi rather than integrated directly. Twilio handles the parts no one wants to build: carrier relationships, number porting, call recording compliance, regional availability.

### ElevenLabs (via Vapi)

TTS layer. Voice quality matters disproportionately for this product — a robotic-sounding agent is the single fastest way to lose restaurant customers mid-call. ElevenLabs is the current best-in-class for natural-sounding synthesis and plugs into Vapi without custom integration work.

---

## Knowledge base & RAG

The voice agent does more than take orders and book tables — callers ask *general* questions ("do you have gluten-free options?", "do you cater?", "where can I park?", "what's in the pad thai?"). In v1, those route to generic escalation, which feels bad. RAG (retrieval-augmented generation) lets the agent answer from a per-restaurant knowledge base while keeping the "never hallucinate" guardrail intact.

### pgvector (Supabase extension)

The vector store lives in Postgres via the `pgvector` extension, alongside the rest of the data. This is the right call because:

1. **Scale fits the problem.** A restaurant's knowledge base is measured in dozens of chunks (FAQ, dietary notes, parking, catering policy, menu descriptions), not millions. Dedicated vector databases (Pinecone, Weaviate, Qdrant) are built for billion-row corpora — for this workload they add vendor complexity and latency without buying anything.
2. **RLS applies for free.** Same `restaurant_id in (select user_restaurant_ids())` policy that protects orders and menus protects knowledge chunks. Multi-tenancy isolation is already a solved problem in this schema; pgvector inherits it.
3. **One datastore, one connection pool.** The Edge Function that embeds a query and retrieves chunks already has a Supabase connection — no separate client library, no separate API key to rotate.
4. **Supabase supports it natively.** `create extension vector` enables it; the Supabase JS client has first-class support. No special deployment.

Indexes: `HNSW` on the embedding column (`vector(1536)` for OpenAI's 1536-dim embeddings). HNSW outperforms IVFFlat for read-heavy, small-corpus workloads — which is exactly the voice-agent pattern.

### OpenAI `text-embedding-3-small` for embeddings

1536 dimensions, $0.02 per million tokens. Cheap, fast, ubiquitous tooling. Every chunk indexed costs fractions of a cent; every voice query costs ~$0.00001. Not a budget concern at v1 scale.

Considered and set aside:

- **`text-embedding-3-large` (3072 dims)** — marginal quality gain over `3-small` on short-form restaurant content; 6× the cost and 2× the storage per vector. Not worth it.
- **Voyage `voyage-3` (1024 dims)** — Anthropic's recommended embedding model; comparable or slightly better quality than `3-small`. Viable alternative if migrating off OpenAI tooling later — mentioned so future-us knows the escape hatch exists. Not v1.
- **Local/self-hosted embeddings (e.g. BGE, GTE via Ollama)** — rejected for v1. Operational overhead (GPU hosting, version management) is not worth the $0.02/1M token savings.

The embedding model is a config constant in the Edge Function — swapping it later means re-embedding the corpus, which is a one-shot batch job, not a data migration.

### Retrieval flow

1. **Indexing** (admin side): owner uploads or edits a document in the admin dashboard. An Edge Function chunks it (by heading, or ~500-token windows with overlap), embeds each chunk, and writes rows to `knowledge_chunks`. Re-indexing on edit replaces the old chunks for that source.
2. **Query** (voice side): the agent calls a new `lookup_knowledge` tool with the caller's question. The Edge Function embeds the question, runs a cosine-similarity search (`<=>` operator) filtered by `restaurant_id`, takes the top K (default 3) above a similarity threshold (default 0.7), and returns the retrieved chunks to the agent as tool output.
3. **Answer composition**: the LLM reads the chunks and answers from them. The prompt explicitly forbids answering when the tool returns no chunks — the agent says "I don't have that information" and optionally escalates.
4. **Observability**: KB queries are logged to the call's `voice_calls.raw_payload` (question, chunk IDs returned, top similarity score) so the restaurant can audit "did the agent answer this correctly?" on the transcript view.

### Why not "just put the FAQ in the system prompt"

Two reasons:

1. **Context overflow as content grows.** Restaurants will write 20 pages of policy and dietary notes over time. That blows the prompt budget and degrades quality for the rest of the prompt.
2. **Stale prompts.** Updating the prompt template per-restaurant means a deploy or a per-call render step that pulls the full corpus. The RAG approach scales linearly with chunk count and adds ~50–150 ms to a tool call — imperceptible on a voice call.

### Hallucination guardrails

RAG's main failure mode is confidently stating something the corpus doesn't support. Defenses:

- **Empty retrieval = honest refusal.** If no chunk clears the similarity threshold, the tool returns `{ results: [] }`. The prompt tells the agent: no results means "I don't have that information" — never invent.
- **No answer without tool call.** Any general question the caller asks outside the order/reservation flow *must* go through `lookup_knowledge` first. The agent doesn't answer from pretrained knowledge about "restaurants in general."
- **Admin review flow (deferred).** A log of KB-answered questions surfaces in the admin dashboard so owners can spot wrong answers and edit the source document. Not v1 but the data is captured from day one.

---

## Payments

### Stripe (Payment Links + Checkout)

Handles the pay-at-order flow: after the voice agent confirms the order, the customer receives an SMS with a Stripe-hosted payment link. They tap, pay on Stripe's page, and the order is marked paid via webhook.

Chosen over building a custom checkout because Stripe-hosted Checkout is PCI-compliant out of the box — no card data ever touches DialTone's servers, which keeps compliance scope essentially nil. Payment Links can be generated per-order via the API with the exact amount, restaurant as the connected account, and a webhook endpoint to receive the payment confirmation.

**Stripe Connect (Standard accounts)** for the multi-tenant piece: each restaurant onboards their own Stripe account, DialTone takes a platform fee per transaction, and payouts go directly to the restaurant. This is the correct model for a SaaS platform routing payments to multiple merchants — the alternative (funds flowing through DialTone's account) creates money-transmitter licensing exposure that's not worth taking on.

Flow:
1. Voice agent finalizes order → Edge Function writes order to Supabase with `status = 'pending_payment'`
2. Edge Function creates a Stripe Payment Link for the restaurant's connected account
3. SMS with the link is sent to the customer (see below)
4. Customer pays → Stripe webhook → Edge Function updates order to `status = 'paid'`
5. Kitchen tablet sees the order appear in the New Orders column (only paid orders show up on the kitchen side)

Trade-off: payment adds ~10–30 seconds to the customer flow (receive SMS, open link, pay). Acceptable for pickup/delivery; would be wrong for dine-in. For v1 this is a pickup/delivery product, so it fits.

---

## SMS

### Twilio Messaging

Two transactional use cases in v1:

1. **Payment link delivery** — immediately after order confirmation on the phone call, an SMS with the Stripe payment link goes to the number that called in. This is the critical path; the order doesn't reach the kitchen until payment clears.
2. **Order status updates** — "Your order is being prepared" when kitchen staff taps to move the order to the Preparing column, "Your order is ready for pickup" when they tap Ready. Optional per-restaurant setting.

Twilio chosen over alternatives (MessageBird, Vonage, Amazon SNS) because the Twilio phone number for the voice agent already exists in the account — same number can send SMS, same billing, same dashboard, one fewer vendor. US A2P 10DLC registration is required for business SMS at any volume; this is a real setup cost (registration, brand approval, campaign approval) that needs to be planned for before launch, not after.

Sent from Edge Functions, not client-side. SMS logs (message SID, status, timestamps) get written to Supabase so they show up in the order detail view for debugging "did the customer actually get the link?" questions, which will come up.

---

## Operations

### Sentry

Non-negotiable for anything touching real phone calls. When a customer's order fails, "it didn't work" is not a debuggable report. Sentry captures the exception, the Vapi call ID, the user session, and the stack trace. Free tier is enough for this scope. Set up on day one, not after the first production incident.

### Cloudflare Workers with Static Assets (deployment)

Two frontend apps deployed as separate Workers with Static Assets from the monorepo, routed to `kitchen.dialtone.menu` and `admin.dialtone.menu`. Static asset requests are free, compute only bills when used, and everything runs on Cloudflare's edge network that's already serving DNS for the domain.

**Status:** the coming-soon landing page is **live at [dialtone.menu](https://dialtone.menu)** on Cloudflare Workers as of Apr 19, 2026 (source now lives in the separate `dialtone_menu/` repo). The `kitchen.*` and `admin.*` subdomains are not yet provisioned — the app deploys stand up at M8 (end-to-end demo) per the milestone plan. Each app will bind its Worker to a Cloudflare Custom Domain (`kitchen.dialtone.menu`, `admin.dialtone.menu`); DNS records and TLS certs are issued automatically by Cloudflare since the zone is already on their DNS.

**Domain note:** `dialtone.ai` was unavailable at registration, so the product uses `dialtone.menu`. This resolves the domain half of the historic PRD-vs-tech-stack discrepancy.

Cloudflare merged Pages into Workers through 2024–2026; Workers with Static Assets is the current recommended product for new projects. A single Worker serves the Vite build output and can optionally run light edge logic (redirects, auth middleware) from the same deployment if needed. Paired with Supabase Cloud for the database and Edge Functions, the whole stack is two managed services — Cloudflare for the frontend edge, Supabase for the backend — with no servers to patch.

Deploys use `wrangler deploy` from CI or locally. Preview deploys per branch are supported through Wrangler's environments feature.

### Three environments: dev / staging / prod

Separate Supabase projects and separate Vapi agents per environment. Critical because voice agent testing against the production database will corrupt real orders, and because Vapi prompt changes need a safe place to iterate. Costs effectively nothing on the Supabase and Vapi free tiers.

---

## What was considered and rejected

**Firebase / Firestore** — original choice, replaced with Supabase. Firestore's real-time is excellent, but its document model is a poor fit for relational data (orders, menu items, restaurants, users) and Firestore security rules are harder to reason about than SQL RLS policies for multi-tenancy. Firebase Auth would have been fine; Supabase Auth is comparable.

**Next.js (App Router)** — considered for the collapsed-stack story (one app, API routes included) but rejected in favor of plain React + Vite. Vite is faster in development, simpler to reason about, and the kitchen tablet and admin dashboard have different enough concerns to justify being separate apps. Supabase Edge Functions cover the webhook need that Next.js API routes would have filled.

**Separate Node/Express or FastAPI backend** — rejected as overkill for v1. Edge Functions handle webhook volume at this scale. Revisit if webhook logic grows beyond what's comfortable in Deno or needs long-running work that exceeds function timeouts.

**Single app with route-based separation (kitchen + admin under one React app)** — rejected because the two UIs have meaningfully different needs: the kitchen tablet is a focused single-purpose display optimized for cheap hardware and audio alerts, while the admin dashboard is a multi-page data management UI. Separate apps let each be optimized and deployed independently without dragging the other's bundle along.

**Vercel** — considered and initially selected for the frontend hosting. Replaced with Cloudflare Workers with Static Assets because the domain is already on Cloudflare DNS (one fewer vendor), Cloudflare's free tier has no bandwidth cap (Vercel's does), and pricing stays predictable under traffic spikes. Vercel remains excellent for Next.js-heavy projects; for plain Vite + React apps like DialTone's, Cloudflare is the cleaner fit.

**Cloudflare Pages (standalone)** — would have been the choice in 2024. Cloudflare has merged Pages into Workers through 2024–2026, with Pages now in maintenance mode and Workers with Static Assets as the recommended product for new projects. Functionally equivalent for static hosting; Workers gets all new feature investment (Durable Objects, cron triggers, etc.) which Pages does not.

**Direct Twilio integration without Vapi** — rejected on effort grounds. The voice pipeline (STT, turn-taking, interruption handling, function calling, barge-in) is where Vapi earns its keep. Building it directly is a 2–3 month detour from the actual product.

**Pinecone / Weaviate / Qdrant (dedicated vector DB)** — rejected for the knowledge base. pgvector in Supabase covers the workload (dozens of chunks per restaurant, not millions), inherits RLS for multi-tenancy, and avoids adding a vendor. Dedicated vector DBs earn their keep at scales DialTone will not see in v1.

**Self-hosted embeddings (BGE, GTE, Nomic via Ollama)** — rejected for v1 cost/complexity reasons. OpenAI `text-embedding-3-small` at $0.02/1M tokens is effectively free at this scale; self-hosting adds GPU infra and version management for no material savings. Revisit only if OpenAI pricing or terms change materially.

---

## Deferred (not v1, but noted)

### Analytics / reporting dashboard
Intentionally deferred. The data to support this is being captured from day one — every order, call transcript, payment, and SMS is stored in Supabase with timestamps — so when it's time to build, the query layer already exists. Supabase SQL views plus a simple React page in the admin app will cover the first version; no separate analytics stack (Segment, Amplitude, etc.) needed until there's real product usage to analyze.

Minimum viable analytics when the time comes: orders/day, average order value, call-to-order conversion rate, average call duration, payment completion rate, busiest hours. All derivable from the existing schema.

### Printer integration
Restaurants will ask about this. The standard answer is **Star Micronics CloudPRNT** or **Epson ePOS-Print** — both are network-connected thermal printers that accept HTTP requests from a server, which means an Edge Function can send a print job when an order lands. No local software or POS integration needed.

Cost is ~$300–400 per printer for the restaurant. Worth implementing when a paying customer specifically asks for it; not worth building speculatively because the kitchen tablet already covers the core need and every restaurant's workflow around paper tickets is slightly different.

Design note for later: the order schema already supports this — adding a `printed_at` timestamp column and a `print_order` Edge Function is additive, no refactoring.

### Other deferrable items
- **Multi-location support per restaurant** — single-location for v1; schema should anticipate this with a `location_id` that defaults to the restaurant's primary location.
- **Staff roles within a restaurant** (owner vs. kitchen vs. front-of-house) — v1 is a single role per restaurant user. RLS policies can be extended later without data migration.
- **Order modifications after submission** — hard problem (refunds, kitchen state, customer communication). Not v1.
- **Scheduled / future orders** — "I'd like pickup at 6pm" is a feature request that will come. Schema should anticipate a `requested_for` timestamp distinct from `created_at`.
- **Loyalty / repeat customer recognition** — Vapi can look up prior orders by phone number. Interesting but not v1.
