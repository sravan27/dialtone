# DialTone — Operations Playbook

**Status:** Living doc (2026-05-15)
**Companion to:** [production-architecture.md](production-architecture.md), [m8-runbook.md](m8-runbook.md)
**Audience:** Founder / ops engineer who needs to *build* the operational layer (cost tracking, failure containment, monitoring + alerting), not just run it day-to-day.

This doc tells you **how to implement** the operational disciplines. The topology + status of what's in place lives in [production-architecture.md](production-architecture.md); the day-to-day operations playbooks (deploy, rollback, secrets rotation, common tasks) live in [m8-runbook.md](m8-runbook.md). When in doubt:

- "What does production look like?" → [production-architecture.md](production-architecture.md)
- "Something is on fire right now, what do I do?" → [m8-runbook.md](m8-runbook.md)
- "How do I set up cost tracking / failure mitigation / monitoring for this stack?" → **this doc**

## Table of contents

- [Reading order + priorities](#reading-order--priorities)
- [Part 1 — Cost monitoring](#part-1--cost-monitoring)
  - [Vendor billing dashboards](#vendor-billing-dashboards)
  - [Monthly cost review](#monthly-cost-review)
  - [Cost spike alerting](#cost-spike-alerting)
  - [Cost optimization — Vapi (the dominant line item)](#cost-optimization--vapi-the-dominant-line-item)
  - [Per-restaurant cost attribution](#per-restaurant-cost-attribution)
- [Part 2 — Failure containment](#part-2--failure-containment)
  - [General incident pattern](#general-incident-pattern)
  - [Manual fallback: cash-via-admin](#manual-fallback-cash-via-admin)
  - [Per-vendor playbooks](#per-vendor-playbooks)
  - [Multi-vendor incidents](#multi-vendor-incidents)
  - [Customer-facing communication during incidents](#customer-facing-communication-during-incidents)
- [Part 3 — Monitoring + alerts implementation](#part-3--monitoring--alerts-implementation)
  - [Layer 1 — vendor-native dashboards](#layer-1--vendor-native-dashboards)
  - [Layer 2 — error aggregation (Sentry)](#layer-2--error-aggregation-sentry)
  - [Layer 3 — business-metric alerts](#layer-3--business-metric-alerts)
  - [Layer 4 — external uptime monitor](#layer-4--external-uptime-monitor)
  - [Layer 5 — business intelligence](#layer-5--business-intelligence)
  - [Alert routing + on-call](#alert-routing--on-call)

---

## Reading order + priorities

If you're reading this for the first time, the highest-leverage build order is:

1. **[Stripe webhook delivery alerting](#stripe-webhook-delivery-alerting-190)** — 5-min checkbox flip; closes the worst silent-failure class we have. Do this today.
2. **[External uptime monitor](#layer-4--external-uptime-monitor)** — one evening setup, $0/mo, catches "is it up at all" the next time something is genuinely down.
3. **[Sentry wireup](#layer-2--error-aggregation-sentry)** — single-day project, gives you one place errors land instead of five vendor dashboards.
4. **[Stale-pending-payment alert](#stale-pending-payment-alert-189)** — protects against silent payment-funnel breakage; precursor to the auto-sweeper.
5. **Cost monitoring rituals** — monthly is fine until you have a cost surprise; then daily.
6. **Per-restaurant attribution** — only matters when you have ~5+ paying restaurants and need chargeback math.

The rest of the doc is organized by topic, not by priority — read the priority order above first if you can only do one thing.

---

# Part 1 — Cost monitoring

## Vendor billing dashboards

Cost data lives in each vendor's billing console. There's no unified billing dashboard today.

| Vendor | Dashboard | What to check |
|---|---|---|
| Cloudflare | dash.cloudflare.com → Workers & Pages → Plans + usage | Workers requests/day vs free-tier limit (100k); $5/mo paid tier kicks in if exceeded |
| Supabase | supabase.com/dashboard/project/`<ref>`/settings/billing | Pro tier base ($25/mo per project = $50 for prod+staging); add-ons (function invocations, DB egress, Realtime concurrent connections) shown per usage |
| Vapi | dashboard.vapi.ai → Billing | Per-minute call cost broken out by ASR/TTS/LLM provider; **dominant cost** (see Vapi optimization below) |
| Telnyx | portal.telnyx.com → Billing | DID rentals (per-month, per-DID); voice minutes (inbound); SMS segments (outbound) |
| Stripe | dashboard.stripe.com → Settings → Billing | DialTone-as-platform pays nothing for Connect Standard; per-restaurant accounts pay their own processing fees out of their cut. Verify each month that no platform-level fees are being charged unexpectedly. |
| OpenAI | platform.openai.com → Billing | `text-embedding-3-small` token usage; rounding error today (~$0.02/1M tokens × low volume) |

## Monthly cost review

First Monday of each month. ~30 min ritual.

1. **Pull invoices** from each vendor (PDF or CSV — Cloudflare and Supabase email these; Vapi/Telnyx/Stripe/OpenAI require dashboard download).
2. **Tabulate into a spreadsheet** with columns: vendor, month, base, usage, total. Carry month-over-month so trends are visible.
3. **Compute per-call and per-order costs** (use the totals from `voice_calls` and `orders` for the month):
   ```sql
   -- Run in prod Supabase SQL editor
   select
     count(*) filter (where started_at >= date_trunc('month', now() - interval '1 month')
                      and started_at < date_trunc('month', now())) as calls_last_month,
     count(*) filter (where created_at >= date_trunc('month', now() - interval '1 month')
                      and created_at < date_trunc('month', now())
                      and status = 'paid') as paid_orders_last_month
   from voice_calls v full outer join orders o on false;
   ```
4. **Flag anomalies** — month-over-month cost change > 25% in any single vendor warrants a 5-min "what changed?" investigation.
5. **Update [production-architecture.md](production-architecture.md)** "Cost ceiling" table when actuals diverge from estimates by > 20%.

## Cost spike alerting

Vendor-native first; build only if a vendor lacks the toggle.

| Vendor | Spike alerting available? | Setup |
|---|---|---|
| Vapi | Yes | Dashboard → Settings → Billing → set monthly budget alert (e.g. 2× last month's actual) |
| Telnyx | Yes | Mission Control → Billing → Spend alerts → email/SMS notification at threshold |
| OpenAI | Yes | platform.openai.com → Settings → Limits → set hard monthly cap + soft alert at 80% |
| Stripe | Mostly N/A | Platform-level cost is ~$0; per-restaurant accounts pay their own fees |
| Cloudflare | Free tier only | No alerting at the free tier; check monthly. If we exceed free tier, switch to paid + set alert. |
| Supabase | Pro plan | Dashboard → Settings → Billing → usage alerts at custom thresholds |

**Build-it-yourself alternative** for any vendor without native alerting: nightly Edge Function that scrapes the vendor's API for current month-to-date spend and posts to Slack if over threshold. Not worth doing for vendors that already alert; reserve for genuine gaps.

## Cost optimization — Vapi (the dominant line item)

Vapi is the largest single cost driver. Per [production-architecture.md](production-architecture.md): ~$0.05–$0.10/min × call volume = the bulk of monthly burn at any non-trivial scale.

Three levers, in descending impact:

### 1. Tighten the prompt to shorten average call duration

Every second of caller-on-the-line time costs money on three meters at once (Vapi LLM, Vapi TTS, Telnyx voice). Concrete tactics that have shipped or are tracked:

- **Hard rule against LLM filler phrases** ([prompt.ts](../packages/shared/src/voice/prompt.ts) "Tone and voice" section) — already in. Verify it's still respected on a sample of recent calls.
- **Mandatory "anything else?" prompt** — already in. Eliminates 5–10s wedges where the LLM goes silent waiting for the caller.
- **Closed-restaurant gate at call start** ([#183](https://github.com/ByteStreams-AI/dialtone/issues/183)) — saves 30–60s per closed-restaurant call by ending in one turn instead of having a back-and-forth before reversing.
- **Specials announcement at call start** ([#184](https://github.com/ByteStreams-AI/dialtone/issues/184)) — appears to ADD cost (one extra sentence) but actually saves cost on average because callers who hear the specials skip 1-2 modifier-asking rounds.
- **Day-aware spoken pickup time** (#176, shipped) — saves "no, I meant tomorrow" recovery turns.

Track effectiveness: pull `extract(epoch from (ended_at - started_at))` from `voice_calls` monthly; trend should bend down as prompt rules tighten.

### 2. Switch TTS provider per restaurant tone preset

ElevenLabs is the highest-quality TTS but also the most expensive on Vapi's per-minute meter. Consider:

- For `fast_efficient` tone: a cheaper TTS provider (e.g. PlayHT, OpenAI TTS) is acceptable — the caller experience for a counter-rush voice doesn't need ElevenLabs polish.
- For `polished` and `warm_casual`: keep ElevenLabs.

Implementation: `restaurants.voice_id` already accepts ElevenLabs IDs; would need to extend to support a `tts_provider` column or convention to route by provider. Not built yet — file as a follow-up if Vapi billing breakdown shows TTS as the largest sub-line.

### 3. LLM model selection

Vapi defaults to GPT-4o or Claude Sonnet for the conversational LLM. Both are competent at this task. Cheaper models (e.g. GPT-4o mini) may suffice for simple-menu restaurants. **Test before switching** — model regressions show up as more `clarification_failed` reasons and more "ghost item" recoveries. Don't downgrade without sampling 50+ calls and comparing reason distributions.

## Per-restaurant cost attribution

Skip until ~5+ paying restaurants. Until then, total monthly cost ÷ restaurant count is close enough.

When you do need it:

```sql
-- Voice minutes per restaurant per month
select r.name,
       sum(extract(epoch from (v.ended_at - v.started_at)) / 60.0) as voice_minutes
  from voice_calls v
  join restaurants r on r.id = v.restaurant_id
 where v.started_at >= date_trunc('month', now() - interval '1 month')
   and v.started_at < date_trunc('month', now())
   and v.ended_at is not null
 group by r.name
 order by voice_minutes desc;
```

Multiply by Vapi's per-minute rate to get per-tenant Vapi cost. Same shape for Telnyx voice.

For SMS: count `sms_messages` rows per restaurant per month × Telnyx per-segment rate. Note: a single SMS may be 1+ segments; use `sms_messages.segment_count` if it exists (verify schema; if not, approximate as `ceil(length(body) / 160)` for ASCII bodies).

For Stripe: not our problem — restaurants pay their own fees through Connect.

---

# Part 2 — Failure containment

## General incident pattern

Every incident follows the same shape:

1. **Detect** — alert fires (or operator complains)
2. **Triage** — confirm scope: one tenant or all? one feature or many? known incident or new?
3. **Mitigate** — switch traffic to a fallback path if available; communicate to affected operators
4. **Recover** — root cause + restore primary path
5. **Postmortem** — within 48h: what happened, what we did, what we'll change

For each vendor below, the playbook is structured the same way.

## Manual fallback: cash-via-admin

The single most important fallback. Independent of:

- Voice agent (Vapi)
- SMS dispatch (Telnyx)
- Card payments (Stripe)

If Supabase + Cloudflare are up, restaurants can keep operating manually:

1. Operator opens admin → Orders → "Manual order"
2. Builds the order in the admin UI
3. Selects "Cash" as payment method
4. Order goes straight to kitchen as `paid` (cash-at-counter records in `payment_events`)

This is the **always-available emergency fallback**. Every operator should know it exists. Add to onboarding training: "if anything is broken, you can still take orders this way."

## Per-vendor playbooks

### Cloudflare Workers down

**Detect:** uptime monitor alert (when [Layer 4](#layer-4--external-uptime-monitor) is built); operator reports admin/kitchen unreachable.

**Triage:**
- Cloudflare status page: status.cloudflare.com — confirm CF-wide vs zone-specific
- Both `admin.dialtone.menu` AND `kitchen.dialtone.menu` down? → CF or DNS issue. Just one? → Worker-specific (probably a bad deploy).
- Voice still works? → Yes, voice routes Vapi → Supabase Edge Function direct, doesn't touch CF Workers.

**Mitigate:**
- If a recent deploy is the cause: roll back via `wrangler deployments rollback` (see [m8-runbook.md](m8-runbook.md) deploy + rollback section).
- Otherwise: tell operators to keep taking orders (kitchen board is down but operators can write tickets manually; voice agent + paid orders still flow into the DB and can be reconciled later).

**Recover:** wait for CF to restore, OR ship a fix Worker, OR roll back to last known good deploy.

### Supabase down

**The hardest case.** Everything funnels through Supabase.

**Detect:** uptime monitor on `https://<ref>.supabase.co/functions/v1/vapi_call_start`; admin/kitchen apps showing "couldn't connect" errors.

**Triage:**
- Supabase status page: status.supabase.com
- Project-specific incident or platform-wide?
- Database vs Edge Functions vs Realtime vs Auth — Supabase status usually distinguishes.

**Mitigate:**
- **Voice agent will fail.** Inbound calls reach Vapi; Vapi calls our Edge Function; function 5xx → Vapi gives up. There's no fallback for this — Vapi can't store in-call state without our DB.
- **Kitchen + admin will fail.** No usable fallback during the outage.
- **Operators must take orders by hand on paper.** Reconcile into `orders` after recovery via SQL or admin Manual Order.
- Set Vapi assistant to a temporary outgoing message: "We're experiencing technical issues, please try again in a few minutes." (Vapi config, not code change — needs Vapi dashboard access.)

**Recover:**
- Wait for Supabase to restore (almost always faster than DIY recovery for platform-wide incidents)
- If incident is project-specific (e.g. our Edge Function is broken): roll back the bad function deploy via `pnpm supabase functions deploy <name> --project-ref <ref>` from the previous git SHA's code

**Postmortem priority:** because this is the hard dependency, every Supabase outage warrants a hard look at what we'd do differently if it happened during peak service hours.

### Vapi down

**Detect:** uptime monitor on the Vapi assistant test endpoint; operators reporting "phone rings then drops"; Vapi status page.

**Triage:**
- Vapi status page: status.vapi.ai
- Test by calling a known DID — does the phone ring at all (Telnyx is up but Vapi can't pick up), or does it not ring (Telnyx-side issue)?
- Check Vapi dashboard for assistant errors.

**Mitigate:**
- Voice ordering is unavailable. Customers calling get whatever fallback Vapi serves (usually a generic "service is unavailable" message).
- Tell paying restaurants via SMS: "Voice ordering is temporarily down — please direct customers to call the restaurant directly until further notice."
- Admin Manual Order continues to work — operators can take orders by phone the old-fashioned way and enter into admin.

**Recover:** Vapi-side; we wait. If our Edge Function is the cause (Vapi reports "Couldn't get Assistant" en masse), check `vapi_call_start` logs.

### Telnyx voice DIDs down

**Detect:** customers report number doesn't ring; Telnyx Mission Control shows DID errors.

**Triage:**
- Status: status.telnyx.com
- Single DID or all? Single → restaurant-specific (number was de-provisioned, port issue). All → platform issue.

**Mitigate:**
- Voice ordering unreachable for affected DIDs.
- Communicate to affected operators (preserve the phone number list per restaurant in your contact records — Telnyx Mission Control DID inventory is the source of truth).

**Recover:** Telnyx-side. For single-DID issues, contact Telnyx support; for platform issues, wait.

### Telnyx SMS down

**Detect:** customer reports "never got the payment link"; check `sms_messages.twilio_status` (column name is legacy from M3, stores Telnyx delivery status now). Many `failed` or stuck `queued` rows = SMS issue.

**Triage:**
- Status: status.telnyx.com
- Check Telnyx Mission Control → Messaging → recent send logs for delivery errors.
- Check our `TELNYX_API_KEY` and `TELNYX_MESSAGING_PROFILE_ID` secrets aren't expired.
- Confirm 10DLC Brand + Campaign still in good standing (if the Brand expires, sends silently fail — see [#192](https://github.com/ByteStreams-AI/dialtone/issues/192)).

**Mitigate:**
- Payment links don't dispatch → customers can't pay → orders stuck at `pending_payment`.
- Voice ordering still works up to the SMS step. Agent could be temporarily prompted to read the payment link URL out loud OR dictate it via spelling — neither is ideal but works as a stopgap.
- Cash orders + admin Manual Order with cash payment unaffected.

**Recover:** restore Telnyx connectivity. Telnyx auto-retries queued sends when its system recovers, so backlog usually drains automatically.

### Stripe down

**Detect:** Stripe webhook delivery alert ([#190](https://github.com/ByteStreams-AI/dialtone/issues/190) — must be enabled); customers reporting payment-link page errors.

**Triage:**
- Status: status.stripe.com
- Specific to Checkout, webhooks, or a particular Stripe environment?

**Mitigate:**
- New payment links can't be created → customers see error page when tapping the SMS link.
- Webhooks may be queued by Stripe (they retry up to 24h with backoff) → orders stuck at `pending_payment` until webhook fires.
- **Cash orders work** — admin Manual Order with cash payment is the manual fallback.
- Communicate to operators: card payments down, cash works, voice agent will offer payment link but customer should be told it'll arrive late.

**Recover:** Stripe-side. Once webhooks resume, queued events fire and stuck orders flip to `paid` automatically.

### OpenAI down

**Detect:** KB reindex failures (`knowledge_sources.index_status='error'`); voice calls reporting empty `lookup_knowledge` results despite known-good chunks.

**Triage:**
- Status: status.openai.com
- Per-call lookup vs reindex — both use OpenAI? Yes (both call `embedText`/`embedBatch` in [embedding.ts](../packages/shared/src/voice/embedding.ts)).

**Mitigate:**
- Existing chunks are unaffected (they're stored in `knowledge_chunks`); only the per-call query embedding fails.
- Agent will say "I don't have that information" for general questions. Ordering still works. Call quality degrades but doesn't break.
- Reindex of new sources will fail — operator can save the source and retry later.

**Recover:** OpenAI-side. Embeddings catch up automatically on next call.

## Multi-vendor incidents

Multiple vendors down simultaneously usually points to one of:

1. **Cascading from a shared dependency** — e.g. Cloudflare DNS down → both `admin.dialtone.menu` AND any vendor that uses CloudFlare DNS routing. Diagnose by checking whether all affected vendors share an upstream.
2. **Our deploy broke something** — recent code push affecting multiple Edge Functions. Roll back first, investigate after.
3. **Genuine platform incident** — Cloudflare, AWS, or GCP region down affecting multiple SaaS providers we depend on. Patience + manual fallback.

When two vendors are down at once, treat the WORSE failure (Supabase > Vapi > others) as the primary and don't burn cycles on the secondary until the primary is recovered.

## Customer-facing communication during incidents

Today: nothing automated. When you need to communicate:

- **To paying restaurant operators**: SMS to operator's phone (the one on the restaurant intake form). Future: email distribution OR a Slack/Discord channel for operators.
- **To callers calling the voice agent**: change the Vapi assistant's fallback message via the Vapi dashboard.
- **To customers waiting on payment links**: nothing automated. They'll just be confused. Mitigate by keeping outage windows short.

**File a follow-up** when this becomes routine: a `status.dialtone.menu` page (UptimeRobot's free tier supports this — see [Layer 4](#layer-4--external-uptime-monitor)) gives operators a self-serve "is it just me?" check.

---

# Part 3 — Monitoring + alerts implementation

## Layer 1 — vendor-native dashboards

**Already in place.** Documented in [production-architecture.md](production-architecture.md) "Monitoring + alerting" table.

These are NOT going away even after we add aggregation and alerting on top. They remain the source of truth for vendor-specific issues:

- Supabase logs are the only place to see Edge Function stack traces.
- Vapi call traces are the only place to see ASR/TTS/LLM provider responses for a specific call.
- Stripe Workbench is the only place to inspect a specific webhook delivery's payload + response.

Document the dashboard URLs in [m8-runbook.md](m8-runbook.md) "Quick reference" — already done. Make sure new ops folks have access to all six.

## Layer 2 — error aggregation (Sentry)

Tracking issue: [#188](https://github.com/ByteStreams-AI/dialtone/issues/188).

**Goal:** one inbox for all errors across Edge Functions + admin app + kitchen app, replacing the "check 5 dashboards" current state.

### Setup steps

1. **Create Sentry account + projects.** Free tier: 5k errors/month, sufficient for v1.
   - Project 1: `dialtone-edge-functions` (Deno)
   - Project 2: `dialtone-admin` (React)
   - Project 3: `dialtone-kitchen` (React)
   - Per-env (staging vs prod) handled via Sentry's `environment` tag, not separate projects.

2. **Edge Functions wireup** — in [supabase/functions/_shared/http.ts](../supabase/functions/_shared/http.ts):
   ```ts
   // Pseudo-code for the wrapper
   import * as Sentry from 'npm:@sentry/deno';
   Sentry.init({
     dsn: Deno.env.get('SENTRY_DSN_EDGE'),
     environment: Deno.env.get('ENV') ?? 'unknown',
     release: Deno.env.get('GIT_SHA') ?? 'dev',
   });
   // In serverError():
   Sentry.captureException(e, { tags: { function: functionName, request_id } });
   ```
   Add `SENTRY_DSN_EDGE`, `ENV`, `GIT_SHA` to Supabase Edge Functions secrets per env.

3. **Admin + kitchen apps** — `pnpm add @sentry/react` in each app, init in main entry:
   ```ts
   Sentry.init({
     dsn: import.meta.env.VITE_SENTRY_DSN,
     environment: import.meta.env.MODE,
     release: import.meta.env.VITE_GIT_SHA,
     tracesSampleRate: 0.1,  // performance monitoring at 10%
   });
   ```
   Wrap the app root in `<Sentry.ErrorBoundary>`.

4. **Tag with `restaurant_id`** — every event should be tagged so we can filter to a tenant in triage:
   - Edge Functions: extract from request body / call state, set as Sentry scope tag before throwing
   - Frontends: read from `useAuth()` context, set Sentry user/tag globally on login

5. **Configure data scrubbing.** Sentry's default scrubbers handle common PII patterns (emails, credit cards). Add custom rules for our PII:
   - `customer_phone`, `caller_phone` (E.164 strings — Sentry won't recognize as PII by default)
   - `customer_name`, `display_name` (when present in payloads)
   Set via Sentry → Project Settings → Security & Privacy → Data Scrubbing.

6. **Set alert rule.** Sentry → Alerts → Create Alert:
   - "Number of errors > 10 in 5 minutes" → Slack or email
   - Filter to `environment:production` (don't alert on staging noise)

### Acceptance criteria (from #188)

- [ ] DSN configured per env; test event from each surface lands in Sentry within 30s
- [ ] Each event tagged with `restaurant_id`, `env`, `release`
- [ ] Alert rule fires on synthetic error spike
- [ ] [m8-runbook.md](m8-runbook.md) "Quick reference" updated with Sentry dashboard link

## Layer 3 — business-metric alerts

Per-feature alerts that catch silent failures before customers notice.

### Stripe webhook delivery alerting (#190)

**Five-minute fix, no code.** This is the single highest-leverage alert.

1. Stripe Dashboard → Developers → Webhooks → click the prod endpoint
2. Toggle "Email me when a webhook event fails to send" ON
3. Add destination email (a real human inbox, not a black hole)
4. Repeat for staging endpoint (lower-priority email or separate channel)
5. Optionally wire Stripe → Slack via the Stripe Slack app for real-time visibility

**Test:** temporarily unset `STRIPE_WEBHOOK_SECRET` in staging Supabase Edge Function secrets → trigger a Stripe test event → verify alert fires within ~5 min → re-set the secret.

This catches: webhook secret rotation, Edge Function deploy breakage, wrong-environment registration (the [m8-live-demo-checklist.md](m8-live-demo-checklist.md) "Lessons learned" trap).

### Stale-pending-payment alert (#189)

**Goal:** catch payment-funnel breakage before the auto-sweeper masks it.

Two implementation paths (per [#189](https://github.com/ByteStreams-AI/dialtone/issues/189)):

**Option A — internal cron + Slack/email (recommended for v1):**

1. New Edge Function `dispatch_pending_payment_alert` running every 10 min via pg_cron (depends on [#186](https://github.com/ByteStreams-AI/dialtone/issues/186) being done first):
   ```sql
   -- Inside the function:
   select count(*) as stale_count,
          coalesce(extract(epoch from (now() - min(created_at)))::int / 60, 0) as oldest_min
     from orders
    where status='pending_payment' and created_at < now() - interval '30 minutes';
   ```
2. If `stale_count > 3` OR `oldest_min > 60`: POST to a Slack webhook OR send via Resend/Postmark.
3. Auto-resolve: when count returns to 0, send a "resolved" notification (avoid alert fatigue from repeating the same alert hourly).

**Option B — external monitor query endpoint:** New public-read Edge Function returns `{stale_count, oldest_min}` JSON; UptimeRobot or similar polls and alerts on threshold breach. Pro: independent of Supabase being healthy. Con: more moving parts.

Start with Option A; layer Option B on later if Supabase outages start being a recurring concern.

### Vapi call-result aggregation

**Goal:** weekly visibility into how calls are ending — too many `clarification_failed` or `customer_declined` reasons signal a regressed prompt or operator-side issue.

Implementation:

```sql
-- Run weekly; consider promoting to a scheduled function with email digest
select date_trunc('week', started_at) as week,
       restaurant_id,
       end_call_reason,
       count(*) as calls
  from voice_calls
 where started_at >= now() - interval '4 weeks'
 group by week, restaurant_id, end_call_reason
 order by week desc, restaurant_id, calls desc;
```

Wire as a weekly Edge Function (pg_cron) → email digest to ops + per-restaurant operators (when reservation_reminders proves the SMS digest path).

Per-restaurant: an operator email each Monday with "last week: 47 calls, 38 ordered, 5 declined SMS, 4 clarification failed" gives them visibility without requiring them to log into admin.

## Layer 4 — external uptime monitor

Tracking issue: [#191](https://github.com/ByteStreams-AI/dialtone/issues/191).

**Goal:** catch "system is unreachable" before an operator reports it.

### Setup with UptimeRobot (free tier)

1. uptimerobot.com → free account
2. Add 4 monitors per env (8 total for staging + prod):

| Target | Method | Expect | Frequency |
|---|---|---|---|
| `https://admin.dialtone.menu` | HTTP GET | 200 | 5 min |
| `https://kitchen.dialtone.menu` | HTTP GET | 200 | 5 min |
| `https://hltmzafywzqajjzjpqva.supabase.co/functions/v1/vapi_call_start` | HTTP POST `{}` | 400 (function reachable, payload invalid) | 5 min |
| `https://dialtone.menu` | HTTP GET | 200 | 15 min |

The `vapi_call_start` POST returning 400 (not 5xx, not timeout) confirms the voice pipeline's entry point is alive. A 200 from `admin.dialtone.menu` alone doesn't tell us the agent can answer calls.

3. Configure alert contacts: email + SMS (UptimeRobot free tier supports both).
4. Public status page: enable at `status.dialtone.menu` (subdomain at Cloudflare → CNAME to UptimeRobot) — gives operators a self-serve "is it just me?" check.
5. Test: temporarily change one monitor's expected status → confirm alert fires within 5 min → revert.

### Setup with Better Uptime (paid alternative)

Better Uptime ($18/mo or so) adds:
- Faster check intervals (down to 30s)
- Multi-region checks (avoids false alerts from a single CF edge being slow)
- More integrations (Slack, PagerDuty, Discord)

Consider if false alerts from UptimeRobot become a problem.

## Layer 5 — business intelligence

Deferred. Not blocking ops; not actionable in v1.

When you do build it:

- A weekly admin dashboard page showing per-restaurant: call volume, conversion rate to paid order, average call duration, SMS delivery rate, abandoned-payment rate
- Charts driven by direct SQL on `voice_calls`, `orders`, `sms_messages` — no separate analytics warehouse
- Read-only; trigger no actions

Could be built into the existing admin app as a `/insights` route gated to owner role. ~3-5 days of effort. Not before the third paying restaurant.

## Alert routing + on-call

Today: ad-hoc. Founder is the only on-call human.

When you grow to 2+ ops humans:

- **Channel-based routing**: Sentry + uptime + business-metric alerts all go to a single Slack channel `#dialtone-alerts`.
- **Severity tags**: alerts include severity (P1: customer-impacting, P2: degraded, P3: monitoring). P1 alerts page; P2/P3 don't.
- **On-call rotation**: PagerDuty (paid) OR Better Uptime's integrated on-call (cheaper). Weekly rotation between humans.
- **Runbook links in alerts**: every alert message includes a link to the relevant section of [m8-runbook.md](m8-runbook.md). The on-call person should be able to act without having to ask the alert sender what to do.

Until then: founder gets paged on everything, which is fine for v1 scale but doesn't scale past ~3 paying restaurants.

---

**Last updated:** 2026-05-15. Update this doc when:

- A new monitoring layer is added (then prune the "deferred" sections)
- A vendor changes its alerting/billing UX so the screenshots/instructions drift
- An incident happens and the playbook didn't cover it (add the gap)
- Cost-optimization tactics prove out (then promote them from "ideas" to "applied — measured savings of X")
