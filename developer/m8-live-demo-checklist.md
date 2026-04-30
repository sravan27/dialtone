# DialTone — M8 Live Demo Checklist

All code for M8 is complete and tested against the local mock stack. This document covers the remaining operational steps to run the live end-to-end demo against real vendor accounts.

The steps below are sequential but many of the vendor account tasks (Stripe, Twilio, Vapi) can be done in parallel. The A2P 10DLC registration (step 6) has the longest lead time — start it first.

---

## Prerequisites

- Repo is on `chore/end-to-end` (or merged to `main`) and `pnpm ci:fast` is green
- Access to: Supabase dashboard, Cloudflare dashboard, GitHub repository settings, Stripe dashboard, Twilio console, Vapi dashboard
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
  STRIPE_SECRET_KEY=sk_test_... \
  STRIPE_WEBHOOK_SECRET=whsec_placeholder \
  TWILIO_ACCOUNT_SID=AC... \
  TWILIO_AUTH_TOKEN=... \
  TWILIO_PHONE_NUMBER=+1...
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

## 9. Provision Twilio phone number + A2P 10DLC

**Start this step as early as possible — A2P approval takes 1–3 weeks.**

In the Twilio console:

1. **Buy a phone number** — US long code (10DLC) with Voice and SMS capabilities. Set it as the `TWILIO_PHONE_NUMBER` secret (step 3 above).
2. **Register A2P 10DLC brand** — Twilio console → Messaging → Regulatory Compliance → US A2P 10DLC → Register Brand. Fill in the business details for DialTone.
3. **Register a campaign** — after brand approval, create a campaign with use case "Mixed" or "Notifications". Link the phone number to the campaign.
4. **Configure Voice webhook** — in the Twilio console, set the phone number's incoming call webhook to the Vapi number (configured in step 10).

For the demo before A2P approval, a Twilio trial number can send SMS to verified caller IDs only. This is sufficient for an internal demo; real customer SMS requires A2P approval.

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
5. Assign the Twilio phone number to the assistant under **Phone Numbers**.

Update the `restaurants` row with the Vapi phone number:

```sql
update restaurants
set phone_number = '+1...'  -- the Twilio number assigned to the Vapi assistant
where slug = 'suis-sushi';
```

---

## 11. Run the demo

With everything wired, run the full path:

1. Call the Twilio number from a real phone.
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

- [ ] Cloud Supabase project provisioned; all 6 migrations applied; seed data present
- [ ] All Edge Function secrets set (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TWILIO_*`)
- [ ] GitHub Actions secrets set (6 values)
- [ ] `deploy.yml` workflow ran green; admin + kitchen + Edge Functions all deployed
- [ ] `admin.dialtone.menu` and `kitchen.dialtone.menu` load over HTTPS with valid TLS
- [ ] Stripe webhook registered; `STRIPE_WEBHOOK_SECRET` updated and functions re-deployed
- [ ] Stripe Connect platform account active; Sui's Sushi connected account wired
- [ ] Twilio phone number provisioned; A2P 10DLC registration submitted
- [ ] Vapi assistant created; all tool webhooks pointing to cloud Edge Function URLs; phone number assigned
- [ ] Full demo path executed end-to-end (voice → order → SMS → Stripe payment → kitchen board)
- [ ] All three failure modes validated (abandoned, declined, replay)
