# M8 — End-to-end demo

**Milestone:** M8
**Branch:** chore/end-to-end
**Status:** Complete — Path A and Path B validated/landed; M8 closed May 3, 2026

## Summary

Deliver the deployment infrastructure for the full production stack and validate the complete ordering path end-to-end: inbound voice call → voice agent takes order → Stripe Checkout Session created → SMS payment link sent → customer pays → webhook flips order to `paid` → order appears on kitchen board in real time.

M7 delivered all the business logic running against mock Stripe + SMS provider. The SMS provider was swapped from Twilio to Telnyx on May 1, 2026. M8 wires it to live vendor accounts, deploys the frontend apps and Edge Functions to production, and validates the path under realistic conditions.

## Changes

### Deployment infrastructure
- `apps/admin/wrangler.toml` — Cloudflare Workers with Static Assets; `not_found_handling = "single-page-application"` for React Router; `production` + `preview` environments
- `apps/kitchen/wrangler.toml` — identical structure for the kitchen tablet Worker
- `wrangler` added as workspace dev dependency (`4.83.0`)
- Root `package.json` — `deploy:admin`, `deploy:kitchen`, `deploy:fns`, `deploy:all` scripts

### CI/CD
- `.github/workflows/deploy.yml` — deploy workflow triggered on `workflow_dispatch` (manual, with `target` selector for `all/admin/kitchen/functions`) and automatically on successful CI runs on `main`. Three parallel jobs: `deploy-admin`, `deploy-kitchen`, `deploy-functions`. Vite build-time secrets (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`) injected from GitHub Actions secrets; Cloudflare and Supabase credentials injected per-job.

### Testing
- `packages/shared/test/db/payment.test.ts` — added `checkout.session.expired → failed` integration test (abandoned payment failure mode)

## Required GitHub Actions secrets

| Secret | Purpose |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Workers edit on `dialtone.menu` zone |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account |
| `VITE_SUPABASE_URL` | Cloud Supabase API URL (baked into JS bundle) |
| `VITE_SUPABASE_ANON_KEY` | Cloud Supabase anon key (safe to embed in bundle) |
| `SUPABASE_ACCESS_TOKEN` | For `supabase functions deploy` |
| `SUPABASE_PROJECT_REF` | Cloud project reference slug |

Edge Function secrets are set once in the Supabase dashboard via `supabase secrets set`, never in CI:
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TELNYX_API_KEY`, `TELNYX_FROM_NUMBER` and/or `TELNYX_MESSAGING_PROFILE_ID`

## Operational setup (one-time, human steps)

1. **Provision cloud Supabase project** — create project in Supabase dashboard, run `pnpm supabase link --project-ref <ref>`, then `pnpm supabase db push` to apply all migrations.
2. **Set Edge Function secrets** — `pnpm supabase secrets set STRIPE_SECRET_KEY=sk_live_... STRIPE_WEBHOOK_SECRET=whsec_... TELNYX_API_KEY=KEY... TELNYX_FROM_NUMBER=+16296001047`. Add `TELNYX_MESSAGING_PROFILE_ID=...` once the 10DLC campaign is approved.
3. **Stripe Connect** — activate platform account; onboard Sui's Sushi as a connected account (Stripe is vetted/live as of May 1, 2026).
4. **Telnyx** — DID `+16296001047` is provisioned; register 10DLC brand + campaign + messaging profile (campaign approval is the long lead time).
5. **Vapi assistant** — create assistant in Vapi dashboard: set `serverUrl` to `https://<project-ref>.supabase.co/functions/v1/vapi_call_start`; add tool definitions matching `packages/shared/src/voice/tools.ts`.
6. **Cloudflare custom domains** — in the Workers dashboard, bind `admin.dialtone.menu` to `dialtone-admin` and `kitchen.dialtone.menu` to `dialtone-kitchen`. Cloudflare issues TLS certs automatically since the zone is already on Cloudflare DNS.
7. **Seed cloud project** — insert a production restaurant row + owner staff user, or run `pnpm supabase db reset --linked` to apply seed data (Sui's Sushi demo).
8. **Set GitHub Actions secrets** — add all six secrets listed above to the repository's Settings > Secrets and variables > Actions.
9. **First deploy** — trigger `workflow_dispatch` on `deploy.yml`, target `all`.
10. **Stripe webhook** — register the deployed `stripe_webhook` Edge Function URL in the Stripe dashboard under Developers > Webhooks: `https://<project-ref>.supabase.co/functions/v1/stripe_webhook`. Subscribe to `checkout.session.completed`, `checkout.session.expired`, `payment_intent.payment_failed`.

## Demo script

1. Call the Telnyx number (`+16296001047`) from any phone.
2. Agent greets: "Hi, welcome to Sui's Sushi…"
3. Order a California Roll + any modifier.
4. Agent reads back the order and total, asks to confirm.
5. Confirm — agent says "Perfect, you'll receive a payment link by text shortly."
6. Receive SMS with Stripe Checkout URL.
7. Open link, use test card `4242 4242 4242 4242`, any expiry/CVC.
8. Stripe fires `checkout.session.completed` webhook → order flips to `paid`.
9. Kitchen board (open on a tablet at `kitchen.dialtone.menu`) shows the order in the **New** column in real time.
10. Tap **Preparing** → SMS to customer: "Your order is being prepared."
11. Tap **Ready** → SMS to customer: "Your order is ready for pickup."

## Failure mode validation

| Scenario | How to test | Expected result |
|---|---|---|
| Customer ignores payment link | Let Stripe Checkout Session expire (default 24h; use Stripe Dashboard to expire early) | Order flips to `failed` via `checkout.session.expired` webhook |
| Declined card | Use Stripe test card `4000 0000 0000 0002` | `payment_intent.payment_failed` → order `failed` |
| Webhook replayed | Re-send event from Stripe Dashboard | Idempotency via `payment_events.stripe_event_id` UNIQUE; second delivery returns `{ idempotent: true }` |
| Vapi retries `call_start` | Simulate with duplicate `vapi_call_id` | Cart preserved (tested in `payment.test.ts` idempotency suite) |

## Acceptance criteria

- [x] `wrangler.toml` present for both apps; `not_found_handling = "single-page-application"` set
- [x] `deploy.yml` workflow covers admin, kitchen, and Edge Functions with correct secret injection
- [x] `checkout.session.expired → failed` integration test added to `payment.test.ts`
- [x] `pnpm ci:fast` green after M8 changes
- [x] GitHub Actions secrets set in repository settings
- [x] Cloud Supabase project provisioned and linked; all migrations applied
- [x] All Edge Function secrets set via `supabase secrets set`
- [x] Admin and kitchen Workers deployed to Cloudflare; custom domains bound and TLS active
- [x] Vapi assistant created; tool webhooks pointing to cloud Edge Function URLs
- [x] Stripe webhook registered for the cloud `stripe_webhook` function URL
- [x] Full demo path executed successfully (voice → order → SMS → payment → kitchen board)
- [x] All three failure modes validated against live Stripe test account

## Post-MVP backlog (deferred to M9+)

| Item | Target milestone |
|---|---|
| Reservations via voice (check_availability, create_reservation, cancel) | M9 |
| Reservation management views in admin | M9 |
| Reservation confirmation + reminder SMS | M9 |
| Knowledge base (RAG) — owner uploads FAQ/policy, voice agent answers from it | M10 |
| Staff invite + role assignment flows (owner-only) | M11 |
| Admin Settings surface — tax rate, delivery settings, reservation rules, voice tone | M11 |
| Restaurant branding — logo, brand color, tagline | M11 |
| Order drill-down — line items, transcript, payment status | M11 |
| Order status SMS to customer when kitchen advances (Preparing / Ready) | Already wired in `vapi_call_end`; needs `restaurants.sms_status_updates` flag in M11 |
| Printer integration (Star Micronics CloudPRNT / Epson ePOS) | On request from paying customer |
| Staging / production environment separation | M12 |
| Production readiness — security audit, load testing, go-live checklist | M12 |
| Analytics dashboard (orders/day, conversion rate, avg order value) | Post-M12 |
