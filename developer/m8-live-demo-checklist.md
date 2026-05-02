# DialTone — M8 Live Demo Checklist

All code for M8 is complete and tested against the local mock stack. This document covers the remaining operational steps to run the live end-to-end demo against real vendor accounts.

The steps below are sequential but many of the vendor account tasks (Stripe, Telnyx, Vapi) can be done in parallel. Telnyx 10DLC campaign registration (step 9) is the longest lead time — start it first.

---

## Prerequisites

- Repo is on `chore/end-to-end` (or merged to `main`) and `pnpm ci:fast` is green
- Access to: Supabase dashboard, Cloudflare dashboard, GitHub repository settings, Stripe dashboard, Telnyx mission control, Vapi dashboard
- `pnpm supabase` CLI available (`pnpm supabase --version` should print `2.x`)

---

## 1. Provision the cloud Supabase project

In the Supabase dashboard:

1. Create a new project — recommended name: `dialtone-prod` (or `dialtone-dev` if a staging environment is desired first).
2. Choose a region close to your target users. US East or US West is appropriate for a US-based restaurant product.
3. Set a strong database password and store it in a password manager.
4. Wait for provisioning to complete (~2 min).

Capture from **Project Settings → General**:
- Project reference (`abcdefghijklmno` format)

Capture from **Project Settings → API**:
- Project URL (`https://<ref>.supabase.co`)
- `anon` public key (safe for frontends)
- `service_role` key (never expose client-side; used by Edge Functions automatically)

Link the repo:

```bash
pnpm supabase link --project-ref <ref>
```

Apply all migrations to the cloud project:

```bash
pnpm supabase db push
```

This runs all six migrations in order:
- `0001_initial.sql` — full schema, enums, RLS, triggers, pgvector
- `0002_realtime.sql` — Realtime publications for orders + reservations
- `0003_…` through `0006_m7_payments.sql` — tax, voice finalize function, M7 payment schema

Verify in the Supabase dashboard → Table Editor that tables are present and RLS is enabled.

---

## 2. Seed the cloud project

Option A — apply the dev seed (Sui's Sushi + Rival Ramen demo data):

```bash
pnpm supabase db reset --linked
```

> **Warning:** this wipes the database before reseeding. Only do this on a fresh project or an explicit dev/staging environment, never on a project with real customer data.

Option B — manually insert a real restaurant row and owner staff user via Supabase Studio (SQL editor or Table Editor). Use the same structure as `supabase/seed.sql` as a reference.

---

## 3. Set Edge Function secrets

Run once on the cloud project. These are never committed to the repo or injected via CI.

```bash
pnpm supabase secrets set \
  STRIPE_SECRET_KEY=sk_live_... \
  STRIPE_WEBHOOK_SECRET=whsec_placeholder \
  TELNYX_API_KEY=KEY... \
  TELNYX_FROM_NUMBER=+16296001047
# Add TELNYX_MESSAGING_PROFILE_ID once the 10DLC campaign is approved
# and a profile is registered — it will take precedence over TELNYX_FROM_NUMBER.
```

`STRIPE_WEBHOOK_SECRET` is a placeholder until step 7 (Stripe webhook registration). Re-run `secrets set` after you have the real value.

Verify secrets are set:

```bash
pnpm supabase secrets list
```

---

## 4. Set GitHub Actions secrets

In the GitHub repository → **Settings → Secrets and variables → Actions → New repository secret**, add:

| Secret name | Where to find it |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare dashboard → My Profile → API Tokens → Create Token (use the "Edit Cloudflare Workers" template, scope to `dialtone.menu` zone) |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard → right sidebar on any Workers page |
| `VITE_SUPABASE_URL` | Supabase dashboard → Project Settings → API → Project URL |
| `VITE_SUPABASE_ANON_KEY` | Supabase dashboard → Project Settings → API → `anon` key |
| `SUPABASE_ACCESS_TOKEN` | Supabase dashboard → Account → Access Tokens → Generate new token |
| `SUPABASE_PROJECT_REF` | Supabase dashboard → Project Settings → General → Reference ID |

---

## 5. Run the first deploy

Trigger the deploy workflow manually in GitHub → **Actions → Deploy → Run workflow**, target `all`.

This runs three parallel jobs:
1. **deploy-admin** — builds the admin Vite app with cloud credentials and deploys to Cloudflare Workers as `dialtone-admin`
2. **deploy-kitchen** — same for kitchen as `dialtone-kitchen`
3. **deploy-functions** — deploys all Edge Functions to the cloud Supabase project

Wait for all three jobs to go green before proceeding.

Alternatively, from the command line (requires `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the local shell environment):

```bash
pnpm deploy:all
```

---

## 6. Bind custom domains in Cloudflare Workers

In the Cloudflare dashboard → **Workers & Pages**:

1. Open the `dialtone-admin` Worker → **Settings → Domains & Routes → Add Custom Domain**.
   - Enter `admin.dialtone.menu`.
2. Open the `dialtone-kitchen` Worker → same flow.
   - Enter `kitchen.dialtone.menu`.

Cloudflare automatically provisions TLS certificates and creates the DNS records since `dialtone.menu` is already on Cloudflare DNS. Propagation takes ~1–5 minutes.

Verify: `https://admin.dialtone.menu` and `https://kitchen.dialtone.menu` should both load the sign-in screen.

---

## 7. Register the Stripe webhook

In the Stripe dashboard → **Developers → Webhooks → Add endpoint**:

- **Endpoint URL:** `https://<project-ref>.supabase.co/functions/v1/stripe_webhook`
- **Events to listen to:** select these three:
  - `checkout.session.completed`
  - `checkout.session.expired`
  - `payment_intent.payment_failed`

After saving, Stripe shows a **Signing secret** (`whsec_...`). Copy it and update the Edge Function secret:

```bash
pnpm supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
```

Re-deploy functions to pick up the new secret:

```bash
pnpm deploy:fns
```

---

## 8. Activate Stripe Connect

In the Stripe dashboard:

1. Activate the DialTone platform account (required before creating connected accounts).
2. Create a test-mode connected account for Sui's Sushi (or use an existing Stripe test account).
3. Copy the connected account ID (`acct_...`).
4. Update the `restaurants` row in the cloud Supabase project:

```sql
update restaurants
set stripe_account_id = 'acct_...', stripe_onboarding_complete = true
where slug = 'suis-sushi';
```

---

## 9. Provision Telnyx phone number + 10DLC

**Start this step as early as possible — 10DLC campaign approval is the longest pole.**

The starting DID for Sui's Sushi is `+16296001047` (already set in `supabase/seed.sql`). Telnyx account vetting (Level 2) is complete.

In Telnyx Mission Control:

1. **Confirm the DID** — the number `+16296001047` should already be assigned to the account with SMS + Voice capabilities. Set it as the `TELNYX_FROM_NUMBER` secret (step 3 above).
2. **Generate an API key** — Mission Control → Account → API Keys → Create. Set it as the `TELNYX_API_KEY` secret (step 3 above).
3. **Register a 10DLC brand** — Mission Control → Messaging → 10DLC → Brands. Submit DialTone's business details. Brand vetting takes 1–3 business days.
4. **Register a 10DLC campaign** — after brand approval, create a campaign (use case: "Mixed" or "Account Notifications"). Carrier review takes 1–2 business weeks.
5. **Create a messaging profile** — Mission Control → Messaging → Messaging Profiles → Create. Attach the campaign and the DID to the profile. Copy the profile id and set it as the `TELNYX_MESSAGING_PROFILE_ID` secret. With this set, the Edge Function uses the profile (and its 10DLC compliance) and ignores `TELNYX_FROM_NUMBER`.
6. **Wire voice routing** — create a SIP connection / outbound voice profile pointed at Vapi. Use the **IP** address Vapi documents, not `sip.telnyx.com` — Vapi returns 400 on the FQDN form. Assign the DID to the SIP connection so inbound calls hit Vapi.

For the demo before 10DLC campaign approval, the DID can send SMS to verified phone numbers only (Telnyx requires destination verification on unregistered traffic). This is sufficient for an internal demo; real customer SMS requires the campaign to be approved.

---

## 10. Create and wire the Vapi assistant

In the [Vapi dashboard](https://dashboard.vapi.ai):

1. **Create a new assistant.**
2. Set `serverUrl` to `https://<project-ref>.supabase.co/functions/v1/vapi_call_start`.
3. Add tool definitions. The canonical schemas are in `packages/shared/src/voice/tools.ts`. Configure these six tools with their respective Edge Function URLs as the `server.url`:
   - `get_menu` → `.../vapi_get_menu`
   - `add_item` → `.../vapi_add_item`
   - `remove_last_item` → `.../vapi_remove_last_item`
   - `finalize_order` → `.../vapi_finalize_order`
   - (reservation and KB tools are stubs for now — can point to `vapi_call_start` as a placeholder)
4. Set TTS to ElevenLabs (recommended voice: Rachel or similar warm/natural voice).
5. Assign the Telnyx DID (`+16296001047`) to the assistant under **Phone Numbers** (BYO carrier / SIP-trunk path; the SIP connection from step 9.6 routes inbound traffic to Vapi).

The seed already sets `restaurants.phone_number = '+16296001047'` for `suis-sushi`. If a different DID is later assigned, update with:

```sql
update restaurants
set phone_number = '+1...'  -- the Telnyx DID assigned to the Vapi assistant
where slug = 'suis-sushi';
```

---

## 11. Run the demo

With everything wired, run the full path:

1. Call the Telnyx number (`+16296001047`) from a real phone.
2. Agent greets: *"Hi, welcome to Sui's Sushi…"*
3. Order an item — e.g. *"I'd like a California Roll."*
4. Agent reads back the order and total, asks to confirm.
5. Confirm — agent says *"Perfect, you'll receive a payment link by text shortly."*
6. Receive SMS with a Stripe Checkout URL.
7. Open the link and pay with Stripe test card `4242 4242 4242 4242`, any future expiry, any CVC.
8. Stripe fires `checkout.session.completed` → Edge Function flips order to `paid`.
9. Open `kitchen.dialtone.menu` — the order appears in the **New** column in real time.
10. Tap **Preparing** — customer receives SMS: *"Your order is being prepared."*
11. Tap **Ready** — customer receives SMS: *"Your order is ready for pickup."*

---

## 12. Validate failure modes

| Scenario | How to trigger | Expected result |
|---|---|---|
| Abandoned payment | In Stripe dashboard → Checkout Sessions → find the session → Expire | `checkout.session.expired` webhook → order `status = failed` |
| Declined card | Use Stripe test card `4000 0000 0000 0002` | `payment_intent.payment_failed` webhook → order `status = failed` |
| Webhook replay | Stripe dashboard → Webhooks → your endpoint → find an event → Resend | Second delivery returns `{ idempotent: true }`; `payment_events` count stays at 1 |
| Vapi retry | Call the assistant and trigger a mid-call retry by closing and re-calling with the same scenario | Cart state preserved; `vapi_call_start` idempotency test confirms behavior |

---

## Completion criteria

All items below must be checked before M8 is marked fully complete:

- [x] Cloud Supabase project provisioned; all 6 migrations applied; seed data present (project `klzznfagrtormretqsgb`)
- [x] All Edge Function secrets set (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TELNYX_API_KEY`, `TELNYX_FROM_NUMBER`)
- [x] GitHub Actions secrets set (6 values)
- [x] `deploy.yml` workflow ran green; admin + kitchen + Edge Functions all deployed
- [x] `admin.dialtone.menu` and `kitchen.dialtone.menu` load over HTTPS with valid TLS
- [x] Stripe webhook registered; `STRIPE_WEBHOOK_SECRET` set and functions re-deployed
- [x] Stripe Connect platform account active; Sui's Sushi connected account wired (`<stripe-connected-account-id>`)
- [x] Telnyx DID `+16296001047` provisioned and Active; 10DLC brand verified (`<telnyx-tcr-brand-id>`); campaign Active (`<telnyx-tcr-campaign-id>`); messaging profile created and attached
- [ ] Vapi assistant created; all tool webhooks pointing to cloud Edge Function URLs; phone number assigned (deferred — see Path B note below)
- [x] **Path A demo** executed end-to-end: admin order → Telnyx SMS → Stripe Checkout → webhook → kitchen Realtime board update → tap-advance flow
- [ ] Full **voice** demo path (Vapi inbound call → order → SMS → kitchen) — deferred to Path B fast-follow
- [ ] All three failure modes validated (abandoned, declined, replay)

---

## Lessons learned (May 2, 2026)

Things that bit during the live deploy and aren't obvious from M7's local-stack experience. **Read this before doing the next live deploy** (e.g. when onboarding a second restaurant or spinning up a staging environment).

### Stripe environment proliferation

Modern Stripe has **three** parallel environments per account, each with its own API keys, webhooks, and event streams that do **not** cross-pollinate:

1. **Live mode** — real money, accessed via `dashboard.stripe.com/dashboard`
2. **Legacy test mode** — accessed via `dashboard.stripe.com/test/...` URLs
3. **Sandboxes** — accessed via Workbench, isolated workspaces (each with its own keys)

If your `STRIPE_SECRET_KEY` is from one env and your webhook is in another, events fire in the key's env and never reach the webhook — **silently**, with `pending_webhooks: 0` on the events. Symptom: payments succeed in Stripe Checkout but the order stays at `pending_payment` forever.

**Resolution pattern that worked:** register the webhook **via Stripe Workbench Shell** instead of the dashboard UI. The Shell's CLI runs in whatever env you're currently viewing — guarantees env match. Run:

```bash
stripe webhook_endpoints create \
  --url "https://<project-ref>.supabase.co/functions/v1/stripe_webhook" \
  --enabled-events "checkout.session.completed" \
  --enabled-events "checkout.session.expired" \
  --enabled-events "payment_intent.payment_failed"
```

Stripe returns the new webhook with its signing secret in the response. That signing secret pairs with the keys in the same Workbench env.

### CORS preflight on browser-called Edge Functions

M6 designed `_shared/http.ts` for Vapi-only server-to-server traffic and explicitly omitted CORS handling. M7 added `admin_create_manual_order` which is called from the admin SPA — browsers send a CORS preflight OPTIONS that the function didn't answer, blocking the actual POST. Symptom: admin "Create & send SMS link" button never returns; Edge Function logs show no invocation.

**Resolution:** added `corsHeaders` + `handlePreflight()` in `_shared/http.ts`; `admin_create_manual_order` calls `handlePreflight(req)` before any other logic. Future browser-callable Edge Functions need the same call.

### Auth init bootstrap

Both apps relied on `onAuthStateChange` firing `INITIAL_SESSION` on mount to flip the loading state. In some browser/SDK combinations a restored session never fires the event, leaving the spinner stuck forever after a refresh. Symptom: `admin.dialtone.menu` and `kitchen.dialtone.menu` showed "Loading..." indefinitely after a page refresh, despite all REST + WebSocket requests returning 200.

**Resolution (PR #1):** bootstrap the session from `supabase.auth.getSession()` synchronously on mount; subscribe to `onAuthStateChange` for subsequent events but early-return on `INITIAL_SESSION` so we don't double-fire DB queries. Pattern lives in `apps/admin/src/lib/auth-context.tsx` and `apps/kitchen/src/app.tsx`.

### Stripe Checkout success_url 404

`admin_create_manual_order` builds `success_url = ${DIALTONE_PUBLIC_BASE_URL}/orders/${orderId}/paid`. Default `DIALTONE_PUBLIC_BASE_URL` is `https://dialtone.menu` — the **marketing site**, which has no `/orders/...` route. Symptom: customer pays successfully, then lands on the marketing site's 404 page. The order still flips to `paid` (webhook is independent), but the customer-facing experience is broken.

**Open issue.** Two options for the fix:

- Set `DIALTONE_PUBLIC_BASE_URL=https://admin.dialtone.menu` and add a `/orders/:id/paid` route to the admin app showing a "thank you" view. Simplest and uses an existing app.
- Add a `/orders/:id/paid` route to the marketing site (sibling `dialtone_menu/` repo). Better customer UX but needs cross-repo coordination.

Either way, set `DIALTONE_PUBLIC_BASE_URL` in cloud Supabase secrets and ship the matching route. **Do not ship to a real customer with the 404 redirect in place.**

### Vapi voice integration deferred (Path B)

`vapi_call_start` returns its own JSON shape `{ status, prompt, tools, first_message, context }` that does **not** match Vapi's expected `assistant-request` response format `{ assistant: {...} }`. Additionally, Vapi sends multiple lifecycle event types (`call-start`, `end-of-call-report`, `function-call`, `status-update`) to a single server URL — our function only handles `call-start`-shaped requests.

The 60 integration tests pass against our own request/response shape, not Vapi's. **The Vapi/Telnyx voice path was never live-tested.**

For the M8 demo, voice was deferred ("Path A": admin manual order flow proves the same end-to-end plumbing minus the voice front-end). Path B is real engineering work — rewrite `vapi_call_start` to return Vapi-compliant assistant-request responses, add `message.type` dispatch for end-of-call, update integration tests against Vapi's actual webhook contract. Estimated 4–6 hours of focused work.
