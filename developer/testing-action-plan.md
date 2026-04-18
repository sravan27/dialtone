# DialTone — Testing Action Plan (Milestone-Based)

**Objective:** establish a reliable CI/CD testing program that reaches and enforces **85% test coverage** while reducing security and integration risk in production.

**Coverage target:**
- Global minimum: **85% line coverage**
- Security- and money-critical logic (RLS, payment, webhook handlers): **90%+**

---

## Quality Gates

These gates should be active in CI as milestones advance.

1. Fast lane (required on every PR): install, typecheck, lint, unit tests.
2. Full lane (required before merge to main): integration tests, contract tests, coverage report.
3. Coverage gate: fail builds if global coverage is below the milestone target.
4. Critical-path gate: fail builds when security or payment suites fail, regardless of coverage.

---

## Milestone Plan

### M2 · CI/CD Foundation

**Goal:** stand up CI/CD and a baseline test harness.

1. Create GitHub Actions workflows for fast and full lanes.
2. Add test runners for frontend packages and Edge Function runtime.
3. Add coverage collection and reporting in CI.
4. Set an initial merge gate at **70%** while suites are being established.
5. Add baseline tests for:
   - schema/input validation boundaries
   - shared utility functions
   - basic API handler happy/error paths

**Exit criteria:**
- CI runs automatically on PRs.
- Coverage report is published on each full run.
- Critical suites are wired and green.

### M3 · Supabase + Seed Data

**Goal:** validate data model behavior and tenant isolation early.

1. Add integration tests against dev/staging test databases.
2. Add RLS isolation tests for cross-tenant read/write denial.
3. Add migration smoke tests for schema bootstrapping.
4. Add seed-data validation tests for expected baseline records.
5. Generate typed DB bindings and add type-level query tests in shared package.

**Exit criteria:**
- RLS regression suite in CI.
- Migration + seed checks green.
- Shared package coverage >= 85%.

### M4 · Admin v0.9

**Goal:** stabilize admin workflows before voice and payments.

1. Add component and integration tests for auth and menu CRUD.
2. Add validation tests for form boundaries and schema errors.
3. Add route-level tests for permissions and owner-only sections.

**Exit criteria:**
- Admin package coverage >= 80%.
- Auth and menu critical flows covered.

### M5 · Kitchen Tablet v1.0

**Goal:** verify realtime reliability and order-state transitions.

1. Add realtime subscription tests (receive/update/reconnect).
2. Add state transition tests for New -> Preparing -> Ready paths.
3. Add alert-trigger tests for new order events.

**Exit criteria:**
- Kitchen package coverage >= 80%.
- Reconnect and duplicate-event handling tested.

### M6 · Voice Pipeline

**Goal:** harden Edge Function logic and tool-call contracts.

1. Add contract tests for tool schemas and response payloads.
2. Add negative tests for malformed and out-of-policy inputs.
3. Add idempotency and retry-safety tests for webhook-adjacent handlers.
4. Add deterministic tests for pricing/total calculation source of truth.

**Exit criteria:**
- Edge/domain coverage >= 90%.
- Contract suites required in CI.

### M7 · Stripe + SMS Wiring

**Goal:** protect money and notification flows.

1. Add Stripe webhook replay and idempotency tests.
2. Add Twilio delivery failure/retry behavior tests.
3. Add end-to-end status transition tests (`pending_payment` -> `paid`).
4. Raise global CI coverage gate from 70% to **85%**.

**Exit criteria:**
- Global coverage >= 85% enforced.
- Payment/SMS critical suites green.

### M8 · End-to-End Demo

**Goal:** prove full flow stability under test-gated conditions.

1. Add smoke E2E for call -> payment -> kitchen visibility path.
2. Add regression tests for core failure paths (payment fail, webhook replay, SMS fail).

**Exit criteria:**
- Full CI suite green.
- Coverage gate and critical suites green before demo recording.

### M9 · Reservations

**Goal:** ensure booking consistency and race safety.

1. Add availability and booking path integration tests.
2. Add concurrent booking conflict tests around transactional locking behavior.
3. Add cancellation and lifecycle transition tests.

**Exit criteria:**
- Reservation critical paths covered.
- Concurrency regression suite added to CI.

### M10 · Knowledge Base (RAG)

**Goal:** validate retrieval correctness and hallucination guardrails.

1. Add indexing/chunking tests and retrieval threshold tests.
2. Add no-result guardrail tests to ensure honest refusal behavior.
3. Add cross-tenant retrieval isolation tests.

**Exit criteria:**
- RAG guardrail suite required in CI.
- Retrieval and isolation behavior tested end-to-end.

### M11 · Staff + Polish

**Goal:** harden role-based behavior and regression safety.

1. Add tests for role permissions and invitation workflows.
2. Add cross-feature regression pack for orders, reservations, KB, and notifications.

**Exit criteria:**
- Permission regressions blocked by CI.
- Regression pack included in full lane.

### M12 · Production Readiness

**Goal:** final readiness verification before first live restaurant onboarding.

1. Run full suite in staging with production-like configuration.
2. Add load/concurrency validation for order and reservation hotspots.
3. Add release criteria checklists tied to CI evidence.

**Exit criteria:**
- 85% global coverage maintained.
- Security, payment, and isolation suites all green.
- Staging validation complete before production promotion.

---

## Ownership And Maintenance

1. Every new feature must include tests in the same PR.
2. Coverage should trend up or remain stable; drops require explicit rationale.
3. Critical suites (security/payment/isolation) are non-optional blockers.
4. This document is the planning source for testing milestones and should be updated when milestone scope changes.
