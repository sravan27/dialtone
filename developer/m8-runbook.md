# DialTone — Operational Runbook

**Status:** Draft (May 4, 2026)
**Companion to:** [m8-live-demo-checklist.md](m8-live-demo-checklist.md)

The checklist documents how the live system was *stood up*. This runbook documents how to *operate* it — daily health, incident response, common operational tasks, deploy + rollback, secrets rotation, and escalation. Read top-to-bottom once; thereafter use the table of contents to jump to a specific scenario.

The system has six runtime dependencies that can each fail independently: **Supabase** (DB + Edge Functions + Realtime), **Cloudflare Workers** (admin + kitchen apps + DNS), **Stripe** (Checkout + webhooks + Connect), **Telnyx** (DID + 10DLC SMS + SIP voice), **Vapi** (assistant + ASR/TTS + tool dispatch), **OpenAI** (embeddings for KB retrieval). Every playbook below is organized around one of these dependencies failing, getting misconfigured, or returning unexpected results.

## Table of contents

- [Quick reference](#quick-reference)
- [Daily + weekly health checks](#daily--weekly-health-checks)
- [Common operational tasks](#common-operational-tasks)
- [Deployment + rollback](#deployment--rollback)
- [Secrets rotation](#secrets-rotation)
- [Database operations](#database-operations)
- [Monitoring + alerts](#monitoring--alerts)
- [Incident playbooks](#incident-playbooks)
- [Escalation](#escalation)

---

## Quick reference

### URLs + dashboards

| What | URL |
|---|---|
| Admin app | `https://admin.dialtone.menu` |
| Kitchen app | `https://kitchen.dialtone.menu` |
| Marketing site | `https://dialtone.menu` |
| Supabase dashboard | `https://supabase.com/dashboard/project/klzznfagrtormretqsgb` |
| Supabase Edge Function logs | dashboard → Edge Functions → `<function>` → Logs |
| Supabase Realtime status | dashboard → Realtime |
| Cloudflare dashboard | `https://dash.cloudflare.com` (zone `dialtone.menu`) |
| Workers analytics | dashboard → Workers & Pages → `dialtone-admin` / `dialtone-kitchen` → Metrics |
| Stripe dashboard | `https://dashboard.stripe.com` (test or live env per the URL bar) |
| Stripe Workbench (Shell + Sandboxes) | dashboard → Workbench |
| Telnyx Mission Control | `https://portal.telnyx.com` |
| Vapi dashboard | `https://dashboard.vapi.ai` |
| Sentry | `https://sentry.io` → org → `dialtone-prod` / `dialtone-staging` projects |
| GitHub repo | `https://github.com/ByteStreams-AI/dialtone` |
| GitHub Actions | repo → Actions |

### Observability (Sentry)

Unified error capture across all three surfaces (#188):

- **Edge Functions** — every `serverError()` 5xx forwards to Sentry, tagged `error_code` + `request_id` (matches the stderr log line) and, where the handler passes it, `restaurant_id`. No-ops unless the `SENTRY_DSN` Edge Function secret is set.
- **Admin + kitchen apps** — `@sentry/react` with a root `ErrorBoundary`; events tagged `restaurant_id` (set once auth resolves), `env`, and `release` (git SHA). PII is scrubbed: E.164 phone numbers are redacted via `beforeSend` and `sendDefaultPii` is off.
- **Triage:** filter the Sentry project by the `restaurant_id` tag to scope to one tenant; cross-reference `request_id` against the Edge Function log stream for full server-side detail.
- **Config:** per-env Sentry projects. Browser DSN is the `STAGING_/PROD_VITE_SENTRY_DSN` Actions secret; Edge Functions read the `SENTRY_DSN` Supabase secret. Alert rule (>10 errors / 5 min → Slack/email) is configured in the Sentry project itself.

### Critical IDs

| What | Value |
|---|---|
| Cloud Supabase project ref | `klzznfagrtormretqsgb` |
| Sui's Sushi restaurant_id | `11111111-1111-1111-1111-111111111111` |
| Sui's primary location_id | `33333333-3333-3333-3333-333333333333` |
| Telnyx production DID | `+16296001047` |
| Sui's Stripe connected account | `<stripe-connected-account-id>` (Stripe dashboard → Connected Accounts) |
| Telnyx 10DLC brand id | `<telnyx-tcr-brand-id>` (Telnyx Mission Control → Messaging → 10DLC → Brands) |
| Telnyx 10DLC campaign id | `<telnyx-tcr-campaign-id>` (Telnyx Mission Control → Messaging → 10DLC → Campaigns) |

### Credentials + access (who has what)

| Resource | Required for | Stored where |
|---|---|---|
| Supabase project owner | DB writes, Edge Function deploys, secrets rotation | Password manager (founder + 1 backup) |
| Cloudflare account owner | Worker deploys, custom-domain edits, DNS | Password manager (founder + 1 backup) |
| Stripe platform owner | Connected account onboarding, webhook reg | Password manager (founder) |
| Telnyx Mission Control | DID + 10DLC + SIP routing | Password manager (founder) |
| Vapi dashboard | Assistant config + tool URLs | Password manager (founder) |
| GitHub repo admin | Secrets rotation, branch protection | Password manager (founder + 1 backup) |
| `OPENAI_API_KEY` | KB embedding | OpenAI dashboard, restricted to billing-org owner |

If access for any of these is lost, recovery requires the platform's support workflow (Supabase / Cloudflare / Stripe / etc.) — bake an extra account into a backup safe so single-point-of-failure on the founder doesn't strand the platform.

---

## Daily + weekly health checks

### Daily (before opening hours, ~5 min)

1. **Smoke each surface** — visit `admin.dialtone.menu` and `kitchen.dialtone.menu`. Both should load to sign-in within 2 s.
2. **Sentry triage** — open Sentry dashboard. Acknowledge or escalate any new errors from the last 24 h.
3. **Supabase logs spot-check** — dashboard → Logs Explorer. Filter for ERROR severity in the last 24 h. Investigate anything not already known.
4. **Stripe webhook health** — Stripe dashboard → Developers → Webhooks → `stripe_webhook` endpoint. Check the 24-hour delivery success rate. Should be ≥99%; a single 503 retry-then-success is fine, sustained failures are not.
5. **Reservation cron firing** — query: `select * from cron.job_run_details where jobname='dispatch_reservation_reminders' order by start_time desc limit 5;`. Each row should be `succeeded`.
6. **`sms_messages` failures** — query: `select count(*) from sms_messages where twilio_status='failed' and created_at > now() - interval '24 hours';`. Should be 0 most days; investigate any spike.

### Weekly (~15 min)

1. **Backup verification** — Supabase dashboard → Database → Backups. Confirm a backup ran in the last 24 h. Note the retention window. (PITR is on; daily automated backups are the floor.)
2. **TLS expiry** — `curl -I https://admin.dialtone.menu | grep -i strict`. Confirm HSTS still set; spot-check cert expiry > 30 days.
3. **Cloudflare Workers analytics** — usage trend, error rate, p95 latency. Compare to last week's baseline.
4. **Telnyx 10DLC campaign health** — Mission Control → 10DLC → Campaigns. Status should still be `Active`. If `Suspended` or `Pending Review`, follow the [Telnyx 10DLC suspension](#telnyx-10dlc-campaign-suspended) playbook.
5. **OpenAI usage + spend** — OpenAI dashboard → Usage. Watch for unexpected spikes (could indicate a runaway reindex loop).
6. **Stripe payouts** — confirm payouts to connected restaurants are issuing on schedule.

### Monthly (~30 min)

1. **Secret rotation** — rotate any secret older than 90 days. See [Secrets rotation](#secrets-rotation).
2. **Migration drift check** — `pnpm supabase db diff --linked` against the local migrations directory; should produce no output. Drift indicates someone applied a hotfix DDL directly.
3. **Dependency audit** — `pnpm audit`. Triage any high or critical advisories.
4. **Cleanup orphan rows** — find `voice_calls` older than 90 days with no associated `orders` row; archive or delete per retention policy.

---

## Common operational tasks

### Onboarding a new restaurant

1. **Create the restaurant row.** From admin (when staff invite ships in M12) or directly via SQL:

   ```sql
   insert into restaurants (id, name, slug, timezone, phone_number, voice_agent_tone, is_active)
   values (gen_random_uuid(), 'Restaurant Name', 'restaurant-slug', 'America/Chicago', '+1...', 'warm_casual', true);
   ```

2. **Add at least one location** with tax_rate_bps, delivery settings, and `is_primary=true`.
3. **Add operating_hours** for all 7 days (sun=0 … sat=6).
4. **Set up Stripe Connect** for the restaurant — repeat checklist step 8 for the new restaurant; capture `acct_...` and update `restaurants.stripe_account_id`.
5. **Provision a Telnyx DID** — assign to the existing 10DLC campaign + messaging profile (no new vetting needed). Update `restaurants.phone_number` to the new DID.
6. **Wire Telnyx → Vapi** — assign the new DID to the same Vapi assistant, OR create a per-restaurant assistant with restaurant-specific prompt context.
7. **Onboard the owner staff user.** Create the auth user in Supabase, then:

   ```sql
   insert into staff (user_id, restaurant_id, role, is_active)
   values ('<auth-user-id>', '<restaurant-id>', 'owner', true);
   ```

8. **Owner adds menu, hours, KB content** via admin app.
9. **Place a smoke voice call** to verify the new DID routes to the correct restaurant's prompt.

### Adding a staff member to an existing restaurant

1. Owner invites via admin (M12) — or operator creates the auth user and inserts the `staff` row directly.
2. Email the new staff member their credentials. They sign in at `admin.dialtone.menu`. Role determines their landing page (owner/manager → /menu, staff → /orders).

### Updating a restaurant's tax rate

```sql
update locations
set tax_rate_bps = <new-bps>  -- 875 = 8.75%
where restaurant_id = '<restaurant-id>'
  and is_primary = true;
```

Effective on the next order. No deploy needed — `finalize_voice_order` reads the rate live per call. Any in-flight call uses the rate snapshot from when it started; complete the in-flight call before changing rates if precision matters.

### Updating a restaurant's hours

Owner edits via admin → Hours page. No deploy. Change is live on the next call.

If hours are wrong DURING a call (e.g. agent says "we're open until 10" when the restaurant just changed to 9), it's an in-flight prompt context issue — the caller will get stale info but no order will be placed against wrong hours. Fix in admin; next call sees the update.

### Marking a menu item 86'd

Owner edits via admin → Menu page → toggle `is_available=false`. The agent's `vapi_get_menu` tool excludes unavailable items on the next call. In-flight calls already in the modifier-selection step use the snapshot they pulled.

### Disabling reservations temporarily

```sql
update reservation_rules
set reservations_enabled = false
where restaurant_id = '<restaurant-id>';
```

Effective on the next call's `vapi_call_start` (the prompt-context loader reads it live). Existing confirmed reservations are NOT cancelled.

### Pausing the reservation reminder cron

```sql
update cron.job set active = false where jobname = 'dispatch_reservation_reminders';
```

Re-enable with `active = true`. Pause is useful during maintenance windows. While paused, reservations within the reminder window won't get SMS — they'll catch up on the next tick after re-enable.

### Force-completing an order stuck in `pending_payment`

If Stripe Checkout completes but the webhook didn't fire (or arrived in the wrong env — see lessons-learned in the checklist), the order can be flipped manually:

```sql
update orders
set status = 'paid', paid_at = now()
where id = '<order-id>' and status = 'pending_payment';

insert into payment_events (order_id, kind, stripe_event_id, stripe_event_type, amount_cents, raw_payload)
values ('<order-id>', 'manual_override', null, 'manual_override', <amount>, '{"reason":"webhook missed", "operator":"<your-name>"}'::jsonb);
```

**Always log a `payment_events` row** so the audit trail is complete. After the manual flip, fix the webhook (probably env-mismatch — see [Stripe webhook signature failing](#stripe-webhook-signature-failing-or-events-not-arriving)).

### Refund a paid order

DialTone does not auto-refund. Process refunds in the Stripe dashboard against the connected account's payment, then reflect in DialTone:

```sql
update orders
set status = 'cancelled', cancelled_at = now()
where id = '<order-id>' and status in ('paid','preparing');
```

If the kitchen has already started preparing, document the refund decision in `orders.notes` and notify the kitchen out-of-band.

---

## Deployment + rollback

> ⚠️ **Migration gap — manual `db push` required after merging a PR with a new migration.** The `deploy.yml` workflow ships admin + kitchen + Edge Functions but does **not** run `pnpm supabase db push --linked`. This bit M10 (PR #14): migration `0012_m10_knowledge_rpcs.sql` was merged + Edge Functions deployed, but the new `knowledge_replace_chunks` and `knowledge_lookup` RPCs never landed in cloud — so `vapi_lookup_knowledge` would have failed, and `knowledge_reindex` returned a generic 500 (the OpenAI embed succeeded, then the RPC call hit "function does not exist"). After merging any PR that adds a file under `supabase/migrations/`, run `pnpm supabase db push --linked` against the cloud project before declaring the deploy done. Verify with `select proname from pg_proc where proname = '<new-function-name>';` in Supabase SQL editor. Tracked as a follow-up in AGENTS.md to automate (with a manual-confirm gate) in M12 or M13.

### Standard deploy (push to main)

The default flow: merge a PR to `main`, then GitHub Actions runs CI; on green, the `deploy.yml` workflow triggers automatically and deploys admin + kitchen + Edge Functions.

Verify success:
- GitHub → Actions → most recent `Deploy` run → all three jobs green.
- `https://admin.dialtone.menu` shows new build (hard refresh; check the bundle hash if needed).
- Sentry → Releases — new release tagged with the commit SHA.
- **If the merged PR contained a migration**, `pnpm supabase db push --linked` from a maintainer's machine. The deploy workflow does not do this.

### Manual deploy

```bash
pnpm deploy:admin       # admin only
pnpm deploy:kitchen     # kitchen only
pnpm deploy:fns         # Edge Functions only
pnpm deploy:all         # all three
```

Requires `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REF`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` in the local shell.

### Rolling back the admin or kitchen app

Cloudflare Workers retain previous deployments. To roll back:

1. Cloudflare dashboard → Workers & Pages → `dialtone-admin` (or `dialtone-kitchen`) → Deployments.
2. Find the last known-good deployment.
3. Click "Rollback to this deployment".

Live traffic flips within 30 s. Capture the bad commit SHA, open an incident issue, fix forward.

### Rolling back Edge Functions

Edge Functions don't keep historical deployments — there's no UI rollback button. Two options:

**Option A — git-revert and redeploy (preferred):**
```bash
git revert <bad-sha>
git push origin main
# CI runs, deploy.yml fires, functions roll back.
```

**Option B — emergency manual deploy of the prior commit:**
```bash
git checkout <last-good-sha>
pnpm deploy:fns
git checkout main  # restore working state locally
```

Verify via `curl` against the affected function endpoint.

### Rolling back a database migration

**Prefer forward fixes.** If a migration is wrong:

1. Write a new migration that compensates (drop the bad index, alter the wrong column type, etc.).
2. Apply via `pnpm supabase db push --linked`.

**Only if the migration is destructive AND you need to roll back data:** use Supabase Point-in-Time Recovery via the dashboard. PITR restores the entire database to a point before the migration ran. Coordinate with all operators — PITR is downtime + data loss for any work after the restore point.

---

## Secrets rotation

Rotate any secret quarterly (every 90 days) at minimum; immediately after any suspected compromise.

### Stripe — rotate `STRIPE_SECRET_KEY`

1. Stripe dashboard → Developers → API keys → Roll the secret key. Stripe gives a 24-h overlap window where both old and new keys work.
2. Update Supabase secret:
   ```bash
   pnpm supabase secrets set STRIPE_SECRET_KEY=sk_live_NEW...
   ```
3. Redeploy functions:
   ```bash
   pnpm deploy:fns
   ```
4. Confirm by triggering a card order; check the `Stripe-Account` header on the resulting Checkout Session in Stripe.
5. Within the 24-h window, fully revoke the old key in the Stripe dashboard.

### Stripe — rotate `STRIPE_WEBHOOK_SECRET`

1. Stripe dashboard → Developers → Webhooks → click your endpoint → "Roll signing secret". Stripe gives a brief overlap window.
2. Update Supabase secret + redeploy (same flow as above).
3. Send a test event from the Stripe dashboard. Confirm `payment_events` records the test event id.
4. Revoke the old signing secret.

### Telnyx — rotate `TELNYX_API_KEY`

1. Mission Control → Account → API Keys → create a new key.
2. Set as Supabase secret + redeploy.
3. Trigger any SMS-emitting flow (e.g. admin-create card order). Confirm SMS arrives.
4. Delete the old key in Mission Control.

### OpenAI — rotate `OPENAI_API_KEY`

1. OpenAI dashboard → API keys → create a new key. Tag it for rotation.
2. Set as Supabase secret + redeploy.
3. Trigger a knowledge reindex from admin. Confirm `index_status='ready'` and a chunk count > 0.
4. Revoke the old key.

### Cloudflare — rotate `CLOUDFLARE_API_TOKEN`

1. Cloudflare dashboard → My Profile → API Tokens → roll the token.
2. Update GitHub Actions secret (repo → Settings → Secrets and variables → Actions).
3. Trigger a manual `Deploy` run to verify.
4. Revoke the old token.

### Supabase — rotate `SUPABASE_ACCESS_TOKEN`

1. Supabase dashboard → Account → Access Tokens → revoke + recreate.
2. Update GitHub Actions secret.
3. Trigger a manual `Deploy` run.

### Database password

Rotate via Supabase dashboard → Project Settings → Database → "Reset database password". Note: this disconnects all open sessions — schedule for a maintenance window. Update `pnpm supabase db push` if you have it cached anywhere.

---

## Database operations

### Connect to the cloud database

For ad-hoc queries:

```bash
pnpm supabase db remote commit  # syncs local migrations against cloud
psql "postgres://postgres:<db-password>@db.klzznfagrtormretqsgb.supabase.co:5432/postgres"
```

Or use Supabase Studio's SQL editor for one-off queries.

### Apply a migration

```bash
# Always test locally first
pnpm db:reset     # local
# Then push
pnpm supabase db push --linked
```

Migrations should be **forward-only**. Don't edit a committed migration; write a new one.

### Common queries

**Find a customer's recent orders by phone:**
```sql
select id, status, total_cents, created_at
from orders
where customer_phone = '+1...'
order by created_at desc
limit 20;
```

**Find all in-flight voice calls:**
```sql
select vapi_call_id, started_at, ended_at, ended_reason, customer_phone
from voice_calls
where ended_at is null
   or ended_at > now() - interval '5 minutes'
order by started_at desc;
```

**Find orders stuck in `pending_payment` > 30 minutes:**
```sql
select id, customer_phone, total_cents, created_at, stripe_payment_url
from orders
where status = 'pending_payment'
  and created_at < now() - interval '30 minutes'
order by created_at desc;
```

**Find SMS dispatch failures:**
```sql
select id, to_number, purpose, twilio_status, error_message, created_at
from sms_messages
where twilio_status = 'failed'
  and created_at > now() - interval '24 hours'
order by created_at desc;
```

**Find KB sources stuck in `indexing`:**
```sql
select id, title, category, indexed_at, updated_at
from knowledge_sources
where index_status = 'indexing'
  and updated_at < now() - interval '5 minutes'
order by updated_at;
```

These shouldn't exist — `knowledge_reindex` flips to `ready` or `error` synchronously. If you find one, the Edge Function probably crashed mid-reindex; manually flip to `pending` and retrigger from admin.

### Backup recovery

Supabase PITR is enabled. Recovery procedure:

1. Open a Supabase support ticket OR use the dashboard's Backups page.
2. Specify the target restore point (UTC timestamp).
3. Supabase restores to a new database; you redirect traffic to it OR copy specific rows back to the live db.
4. **Document everything.** PITR is a last-resort tool; treat any use as a postmortem-worthy event.

---

## Monitoring + alerts

### What to watch

| Signal | Where | Threshold |
|---|---|---|
| Edge Function 5xx rate | Supabase dashboard → Edge Functions → Logs | >1% over 5 min → page |
| Sentry error rate | Sentry dashboard | Any new unique error → alert |
| Stripe webhook delivery success | Stripe dashboard → Webhooks | <99% over 1 h → investigate |
| `sms_messages.twilio_status='failed'` count | Daily SQL query | > 5 / day → investigate |
| Orders stuck in `pending_payment` > 30 min | SQL alert | Any non-zero → investigate |
| Realtime channel disconnects | Cloudflare + Supabase dashboards | Sustained → page |
| pg_cron job failures | `cron.job_run_details` | Any `failed` row → investigate |
| Cloudflare Worker error rate | dashboard → Workers → Metrics | > 1% → investigate |
| OpenAI API errors (during reindex) | Supabase Edge logs | Sustained 429 → check usage cap |
| TLS cert expiry (`admin.dialtone.menu`) | Cloudflare dashboard | < 30 days → renew is automatic but verify |

### Alert channels (M12 will operationalize)

Right now, alerts go to founder email + Sentry inbox. M12 will wire Sentry → Slack and add PagerDuty-equivalent pager rotation for the on-call.

### What to log + retain

- **Vapi call recordings:** retained per Vapi's settings. Verify the retention window covers any active dispute.
- **`voice_calls.transcript`:** retained indefinitely in DB.
- **`sms_messages`:** indefinite.
- **`payment_events`:** indefinite (audit trail).
- **Edge Function logs:** Supabase retains 7 days by default. For longer retention, set up log forwarding to a sink (Logflare or similar).

---

## Incident playbooks

Each playbook starts with the **symptom** (what an operator notices), then **diagnose** (where to look first), then **resolve** (action sequence). Always **document** the incident in `developer/developer-journal.md` afterward, even if the resolution was trivial — patterns emerge over time.

### Stripe webhook signature failing or events not arriving

**Symptom:** Orders stay in `pending_payment` after customer pays. Stripe dashboard shows `pending_webhooks: 0` on completed Checkout Sessions OR webhook delivery shows 401 errors.

**Diagnose:**

1. Stripe dashboard → Developers → Webhooks → your endpoint → recent deliveries.
2. Check the URL bar — are you in **live mode**, **test mode**, or a **Workbench Sandbox**? (See checklist's "Lessons learned" — Stripe has three parallel envs.)
3. Compare the env of the webhook to the env of the `STRIPE_SECRET_KEY` you have set in Supabase.

**Resolve:**

- **If env mismatch:** the webhook is in env A, key is in env B. Re-create the webhook in the env that matches the key. Use Stripe Workbench Shell — it runs in whatever env the URL bar is in:

  ```bash
  stripe webhook_endpoints create \
    --url "https://klzznfagrtormretqsgb.supabase.co/functions/v1/stripe_webhook" \
    --enabled-events "checkout.session.completed" \
    --enabled-events "checkout.session.expired" \
    --enabled-events "payment_intent.payment_failed"
  ```

  Capture the new signing secret. Update `STRIPE_WEBHOOK_SECRET` in Supabase + redeploy functions.

- **If signature failing (401):** the function got the request but `STRIPE_WEBHOOK_SECRET` doesn't match Stripe's signing secret. Roll the signing secret in Stripe (or read the existing one), update Supabase secret, redeploy.

- **For orders that already paid but didn't flip:** [force-complete the order](#force-completing-an-order-stuck-in-pending_payment), then re-deliver missed events from the Stripe dashboard so `payment_events` rows get written.

### Telnyx 10DLC campaign suspended

**Symptom:** SMS to customers stops arriving. Telnyx Mission Control → Messaging → 10DLC → Campaigns shows status `Suspended` or `Pending Review`.

**Diagnose:**

1. Mission Control → 10DLC → Campaigns → click the suspended campaign → review notes.
2. Common causes: opt-out rate too high, sample messages don't match the registered use case, brand verification expired.

**Resolve:**

- Address the cited issue (update the registered use case + sample messages, or fix opt-out handling).
- Resubmit. Carrier review takes 1–2 weeks.
- **In the meantime:** Telnyx allows direct sends via `from=<DID>` to *verified* destinations only. Update `TELNYX_MESSAGING_PROFILE_ID` to empty in Supabase secrets (the helper falls back to `TELNYX_FROM_NUMBER`), but recognize this is for internal-test traffic only — do not use for real customers without 10DLC.

### Telnyx API outage

**Symptom:** SMS dispatch fails. `sms_messages.twilio_status='failed'` rows accumulating with `error_message` mentioning Telnyx.

**Diagnose:** Check Telnyx status page and Mission Control → Reporting.

**Resolve:**

- Telnyx-side: wait. The system is designed to degrade gracefully — calls still complete, orders still finalize, only the SMS leg breaks. Customers paid via the voice agent will see no payment link until Telnyx is back; voice agent reads back the order and ends call gracefully.
- After recovery, retry failed SMS via SQL (admin tool TBD; for now manual):
  ```sql
  -- find failed sends from the outage window
  select id, to_number, body, purpose, order_id
  from sms_messages
  where twilio_status='failed' and created_at > '<outage-start>';
  ```
  Manually invoke the appropriate Edge Function with the same payload OR have the admin "Resend payment link" button (M12) handle this.

### Vapi outage / agent unresponsive

**Symptom:** Inbound calls to the DID either ring forever, get no greeting, or fail with audio dropouts. Vapi dashboard shows errors.

**Diagnose:**

1. Vapi dashboard → call logs. Filter for the affected restaurant's assistant.
2. Check Telnyx Mission Control → Voice → Calls. The call should reach Telnyx; if it doesn't, the issue is upstream (carrier).
3. If Telnyx receives but Vapi doesn't process: confirm Vapi assistant's `serverUrl` still points at the cloud `vapi_call_start` URL.

**Resolve:**

- **If Vapi-side:** wait for Vapi to recover. Optionally update Telnyx SIP routing to a fallback (voicemail / "we're experiencing technical difficulties — please call back" message). Vapi's status page will indicate ETAs.
- **If `serverUrl` misconfigured:** update in the Vapi dashboard. Test by placing a call.
- **If Edge Function returning 5xx to Vapi:** check Supabase Edge Function logs. See [Supabase Edge runtime crash](#supabase-edge-runtime-crash) below.

### Supabase Edge runtime crash

**Symptom:** Calls hit `vapi_call_start` and get 5xx; admin/kitchen apps get 5xx on Edge Function calls. Supabase dashboard → Edge Functions shows error spikes.

**Diagnose:** Supabase Edge Function logs. Look for `Bus error (core dumped)` or specific function errors.

**Resolve:**

- **Transient:** sometimes the Supabase edge runtime container crashes (one was observed during M10 CI on 2026-05-04). Retry the affected operation after 1–2 minutes.
- **Persistent:** open a Supabase support ticket. Provide function logs + project ref. Meanwhile, declare an incident — voice agent and admin SMS flows are degraded until the runtime recovers.

### Supabase database outage

**Symptom:** Everything fails — admin can't load, kitchen Realtime drops, voice agent hits 5xx on every tool call.

**Diagnose:** Supabase status page (`https://status.supabase.com`) and dashboard. If the project itself shows "Paused" or "Degraded", confirm via support.

**Resolve:**

- Supabase-side: wait. There's no failover for a single-project Supabase outage in v1 (M13 will design this). Communicate to active restaurants out-of-band ("calls aren't being processed; we're working on it").
- After recovery, check for orphaned `voice_calls` (calls that started but never inserted an order row) and clean up if needed.

### Cloudflare Workers outage

**Symptom:** `admin.dialtone.menu` and/or `kitchen.dialtone.menu` 5xx. Cloudflare status page shows incidents.

**Diagnose:** Cloudflare dashboard → Workers analytics; status page.

**Resolve:**

- Cloudflare-side: wait. Voice + Stripe webhook + kitchen Realtime channels run on Supabase, not Cloudflare, so the *core operating loop continues*. Only the operator-facing UIs are down.
- If the outage is a bad deploy: roll back the Worker (see [Rolling back the admin or kitchen app](#rolling-back-the-admin-or-kitchen-app)).

### OpenAI outage / KB retrieval failing

**Symptom:** Voice agent says "I don't have that information" for KB questions where it should have a chunk; admin reindex fails with timeouts.

**Diagnose:** OpenAI status page; Supabase Edge logs for `vapi_lookup_knowledge` and `knowledge_reindex` errors mentioning OpenAI.

**Resolve:**

- OpenAI-side: wait. **Critical safety property:** the agent should NOT fall back to pretrained knowledge when retrieval fails — it should say "I don't have that information." Verify by spot-call during the outage; if the agent improvises, that's a ship-blocker bug.
- After recovery, no reindex needed — retrieval will work on the next call. Sources still in `index_status='error'` from failed mid-outage reindexes need a manual retrigger from admin.

### Kitchen tablet — Realtime not pushing new orders

**Symptom:** Operator says paid orders aren't appearing. Tablet shows "Live" badge but no new orders.

**Diagnose:**

1. Confirm orders ARE flipping to paid (admin → Orders, filter status=paid).
2. On the tablet, hard refresh.
3. Check Supabase Realtime publication: `select * from pg_publication_tables where pubname='supabase_realtime' and tablename='orders';` — should return one row.

**Resolve:**

- **Tablet-side:** hard refresh forces a re-fetch + re-subscribe. Most "Realtime not working" reports are stale tablets.
- **Server-side:** if the publication is missing the `orders` table, re-apply migration 0002 or run `alter publication supabase_realtime add table orders;`. Investigate root cause.
- **Sustained issue:** check Cloudflare WebSocket support; some captive-portal Wi-Fi blocks WebSockets. Use cellular as a fallback.

### Reservation reminder cron not firing

**Symptom:** Confirmed reservations within the reminder window aren't getting reminder SMS.

**Diagnose:**

1. `select * from cron.job where jobname = 'dispatch_reservation_reminders';` — confirm `active=true`.
2. `select * from cron.job_run_details where jobname = 'dispatch_reservation_reminders' order by start_time desc limit 10;` — recent run statuses.
3. Confirm `app.functions_url` and `app.service_role_key` GUCs are set: `show app.functions_url; show app.service_role_key;` (the latter will show as redacted).

**Resolve:**

- **If cron is paused:** `update cron.job set active=true where jobname='dispatch_reservation_reminders';`
- **If GUCs missing or wrong:**
  ```sql
  alter database postgres set app.functions_url = 'https://klzznfagrtormretqsgb.supabase.co/functions/v1';
  alter database postgres set app.service_role_key = '<service-role-jwt>';
  ```
  Then re-apply migration `0011_m9_reminder_loop.sql` so the schedule body picks up the new GUC values.
- **If cron runs but Edge Function 401s:** `app.service_role_key` doesn't match the actual service-role JWT. Re-set the GUC.

### Concurrent operator wrote conflicting state

**Symptom:** Two operators report different states on the same order/reservation.

**Diagnose:** The system uses optimistic concurrency (kitchen advance, reservation status transitions). Conflicts surface to the loser as a toast and a refetch — but if the toast is missed, an operator may see stale state.

**Resolve:** Hard refresh on both tablets. Source of truth is the DB. If the conflict is data corruption (rare), check `orders` / `reservations` history:

```sql
-- audit trail via Realtime + payment events for orders
select * from payment_events where order_id = '<id>' order by created_at;

-- there is no per-row history table for reservations in v1; rely on
-- updated_at + Sentry breadcrumbs from the apps.
```

### Voice agent cost spike

**Symptom:** Vapi or OpenAI bill spikes unexpectedly.

**Diagnose:**

1. Vapi dashboard → Usage. Look for unusually long calls.
2. OpenAI dashboard → Usage. Look for embedding spikes (could indicate a stuck reindex loop).
3. Query `voice_calls.duration_seconds` — flag calls > 10 minutes.

**Resolve:**

- Long calls are usually the agent failing to terminate (caller hung up, agent kept "listening"). Check Vapi end-of-call timeouts.
- Reindex loops: a knowledge_sources row stuck in `indexing` could trigger repeated reindex from admin polling. Manually flip to `pending` and stop the polling.

---

## Escalation

For incidents the operator can't resolve in 15 min, escalate.

| Issue | Escalate to | How |
|---|---|---|
| Supabase project itself broken | Supabase support | Dashboard → Support → New ticket; mark as "Production" |
| Stripe Connect / payouts broken | Stripe support | dashboard.stripe.com → Help → Contact support |
| Telnyx 10DLC suspended | Telnyx support | Mission Control → Support |
| Vapi assistant misbehaving | Vapi support | dashboard.vapi.ai → Support |
| Cloudflare Workers outage | Cloudflare status + support | status.cloudflare.com first; ticket if local |
| OpenAI API outage | wait — no SLA worth escalating | status.openai.com |
| Customer-impacting outage > 15 min | Notify affected restaurants | per the customer-comms protocol (TBD M13) |
| Suspected security incident | Lock down + investigate | rotate ALL secrets immediately, revoke staff sessions, capture logs, file with the relevant data-protection authority if PII exposed |

After any P0/P1 incident, write a postmortem in `developer/developer-journal.md` with:
- Timeline (UTC)
- Root cause
- What worked
- What didn't
- Action items (link to GitHub issues)

---

## Living document

Update this runbook every time:
- A new failure mode is observed in production.
- A vendor adds a new dashboard URL or rotates a credential format.
- A common operational task changes (new admin UI, new SQL).
- An incident reveals a gap in the playbooks.

Treat the runbook as code — propose changes via PR with the same review rigor as application code.
