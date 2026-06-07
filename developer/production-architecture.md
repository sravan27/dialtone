# DialTone — Production Architecture

**Status:** Living doc (2026-05-15)
**Companion to:** [dialtone-tech-stack.md](dialtone-tech-stack.md), [m8-runbook.md](m8-runbook.md), [supabase-project-setup.md](supabase-project-setup.md), [new-restaurant-runbook.md](new-restaurant-runbook.md)
**Audience:** Founder / ops engineer wanting a single-page picture of where the system runs in production, what costs what, what breaks when, and what's still TBD.

This doc is the bird's-eye map. Operational playbooks (incident response, deploy + rollback, secrets rotation) live in [m8-runbook.md](m8-runbook.md). Onboarding a new restaurant is in [new-restaurant-runbook.md](new-restaurant-runbook.md). When in doubt: this doc tells you the topology; the runbooks tell you how to operate it.

## Table of contents

- [Topology at a glance](#topology-at-a-glance)
- [Per-vendor deep dives](#per-vendor-deep-dives)
  - [Cloudflare Workers (frontend hosting + DNS)](#cloudflare-workers-frontend-hosting--dns)
  - [Supabase (database, Edge Functions, auth, storage, realtime)](#supabase-database-edge-functions-auth-storage-realtime)
  - [Vapi (voice agent)](#vapi-voice-agent)
  - [Telnyx (telephony — DIDs + SMS)](#telnyx-telephony--dids--sms)
  - [Stripe (payments via Connect)](#stripe-payments-via-connect)
  - [OpenAI (KB embeddings)](#openai-kb-embeddings)
- [Secrets management](#secrets-management)
- [Cost ceiling](#cost-ceiling)
- [Failure containment](#failure-containment)
- [Monitoring + alerting (what exists, what's missing)](#monitoring--alerting-what-exists-whats-missing)
- [Onboarding additions for real prod](#onboarding-additions-for-real-prod)
- [What's deferred (not yet operational)](#whats-deferred-not-yet-operational)

---

## Topology at a glance

| Layer | Vendor | What lives there | Prod URL / ID | Status |
|---|---|---|---|---|
| Admin app | Cloudflare Workers (Static Assets) | Owner UI + customer post-payment pages (`/orders/:id/paid`, `/orders/:id/cancel`, `/p/:short_code`) | `admin.dialtone.menu` | Live |
| Kitchen app | Cloudflare Workers (Static Assets) | Tablet board + sound alerts | `kitchen.dialtone.menu` | Live |
| Marketing site | Cloudflare Workers (separate repo) | Coming-soon landing | `dialtone.menu` (Worker `dawn-pine-d058`, sibling repo) | Live |
| DNS + zone | Cloudflare DNS | `dialtone.menu` zone with all subdomains | dash.cloudflare.com | Live |
| Database + Edge Functions + Auth + Realtime + Storage | Supabase | 26 migrations, ~20 Edge Functions, `auth.users`, `branding` storage bucket | Project `hltmzafywzqajjzjpqva` (`dialtone-menu`) | Live |
| Voice agent | Vapi | Per-restaurant assistant; webhooks → `vapi_call_start` Edge Function | dashboard.vapi.ai | Live (1 assistant: Sui's Sushi) |
| Telephony | Telnyx | Per-restaurant inbound DID for voice (routes to Vapi); shared 10DLC Messaging Profile for outbound SMS | portal.telnyx.com | Live |
| Payments | Stripe (live mode) | Per-restaurant Connect Standard accounts; Checkout Sessions; webhooks → `stripe_webhook` Edge Function | dashboard.stripe.com | Live (Sui's Sushi connected) |
| Embeddings | OpenAI | `text-embedding-3-small` for KB indexing only (not per-call) | platform.openai.com | Live |

A parallel **staging** stack with the same shape:

| Layer | Vendor | Where | Branch trigger |
|---|---|---|---|
| Admin / Kitchen | Cloudflare Workers | `admin-staging.dialtone.menu`, `kitchen-staging.dialtone.menu` | every push to `main` |
| Database + Edge Functions | Supabase | Project `mxhyvvgjtqllohpvrwon` (`DialToneMenu-Staging`) | manual via [migrate.yml](../.github/workflows/migrate.yml) |
| Stripe | test mode | shared sandbox keys | n/a |
| Telnyx | a separate (test) DID | uses shared messaging profile | n/a |
| Vapi | optionally a second assistant pointing at staging Edge Function | n/a | n/a |

There is also a **third Supabase project** named `dialtone-dev` (ref `klzznfagrtormretqsgb`). **It is the marketing-site backend in the sibling `dialtone_menu/` repo, NOT this app's dev environment.** The naming is misleading — app-side dev runs purely via local `pnpm supabase start`. Don't conflate.

---

## Per-vendor deep dives

### Cloudflare Workers (frontend hosting + DNS)

**What we use it for:** static asset hosting for the admin + kitchen apps, plus the `dialtone.menu` zone (all subdomains). Workers run a tiny request handler that serves the React SPA bundle; there is no per-request compute beyond static-asset routing.

**Account / project IDs:**
- Account: see `CLOUDFLARE_ACCOUNT_ID` GitHub Actions secret
- Workers (this repo): `dialtone-admin`, `dialtone-kitchen` (prod) and `dialtone-admin-staging`, `dialtone-kitchen-staging` (staging) — wrangler configs at [apps/admin/wrangler.toml](../apps/admin/wrangler.toml) and [apps/kitchen/wrangler.toml](../apps/kitchen/wrangler.toml)
- Worker (sibling repo): `dawn-pine-d058` for the marketing site

**Secrets / env vars:**
- Build-time (baked into the bundle): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` — pulled from GitHub Actions secrets per env (`PROD_*` / `STAGING_*`)
- Worker runtime env: nothing sensitive. The anon key is public by design — RLS gates everything.

**Deployment:** push to `prod` → CI runs [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) → wrangler publishes both Workers. Push to `main` → same workflow targets staging. CI does NOT run migrations — those go via [migrate.yml](../.github/workflows/migrate.yml) workflow_dispatch.

**Approximate cost:** Workers free tier covers 100k req/day. At a few hundred restaurant accesses + customer-link clicks per day we are nowhere near it. Paid tier is $5/mo if we hit limits; assume free until we don't.

**What breaks if it goes down:** admin + kitchen apps unreachable; customer post-payment pages unreachable. Voice agent is unaffected (Vapi → Supabase Edge Function direct). DNS would also be down so `*.dialtone.menu` doesn't resolve at all, including the inbound voice routing if the Vapi assistant looks up by hostname (it doesn't — Vapi calls hit the Supabase functions URL directly).

#### Branded customer payment host (`*.pay.dialtone.menu`, issue #395)

Customer SMS payment links are branded per-restaurant: `https://<slug>.pay.dialtone.menu/p/<short_code>` (e.g. `suis-sushi.pay.dialtone.menu`). The URL builder is `customerBaseUrlForSlug(slug)` in `supabase/functions/_shared/env.ts`; the host comes from the per-env Edge Function secret `DIALTONE_CUSTOMER_PAY_HOST`. The page is served by the **same admin Worker** — no new app or pipeline. The slug subdomain is cosmetic for trust; `short_code` is still the only lookup key.

> **Use a Worker _Route_ with a wildcard — NOT a per-slug Custom Domain.** This is the load-bearing decision. Cloudflare **Custom Domains do not accept wildcards** (exact hostnames only), so going that way means adding a Custom Domain for _every restaurant_, one at a time — and the second restaurant's SMS pay link silently 404s/NXDOMAINs until someone does. A single Worker **Route** `*.pay.dialtone.menu/*` covers **every slug at once** (`als-place`, `suis-sushi`, any future restaurant) with zero per-restaurant work. The trade-off: a Route does **not** auto-create DNS or a cert (Custom Domains do), so you add the wildcard DNS record and order the wildcard cert by hand — both one-time. Verified live 2026-06-07 on both envs: an unprovisioned slug (`brand-new-restaurant.pay.dialtone.menu/p/...`) returns 200, proving onboarding needs no Cloudflare step.

**One-time activation (Cloudflare dashboard ops — per env). All three are required together — cert (valid TLS) + DNS (resolves to the edge) + Route (edge serves it from the Worker):**

1. **TLS cert:** SSL/TLS → Edge Certificates → _Order an advanced certificate_ (ACM) for `*.pay.dialtone.menu` (prod) / `*.pay-staging.dialtone.menu` (staging). CA Google Trust Services, TXT validation (auto), 3-month auto-renew. Free Universal SSL only covers one level (`*.dialtone.menu`), so this 2-level wildcard needs ACM (~$10/mo, billed once per zone — staging + prod share the `dialtone.menu` zone) or Cloudflare for SaaS.
2. **DNS:** DNS → Records → add a **proxied (orange-cloud)** wildcard `CNAME` — name `*.pay` (prod) / `*.pay-staging` (staging), target `admin.dialtone.menu` / `admin-staging.dialtone.menu`. Proxied is mandatory: a Route only matches traffic that already reaches Cloudflare's edge.
3. **Worker Route (NOT a Custom Domain):** Workers & Pages → `dialtone-admin` (prod) / `dialtone-admin-staging` (staging) → Settings → Domains & Routes → _+ Add Domain_ → **Route pattern** → `*.pay.dialtone.menu/*` (prod) / `*.pay-staging.dialtone.menu/*` (staging), zone `dialtone.menu`. ⚠️ Scope the pattern to `pay`/`pay-staging` — `*.dialtone.menu/*` would hijack admin/kitchen/everything.
4. **Edge Function secret:** set `DIALTONE_CUSTOMER_PAY_HOST=pay.dialtone.menu` on the prod Supabase project and `=pay-staging.dialtone.menu` on staging (Dashboard → Edge Functions → Secrets). This is what makes prod SMS never emit a staging host.
5. Apex `admin.dialtone.menu` keeps serving `/p` — older links don't break. A pre-existing per-slug Custom Domain (e.g. `suis-sushi.pay.dialtone.menu`) can stay — the more-specific entry just takes precedence; the wildcard covers everyone else.

**Runbook — never send staging links to real customers.** Staging payment links (`*.pay-staging.dialtone.menu`) are for internal rehearsal only; sending one to a customer phone both looks fishy and points at the staging Supabase project (test Stripe). Before any external send, confirm the env: the host in the SMS must read `<slug>.pay.dialtone.menu` with no `-staging`.

**Validation checklist (confirm from a real phone, not just logs):**

- [ ] Place a real test order in **staging** → open the actual SMS thread on a phone → host reads `<slug>.pay-staging.dialtone.menu`, link loads the tip page, pays (test Stripe), redirects to `/orders/:id/paid` on the same branded host.
- [ ] Repeat in **prod** → host reads `<slug>.pay.dialtone.menu` (no `-staging`), full pay flow completes on the branded host.
- [ ] Open an **older** `admin.dialtone.menu/p/<code>` link → still loads (back-compat).
- [ ] A restaurant with an empty/missing slug falls back to `customerFacingBaseUrl()` (apex host) without error.

---

### Supabase (database, Edge Functions, auth, storage, realtime)

**What we use it for:** the entire backend.
- **Postgres**: 26 migrations defining the tenant data model + RPCs (`finalize_voice_order`, `check_reservation_availability`, `knowledge_lookup`, `get_restaurant_branding`, etc.)
- **Edge Functions** (Deno): ~20 serverless functions powering the voice pipeline (`vapi_call_start`, `vapi_finalize_order`, `vapi_lookup_knowledge`, etc.), payment pipeline (`stripe_webhook`, `create_payment_session`), kitchen state transitions (`kitchen_advance_order`), admin manual order (`admin_create_manual_order`), KB indexing (`knowledge_reindex`), reservation reminders (`dispatch_reservation_reminders`)
- **Auth (GoTrue)**: email + magic link auth for owner/manager/staff; `auth.users` linked to `restaurants` via the `staff` table
- **Realtime**: Postgres logical replication → WebSocket; powers the kitchen board's live order updates
- **Storage**: `branding` bucket for restaurant logos
- **pg_cron + pg_net**: scheduled Edge Function dispatch for reservation reminders (and future stale-payment sweeper)

**Project IDs:**
- Prod: `hltmzafywzqajjzjpqva` (`dialtone-menu`)
- Staging: `mxhyvvgjtqllohpvrwon` (`DialToneMenu-Staging`)

**Edge Function URL pattern:** `https://hltmzafywzqajjzjpqva.supabase.co/functions/v1/<function_name>`

**Secrets / env vars (per project):**
- Auto-injected at runtime: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (Supabase forbids setting these via `--env-file` — they are platform-managed)
- Set via Dashboard → Edge Functions → Secrets:
  - `STRIPE_SECRET_KEY` (live mode for prod)
  - `STRIPE_WEBHOOK_SECRET` (the `whsec_...` from the Stripe webhook endpoint config)
  - `TELNYX_API_KEY`
  - `TELNYX_MESSAGING_PROFILE_ID` (10DLC-registered for US compliance) OR `TELNYX_FROM_NUMBER` (if profile not yet wired)
  - `OPENAI_API_KEY`
  - `DIALTONE_CUSTOMER_PAY_HOST` (#395 — host for branded per-restaurant pay links `<slug>.pay.dialtone.menu`; `pay.dialtone.menu` prod / `pay-staging.dialtone.menu` staging)
  - `DIALTONE_CUSTOMER_BASE_URL` (fallback host for customer-facing `/p/<short_code>` and `/orders/...` routes when a restaurant has no slug)
  - `DIALTONE_PUBLIC_BASE_URL` (legacy fallback; kept for backward compatibility)
  - **NEVER** `DIALTONE_DEBUG_MODE` in prod — staging-only flag (per [CLAUDE.md](../CLAUDE.md))

**Deployment:**
- Edge Function code: pushed by CI (`deploy.yml`) on every prod push
- Migrations: manual `workflow_dispatch` on `migrate.yml` (staging first, prod second). Intentional human gate. Migration drift check: `pnpm supabase migration list --linked`

**Approximate cost:**
- Pro tier: $25/mo per project (we have two — prod + staging — so $50/mo baseline)
- Add-ons: function invocations, DB egress, Realtime concurrent connections — all have free-tier headroom that should cover the first few restaurants. Verify with Supabase invoice after month 1.
- Backups: daily PITR snapshots included in Pro.

**What breaks if it goes down:** **everything.** Voice agent rings, Vapi calls our function, function 5xx → Vapi fails the call. Admin + kitchen show "couldn't connect." SMS doesn't dispatch (the SMS sender is the `dispatch_*` Edge Functions). This is the hard dependency.

---

### Vapi (voice agent)

**What we use it for:** ASR (speech-to-text), TTS (text-to-speech), LLM orchestration, tool dispatch, telephony bridging. Vapi is the brain that connects the inbound call to our Edge Function business logic.

**Account / project IDs:**
- Vapi assistant ID per restaurant — currently 1 (Sui's Sushi). Stored in Vapi dashboard, NOT in our DB.
- The mapping from "incoming call to phone number X" → "assistant Y" is done in Vapi's "Phone Numbers" page (Vapi dashboard).

**How it talks to us:** every Vapi message type (`assistant-request`, `tool-calls`, `end-of-call-report`, `status-update`, `hang`) hits one Edge Function — `vapi_call_start` — which dispatches on `message.type`. See [supabase/functions/vapi_call_start/index.ts](../supabase/functions/vapi_call_start/index.ts).

**Critical config gotchas (already burned in):**
- `vapi_call_start` MUST be deployed with `--no-verify-jwt` (Vapi doesn't send a Supabase JWT). CI does this; manual redeploys must too. Symptom of forgetting: "Couldn't get Assistant" Vapi errors.
- Custom `voice_id` (ElevenLabs) requires the ElevenLabs API key to be configured ON the Vapi assistant. Without it, the assistant fails to construct. Bypass: `DIALTONE_DEBUG_MODE=true` ignores `restaurants.voice_id`.
- The `assistant-request` payload we return to Vapi must be minimal (no top-level `endCallFunctionEnabled`, `endCallPhrases`, no per-tool `messages` arrays in wrapped tools). Vapi rejects with "Couldn't get assistant" if we add them. Captured in [CLAUDE.md](../CLAUDE.md) line 65.

**Secrets:** Vapi-side API keys + ElevenLabs key live in the Vapi dashboard (not in our env). Our code never holds Vapi credentials.

**Approximate cost:** Vapi bills per minute of call time. Rough order: $0.05–$0.10/min depending on TTS provider chosen on the assistant (ElevenLabs is at the higher end). At 50 calls/day × 3 min average = 150 min/day = ~$7.50–$15/day per restaurant. Verify with the first month's Vapi invoice.

**What breaks if it goes down:** voice agent unreachable; phone rings then drops or Vapi system message plays. Admin + kitchen + customer pages unaffected. Manual order path (admin creates orders by hand) is the fallback during a Vapi outage.

---

### Telnyx (telephony — DIDs + SMS)

**What we use it for:**
- **Voice DIDs** — the actual phone numbers customers dial. Each restaurant has its own DID. Inbound calls route from the DID → Vapi (configured on the Telnyx number's voice settings).
- **SMS** — outbound payment links, order status updates, reservation confirmations + reminders. Single shared **Messaging Profile** with 10DLC registration; all restaurants' SMS go out through the same sender pool.

**Account ID:** see `TELNYX_API_KEY` GitHub Actions secret. Profile + DIDs visible at portal.telnyx.com.

**Secrets:**
- `TELNYX_API_KEY` (Supabase Edge Function secret)
- `TELNYX_MESSAGING_PROFILE_ID` (preferred — required for US 10DLC compliance) OR `TELNYX_FROM_NUMBER` (fallback)
- Per memory `feedback_telnyx_routing`: keep per-env DIDs, do NOT switch to a single shared profile across envs. Staging gets its own DID; prod gets its own DID.

**10DLC registration:** US carrier compliance for any A2P (application-to-person) SMS. The Messaging Profile must have a registered Brand + Campaign before any high-volume SMS will reliably deliver. Process: 1–2 weeks the first time; new campaigns within an existing Brand are faster. **Do this BEFORE going live with the first paying restaurant** — if the registration is incomplete, carriers will throttle or filter messages, and customers won't get payment links.

**Approximate cost:**
- DIDs: ~$1/mo per number
- Inbound voice: ~$0.005/min (we mostly route directly to Vapi; the Telnyx leg is the cheap part)
- SMS: ~$0.0075 per segment for 10DLC US. A typical payment-link SMS fits in 1 segment if we keep copy ASCII (per #169 — em dashes force UCS-2 and double the segment count).

**What breaks if it goes down:**
- Voice DIDs unreachable: customers calling get a fast-busy or carrier "this number is not in service." Vapi/Supabase irrelevant.
- SMS outage: payment links don't arrive; orders sit at `pending_payment`. Reservation confirmations + reminders queue up, dispatch when service returns (Telnyx queues; our Edge Function fires-and-forgets).
- Admin + kitchen + voice agent (for current calls) unaffected.

---

### Stripe (payments via Connect)

**What we use it for:** the entire payment funnel.
- **Connect Standard accounts** — one per restaurant. KYC + banking + payout schedule lives entirely on Stripe's side; we just store the `acct_...` ID on `restaurants.stripe_account_id`.
- **Checkout Sessions** — created on demand when a customer hits the post-payment landing page (`/p/:short_code`) and picks a tip. Embedded checkout, hosted by Stripe.
- **Webhooks** — `checkout.session.completed`, `checkout.session.expired`, `payment_intent.succeeded`, `payment_intent.payment_failed`. Hit our `stripe_webhook` Edge Function → flip `orders.status` → kitchen sees the paid order.

**Account ID:** the platform Stripe account (DialTone Inc.) — see Stripe dashboard. Per-restaurant accounts are nested under it via Connect.

**Stripe environment trap (from [m8-live-demo-checklist.md](m8-live-demo-checklist.md)):** Stripe has THREE parallel environments per account — live mode, legacy `/test/...` test mode, Workbench Sandboxes. API keys and webhooks must come from the SAME environment, or events fire in env A and look for a webhook in env B (silent failure). Resolution: register webhooks via Stripe Workbench's Shell tab using `stripe webhook_endpoints create ...` — the Shell runs in whichever env you're currently viewing.

**Secrets:**
- `STRIPE_SECRET_KEY` — live mode key for prod, test mode for staging (Supabase Edge Function secret)
- `STRIPE_WEBHOOK_SECRET` — the `whsec_...` from the webhook endpoint config (per env)

**Approximate cost:**
- DialTone Inc. pays nothing for Connect Standard accounts.
- The restaurant pays Stripe's standard processing fees on each charge (~2.9% + $0.30 for US cards). Stripe routes the funds to the restaurant's account directly; we never custody the money.
- Stripe takes their fee from the restaurant's account, not ours. We don't see it on our invoice.
- DialTone Inc. could optionally take an application fee per transaction — currently not configured.

**What breaks if it goes down:** payment links fail to load; new orders can't be paid. Existing paid orders + cash orders + voice ordering (up to the SMS dispatch) all unaffected. Orders sit at `pending_payment` until Stripe recovers.

---

### OpenAI (KB embeddings)

**What we use it for:** `text-embedding-3-small` model embeddings for the knowledge base. Used at **knowledge_reindex time only** (when the operator saves a KB source) and at **lookup time** for the caller's query. NOT used for the conversational LLM — Vapi runs that with its own model providers.

**Account ID:** see `OPENAI_API_KEY` (Supabase Edge Function secret). One key for prod + staging is fine; OpenAI doesn't have separate test environments.

**Secrets:**
- `OPENAI_API_KEY` (Supabase Edge Function secret)
- `OPENAI_MOCK_MODE=never` for production hardening (otherwise the code falls through to deterministic mock vectors when key is unset — useful for local dev, dangerous for prod silently degrading)

**Approximate cost:** `text-embedding-3-small` is ~$0.02 per 1M tokens. A typical KB source is 100–500 tokens, embedded once at reindex time. At a couple hundred sources across all restaurants and a few re-edits per month this rounds to **pennies per month**. Per-call retrieval also embeds the question (10–30 tokens) — call volume × 10 tokens × $0.02/1M is rounding-error.

**What breaks if it goes down:**
- KB reindex fails — operator gets `index_status='error'`, can retry later. Existing chunks still in `knowledge_chunks` for old sources.
- Per-call lookup fails — `vapi_lookup_knowledge` returns empty results, agent says "I don't have that information." Caller can still order; only the general-question path degrades.
- Admin + kitchen + voice ordering unaffected.

---

## Secrets management

Secrets live in **three places**, by design:

| Location | What's there | Why there |
|---|---|---|
| GitHub Actions secrets | `STAGING_*` / `PROD_*` Supabase project refs + URL + anon key + DB password; `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SUPABASE_ACCESS_TOKEN` | Build-time bake into Worker bundles + CI auth to vendors |
| Supabase Edge Functions secrets (per project) | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TELNYX_API_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, `OPENAI_API_KEY`, `DIALTONE_CUSTOMER_PAY_HOST`, `DIALTONE_CUSTOMER_BASE_URL`, `DIALTONE_PUBLIC_BASE_URL` | Runtime; Edge Functions read at invocation. Not visible in code. |
| Cloudflare Workers env vars | none sensitive (anon key is public by design; RLS is the real gate) | Static assets only; no per-request secret lookups |

**Rotation cadence (recommended; not yet enforced):**

| Secret | Rotation interval | Trigger |
|---|---|---|
| `STRIPE_SECRET_KEY` (live) | 90 days, or on any compromise | Stripe dashboard → API keys → roll |
| `STRIPE_WEBHOOK_SECRET` | When endpoint URL changes; or 180 days | Re-register webhook endpoint, copy new `whsec_...`, update Edge Function secret |
| `TELNYX_API_KEY` | 90 days | Telnyx Mission Control → API keys → regenerate |
| `OPENAI_API_KEY` | 90 days | platform.openai.com → API keys → revoke + create |
| Supabase DB password | On staff offboarding (anyone with prior DB access) | Supabase Dashboard → Settings → Database → reset |
| Supabase service role key | On compromise only (extremely sensitive — bypasses RLS) | Supabase Dashboard → Project Settings → API → roll |
| GitHub Actions secrets | When a previous holder leaves | Mirror the rotation above into CI secrets |

**Backup before any rotation.** Supabase service role key rotation in particular requires updating ALL Edge Function secrets that reference it — there is no automatic propagation.

---

## Cost ceiling

Order-of-magnitude estimates only. Verify with vendor invoices after the first month of real production traffic.

**Fixed monthly platform costs** (independent of call volume):

| Item | Cost | Notes |
|---|---|---|
| Supabase Pro × 2 (prod + staging) | ~$50/mo | Daily PITR backups included |
| Cloudflare Workers (paid tier if needed) | $0–$5/mo | Free tier likely covers v1 |
| Telnyx DIDs | ~$1/mo per restaurant | + 1 staging DID |
| Domain registration | ~$10/yr | `dialtone.menu` |
| **Subtotal** | **~$55–60/mo + $1/restaurant** | Before any usage |

**Per-call usage costs** (rough, per 3-minute call):

| Vendor | Per minute | 3-min call cost |
|---|---|---|
| Vapi (LLM + TTS) | $0.05–$0.10 | $0.15–$0.30 |
| Telnyx inbound voice | $0.005 | $0.015 |
| Supabase function invocations | rounding error in Pro | ~$0 |
| OpenAI per-call (KB lookup) | rounding error | ~$0 |
| **Per call** | | **~$0.17–$0.32** |

**Per-SMS cost:** ~$0.0075 per segment (10DLC US). A typical payment link is 1 segment ≈ $0.01. Each order fires ~3 SMS messages on average (payment link, status update on advance, status on ready), so ~$0.03 per order in SMS.

**Volume scenarios:**

| Restaurants | Calls/restaurant/day | Monthly call cost | Monthly fixed | Total |
|---|---|---|---|---|
| 1 (current — Sui's Sushi) | 30 | $150–$290 | $56 | $206–$346 |
| 5 | 30 | $750–$1,450 | $60 | $810–$1,510 |
| 25 | 50 | $6,000–$12,000 | $80 | $6,080–$12,080 |
| 100 | 50 | $24,000–$48,000 | $155 | $24,155–$48,155 |

The dominant cost is Vapi (per-minute LLM + TTS). Tightening the prompt to reduce average call duration is the highest-leverage cost control.

Stripe processing fees are paid by the restaurant (Connect routes funds to their account, fees come out of their cut), so they don't appear on DialTone's invoice.

---

## Failure containment

What degrades vs hard-fails when each vendor goes down:

| Vendor down | Voice ordering | Kitchen board | Admin app | SMS dispatch | Existing paid orders |
|---|---|---|---|---|---|
| Cloudflare Workers | OK (Vapi → Supabase direct) | DOWN | DOWN | OK | OK |
| Supabase | DOWN | DOWN | DOWN | DOWN | OK (data persisted) |
| Vapi | DOWN (calls drop) | OK | OK | OK | OK |
| Telnyx (voice DIDs) | DOWN (calls don't reach) | OK | OK | OK | OK |
| Telnyx (SMS) | OK (call works, link won't arrive) | OK | OK | DOWN (queues at Telnyx; delivers when restored) | OK |
| Stripe | OK up to payment link; new orders stuck `pending_payment` | OK | OK | OK | OK |
| OpenAI | OK; KB lookups return empty (agent says "I don't have that") | OK | OK | OK | OK |

**Hard dependency**: Supabase. Everything funnels through it — if it's down, the system is dark.

**Single point of failure for new payments**: Stripe + Telnyx. Stripe down → no card payments. Telnyx SMS down → customer never gets the payment link. Cash orders via admin Manual Order survive both.

**Manual fallback during outages:** the admin Manual Order path lets staff create orders without the voice agent or any external vendor (cash payment skips Stripe entirely). As long as Supabase is up, restaurants can keep operating manually.

---

## Monitoring + alerting (what exists, what's missing)

**What exists today:**

| Surface | Where | Purpose |
|---|---|---|
| Supabase Edge Function logs | Dashboard → Edge Functions → `<function>` → Logs | Per-invocation logs; the only place to find errors thrown out of `serverError` |
| Supabase DB query logs | Dashboard → Database → Logs | Slow queries, errors |
| Supabase Auth logs | Dashboard → Authentication → Logs | Sign-in failures |
| Realtime status | Dashboard → Realtime | Connection counts, channel health |
| Cloudflare Workers analytics | Cloudflare → Workers & Pages → Metrics | Request volumes, error rates per Worker |
| Stripe Dashboard | dashboard.stripe.com → Workbench → Events | Webhook delivery + retry status, payment success/failure |
| Vapi Dashboard | dashboard.vapi.ai | Per-call transcripts, ASR/TTS provider responses, tool call traces |
| Telnyx Mission Control | portal.telnyx.com | SMS delivery reports, voice call detail records |
| Daily/weekly health checks | [m8-runbook.md](m8-runbook.md) "Daily + weekly health checks" | Manual checklist for an operator to run |

**What's missing:**

- **No unified observability** (Sentry, Datadog, Honeycomb) — errors only surface in per-vendor dashboards. There is no single pane of glass showing "the system is healthy."
- **No alerting** — nobody is paged when a webhook fails, an Edge Function 5xx-spikes, or an order sits at `pending_payment` for more than 30 minutes. We notice problems by an operator complaining or by checking dashboards manually.
- **No uptime monitor** — no external "is admin.dialtone.menu reachable right now?" check.
- **No business-metric dashboards** — "how many calls converted to paid orders today?", "average call duration?", "SMS delivery rate?", "% of calls that hit `clarification_failed`?" — all answerable via SQL on `voice_calls` + `orders` + `sms_messages` but not surfaced anywhere.

**Gap closure priorities (rough order of impact):**

1. **Sentry on Edge Functions + Worker apps** — catches errors that escape `serverError` and surfaces them in one place. Low effort, high signal.
2. **Stale-pending-payment alert** — query `orders WHERE status='pending_payment' AND created_at < now() - 30m`. If > N, email/Slack. Aligns with the deferred sweeper work (M12 follow-up #7).
3. **Stripe webhook delivery monitor** — Stripe already retries failed deliveries 3× with exponential backoff. Set the dashboard's "alert on failed delivery" toggle.
4. **Vapi call-result aggregation** — most calls end with a `reason` (order_placed, customer_declined, clarification_failed, etc.). Daily rollup → admin dashboard or weekly email.
5. **External uptime monitor** (UptimeRobot, BetterUptime) on `admin.dialtone.menu`, `kitchen.dialtone.menu`, the Supabase functions URL, and the Telnyx DID (via outbound dial test).

---

## Onboarding additions for real prod

The [new-restaurant-runbook.md](new-restaurant-runbook.md) is written assuming the platform-level prerequisites are already in place. For the very first restaurant on a fresh prod stack, additional one-time setup:

| Step | Where | Why |
|---|---|---|
| 10DLC Brand + Campaign registration | Telnyx → Messaging → 10DLC | Carrier compliance for US A2P SMS. Without it, payment links get throttled or filtered. 1–2 weeks first time. |
| Stripe Connect platform onboarding | Stripe → Connect → Settings | DialTone Inc.'s Connect platform must be activated for live mode; controls per-restaurant onboarding link generation. |
| Stripe webhook endpoint registration | Stripe Workbench → Shell → `stripe webhook_endpoints create ...` | Required for `orders.status` to flip from `pending_payment` → `paid`. Use the Shell to ensure same-env registration. |
| `pg_cron` + `pg_net` extensions | Supabase Dashboard → Database → Extensions | Required for reservation reminders. Then run the GUC config (per [CLAUDE.md](../CLAUDE.md) follow-up #4). |
| `app.functions_url` + `app.service_role_key` GUCs | Supabase SQL editor: `alter database postgres set app.functions_url = '...'` etc. | Required for `pg_net` calls from cron jobs to know where to POST and how to authenticate. |
| First migration to prod | [.github/workflows/migrate.yml](../.github/workflows/migrate.yml) workflow_dispatch | Migrations don't auto-deploy. Verify with `pnpm supabase migration list --linked` afterward. |
| Cloudflare custom domain bindings | Cloudflare dashboard → Workers → custom domains | One-time bind of `admin.dialtone.menu` → `dialtone-admin` Worker, etc. |
| Vapi assistant per restaurant | Vapi dashboard → Assistants → New | Per-restaurant config (or one shared assistant configured at the restaurant level — current pattern is one-per-restaurant; revisit for cost as we scale). |
| Telnyx DID provisioning per restaurant | Telnyx → Numbers → Search & buy | The DID becomes `restaurants.phone_number`. Must be E.164. |

After all of the above is done once, [new-restaurant-runbook.md](new-restaurant-runbook.md) covers the per-restaurant flow.

---

## What's deferred (not yet operational)

| Item | Status | Workaround until shipped |
|---|---|---|
| Production cron for reservation reminders | Migration ships; `pg_cron` + GUCs not yet enabled in prod | Reservation reminders won't fire until enabled. Operators can manually message guests. ([CLAUDE.md](../CLAUDE.md) follow-up #4) |
| Stale `pending_payment` order sweeper | Designed (M12 or M13); not built | Manually flip stale rows via SQL editor. ([CLAUDE.md](../CLAUDE.md) follow-up #7) |
| Stripe Connect onboarding from admin Settings | UI deferred to M12 | Manual: create Connect account in Stripe dashboard, copy `acct_...` into `restaurants.stripe_account_id` |
| In-app user invites | UI deferred | Supabase Dashboard → Auth → Invite, then SQL insert `staff` row |
| Self-serve restaurant creation UI | Deferred to M12 | Run [new-restaurant-runbook.md](new-restaurant-runbook.md) Steps 1–10 manually |
| Server-side state alcohol enforcement | UI gates only; SQL bypass possible | Trust ops + operator. Move to schema constraint in M12/M13. |
| Sentry + alerting + uptime monitor | None set up | Manual dashboard checks per [m8-runbook.md](m8-runbook.md) |
| Per-restaurant SMS sender DID | Shared Messaging Profile only | All SMS from the same pool; restaurant identity via copy in the body. |
| Multi-location restaurants | Schema supports it; agent picks `is_primary=true` only | Don't seed multiple locations per restaurant in v1. |
| Closed-restaurant deterministic gate | Filed (#183) | Today's behavior: agent opens with order greeting, then reverses if closed. |
| Daily specials announcement | Filed (#184) | Operator can list specials in a regular menu category; agent doesn't pre-announce. |

---

**Last updated:** 2026-05-15. Update this doc when:
- A new vendor enters the stack (e.g. swap Telnyx → Twilio, add a new payments provider)
- A vendor's role changes materially (e.g. OpenAI used for the conversational LLM, not just embeddings)
- A new project ID / account is added (more Supabase projects, second Cloudflare account)
- The fixed monthly cost changes by > 20%
- A new monitoring tool is wired up (then prune the "what's missing" section)
