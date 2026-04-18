# DialTone — Roadmap

**Goal:** a sellable, demo-able phone-ordering flow ASAP ("MVP / dummy"), then layer reservations and RAG on top to reach the PRD's v1 scope.

**Relationship to the PRD:** the PRD ([docs/PRD-DialTone-2026-04-17.md](docs/PRD-DialTone-2026-04-17.md)) defines the full v1 product. This roadmap sequences the work and splits PRD v1 into MVP → v1.0 → v1.1 so there's a shippable demo before reservations and RAG land.

---

## Milestone scope at a glance

| Milestone | What's in it | Why now |
|---|---|---|
| **MVP** (M1–M8) | Ordering-only voice flow, kitchen tablet, payment link, one seeded restaurant | Demo-able; enables client conversations |
| **v1.0** (M9–M11) | Reservations + knowledge base (RAG) | Matches PRD v1 scope |
| **v1.1** (M12) | Production hardening, first real restaurant onboarded | Launch-ready |

---

## Parallel long-lead tracks — start on day 1

These have external timing and block the demo if left to the end. Kick them off before writing any code.

- [ ] **A2P 10DLC registration** (Twilio) — 1–3 weeks for brand + campaign approval. Blocks production SMS.
- [ ] **Stripe Connect platform account** — request, verify business, enable test + live modes. Flaky activation timing.
- [ ] **Twilio phone number provisioned** on the dev account.
- [ ] **Vapi account + dev assistant skeleton created** (prompt comes later; just reserve the resource).
- [ ] **Sentry account + project set up** (wire it into code as each app is scaffolded — not at the end).
- [ ] **Domain decision resolved** (`.ai` vs `.menu` — currently split between PRD and tech-stack doc).

---

## MVP — sellable demo

### M1 · Scaffolding (~1 hour)

- pnpm workspace: `apps/kitchen`, `apps/admin`, `packages/shared`
- Vite + React 19 + Tailwind + shadcn/ui base config
- Shared Supabase client + generated types in `packages/shared`
- Sentry wired into both apps from the first commit

### M2 · CI/CD foundation (~1–2 hours)

- GitHub Actions pipeline scaffolded (fast lane + full lane)
- Fast lane: install, lint (when configured), typecheck, unit tests
- Full lane: integration tests + coverage report + coverage gate
- Coverage target set to 85% with branch protection rules

### M3 · Supabase + seed data (~2 hours)

- Dev Supabase project created; schema migration applied (keeps `knowledge_sources` / `knowledge_chunks` / reservation tables — harmless unused at MVP)
- pgvector extension enabled
- Seed Sui's Sushi: realistic menu, hours, one staff user
- Realtime publication enabled on `orders`, `order_items`, `order_item_modifiers`

### M4 · Admin v0.9 — minimum to run a demo (~2–3 days)

- Supabase Auth login
- Menu CRUD: categories, items, modifier groups, modifier options
- Hours management
- **Manual order entry** — lets the kitchen tablet be demo-able *before* the voice pipeline works; doubles as a real feature for phone-in-the-old-way orders later
- Order history view (no drill-down yet)
- Deferred until M7: Stripe onboarding, staff invite flow

### M5 · Kitchen tablet v1.0 (weekend-sized)

- Three-column Kanban (New / Preparing / Ready)
- Supabase Realtime subscription filtered by `restaurant_id`
- Loud audio alert on new order
- Tap-to-advance through status
- Works on a budget Android tablet in Chrome
- Auto-reconnect on WiFi drops with status indicator

### M6 · Voice pipeline — Edge Functions + Vapi (~1–1.5 weeks)

**Ordering-only prompt — no reservations, no RAG.**

- Edge Functions (Deno, deployed via Supabase CLI):
  - `vapi_call_start` — renders prompt with restaurant context
  - `vapi_get_menu` — returns menu JSON filtered by availability
  - `vapi_add_item` — validates modifiers, tracks in-call state
  - `vapi_finalize_order` — computes totals, writes order, creates Stripe Payment Link (stubbed until M7 completes)
  - `vapi_call_end` — writes voice_calls row, triggers payment-link SMS
- Vapi assistant configured: system prompt uploaded, function-calling tools wired to Edge Function endpoints, Twilio number attached
- **Timeboxed prompt iteration:** 3-day budget against the 20+ scenario ordering checklist in [dialtone-vapi-prompt.md](developer/dialtone-vapi-prompt.md). Cut losses at Day 3 even if not perfect — iteration continues in M8.

### M7 · Stripe + SMS wiring (~2–3 days)

- Stripe Connect onboarding flow in admin dashboard
- `stripe_webhook` Edge Function — handles `payment_intent.succeeded`, transitions order to `paid`
- `send_sms` Edge Function — payment-link SMS, logs to `sms_messages`
- Optional order-status SMS (preparing / ready)
- A2P 10DLC should already be approved from the parallel track — verify here

### M8 · END-TO-END DEMO

- Real call to the Twilio number → order → SMS payment link → pay → order hits kitchen tablet
- **Record the demo video during this session** (no separate step — same footage)
- This is the point where the product is real and sellable
- → **MVP DONE**

### Upwork collateral (M8 immediate follow-up)

- 90-second demo video from the M8 recording
- DialTone portfolio card in the AutoCorp / AlphaWatch format

---

## v1.0 — reservations + knowledge base

### M9 · Reservations (~1–1.5 weeks)

- Expand prompt to branching intent (order vs. reservation)
- Edge Functions: `vapi_check_availability`, `vapi_create_reservation` (with `SELECT ... FOR UPDATE`), `vapi_cancel_reservation`
- Reservation confirmation SMS + reminder SMS (pg_cron scheduled)
- Admin dashboard: dining tables CRUD, reservation rules config, reservations view with status transitions + table assignment
- Realtime on `reservations`
- Run the reservation testing checklist from [dialtone-vapi-prompt.md](developer/dialtone-vapi-prompt.md)

### M10 · Knowledge Base (RAG) (~1 week)

- Admin: knowledge sources CRUD (title, category, body)
- Edge Function: `knowledge_reindex` — chunks + embeds via OpenAI `text-embedding-3-small`
- Edge Function: `vapi_lookup_knowledge` — cosine similarity retrieval, threshold 0.7
- Prompt rules added to forbid answering factual questions without a successful retrieval
- Admin preview tool ("try a question") + KB activity log
- Run the KB testing checklist

### M11 · Staff + polish

- Staff invite flow (owner invites by email, role assignment)
- Order history drill-down: line items, transcript link, Stripe status
- Error-path polish (Stripe failures, Vapi hiccups, WiFi drops on kitchen tablet)

---

## v1.1 — launch-ready

### M12 · Production readiness

- Staging + prod Supabase projects (separate Vapi agents, separate Stripe keys)
- Full security audit: RLS verified per-tenant on every table, service_role scope checked
- Load / concurrency test: overlapping reservation bookings, parallel order flow
- Sentry alerting tuned
- Onboard first real restaurant: seed menu + hours + tables + rules + KB + Stripe connection

---

## Explicitly not in this roadmap

Deferred until post-launch client demand justifies them. Schema is ready for all of them; the work is mostly UI + wiring.

- Analytics dashboard
- Printer integration (CloudPRNT / ePOS-Print)
- Scheduled / future orders
- Multi-location per restaurant
- Returning-customer recognition ("your usual?")
- Marketing SMS campaigns
- Web ordering
- Waitlists, floor maps, reservation deposits

---

## Risks to watch

- **A2P 10DLC delay** — mitigate by starting day 1 (parallel track above).
- **Stripe Connect activation** — same; don't wait until M7.
- **Vapi prompt iteration drift** — timebox each iteration loop. Real time sink.
- **Audio alert in backgrounded tabs** — browser-dependent; plan a fallback visual.
- **Reservation race conditions** — exercise the `SELECT ... FOR UPDATE` path deliberately with two phones.
- **RAG hallucination** — gate by an audit of the KB activity log before M12 sign-off.
- **Scope creep from client conversations post-MVP** — the "explicitly not in this roadmap" list exists so you can say no.
