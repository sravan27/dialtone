# DialTone - Project Status

**Project Start:** April 17, 2026
**Last Update:** April 18, 2026
**Current Status:** M2 complete — ESLint, Vitest with 85% coverage gate, and GitHub Actions fast/full CI lanes are in place
**Milestones Complete:** 2 of 12
**Test Suite:** Workspace typecheck and production builds passing (`pnpm check`, `pnpm build`)
**Dependencies:** pnpm workspace installed and locked (`pnpm-lock.yaml` present)

---

## Milestone Summary

- Completed: PRD v1.0 authored (`docs/PRD-DialTone-2026-04-17.md`) — full product scope defined.
- Completed: Database schema designed (`developer/dialtone-schema.sql`) with schema notes (`developer/dialtone-schema-notes.md`).
- Completed: Tech stack rationale documented (`developer/dialtone-tech-stack.md`).
- Completed: Vapi agent prompt + tool contracts documented (`developer/dialtone-vapi-prompt.md`).
- Completed: Roadmap sequenced (`roadmap.md`) — MVP (M1–M8), v1.0 (M9–M11), v1.1 (M12).
- Completed: Coming-soon landing page (`index.html`).
- Completed: M1 scaffolding — pnpm workspace initialized with `apps/admin`, `apps/kitchen`, and `packages/shared`; both apps build successfully with React 19 + Vite + Tailwind baseline and Sentry initialization.
- Completed: Shared package baseline — shared Supabase browser client factory, utility helpers, and placeholder database types scaffolded for replacement with generated Supabase types in M3.
- Completed: M2 CI/CD foundation — ESLint (flat config, TypeScript + React plugins), Vitest with coverage-v8 and 85% gate, and `.github/workflows/ci.yml` with fast lane (lint + typecheck + unit) and full lane (coverage-gated) configured.

---

## Current Focus

M3 is next:


- Dev Supabase project creation and initial migration application
- Sui's Sushi seed data
- Realtime publication on `orders`, `order_items`, `order_item_modifiers`
- Replace placeholder shared database types with actual `supabase gen types` output

Also kick off parallel long-lead items immediately:
- A2P 10DLC registration (Twilio) — 1–3 week approval window
- Stripe Connect platform account
- Twilio phone number provisioned on dev account
- Vapi account + dev assistant skeleton
- Domain decision resolved (`.ai` vs `.menu` split between PRD and tech-stack doc)

## Recently Completed

- M2 CI/CD foundation delivered: `eslint.config.mjs`, `vitest.config.ts`, `packages/shared/test/shared.test.ts` (3 passing unit tests), and `.github/workflows/ci.yml` added. Both `pnpm ci:fast` and `pnpm ci:full` pass locally (Apr 18, 2026).
- M1 scaffolding delivered and verified with `pnpm check` and `pnpm build` (Apr 18, 2026).
- Root workspace config, both frontend apps, and the shared package were added to the repo (Apr 18, 2026).

---

## Roadmap Progress

Reference: `roadmap.md`

| Milestone | Description | Status | Notes |
|-----------|-------------|--------|-------|
| M1 | Scaffolding | ✅ Complete | pnpm workspace, Vite apps, Tailwind baseline, shared package, Sentry bootstrapped |
| M2 | CI/CD foundation | ✅ Complete | ESLint + Vitest (85% gate), GitHub Actions fast/full lanes |
| M3 | Supabase + seed data | ⬜ Not started | Schema migration, Sui's Sushi seed |
| M4 | Admin v0.9 | ⬜ Not started | Auth, menu CRUD, hours, manual order entry |
| M5 | Kitchen tablet v1.0 | ⬜ Not started | Kanban, Realtime, audio alert |
| M6 | Voice pipeline | ⬜ Not started | Edge Functions + Vapi, ordering-only |
| M7 | Stripe + SMS wiring | ⬜ Not started | Stripe Connect onboarding, webhooks, SMS |
| M8 | End-to-end demo | ⬜ Not started | → MVP done |
| M9 | Reservations | ⬜ Not started | Voice + admin + SMS confirmations |
| M10 | Knowledge Base (RAG) | ⬜ Not started | pgvector, embeddings, admin preview |
| M11 | Staff + polish | ⬜ Not started | Invite flow, order drill-down, error paths |
| M12 | Production readiness | ⬜ Not started | Staging/prod, security audit, first real restaurant |

---

## Known Outstanding Discrepancy

The PRD table says `Vercel` for frontend hosting and uses `dialtone.ai` subdomains; `developer/dialtone-tech-stack.md` uses Cloudflare Workers with Static Assets and `dialtone.menu` subdomains with a deliberate rationale. **Do not auto-resolve — ask which direction to align before writing any deployment config.**

---

## Source Of Truth

- Agent-facing technical context: `AGENTS.md`
- Product scope: `docs/PRD-DialTone-2026-04-17.md`
- Project status and milestones: `docs/project-status.md` (this file)
- Data model: `developer/dialtone-schema.sql`
- Schema design decisions: `developer/dialtone-schema-notes.md`
- Voice agent behavior + tool contracts: `developer/dialtone-vapi-prompt.md`
- Stack + deployment rationale: `developer/dialtone-tech-stack.md`
- Testing milestones and coverage gates: `developer/testing-action-plan.md`
- Active roadmap: `roadmap.md`
- Functional process flow diagram: `docs/functional-process-flow.md`
- Technical system architecture diagram: `docs/technical-system-architecture.md`
