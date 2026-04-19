# DialTone — Product Requirements Document

**Version:** 1.0
**Date:** April 17, 2026
**Status:** MVP / v1 Scope

---

## 1. App Overview and Objectives

DialTone is a multi-tenant SaaS platform that gives restaurants an AI-powered phone ordering and reservation system. A customer calls the restaurant's phone number, and an AI voice agent takes their food order, books a reservation, or answers general questions about the restaurant (dietary options, catering, parking, hours, policies) — conversationally. Orders get a payment link via SMS and appear on a real-time kitchen display; reservations get an SMS confirmation and appear on the host's reservation list. General questions are answered from a per-restaurant knowledge base the owner curates in the admin dashboard — never from the LLM's training data. No app downloads, no tablets to rent, no POS integration required.

### Primary Objectives

- **Replace or augment phone staff** — handle incoming food orders, reservation requests, and general customer questions by voice 24/7 (within operating hours) without a human on the line.
- **Reduce order errors** — structured tool-call-based ordering ensures every item references real menu data with validated modifiers and server-computed pricing.
- **Eliminate missed reservations** — AI agent checks availability in real-time, books confirmed slots, and sends SMS confirmation — no hold music, no callbacks.
- **Answer routine questions without escalation** — a per-restaurant knowledge base (RAG) lets the agent respond to dietary, catering, parking, and policy questions from curated content, not LLM guesses.
- **Minimize restaurant onboarding friction** — restaurant signs up, uploads their menu, configures tables and reservation rules, curates their knowledge base, connects Stripe, and gets a phone number. No hardware beyond a tablet for the kitchen display.
- **Capture complete data** — every call, transcript, payment event, reservation, SMS, and knowledge base query is logged for debugging and future analytics.

### Success Metrics (v1)

- Call-to-order conversion rate (target: >70% of calls during open hours result in a paid order)
- Average order call duration under 3 minutes for a 2–3 item order
- Payment completion rate >90% (customer receives SMS link and pays)
- Kitchen display latency <2 seconds from payment confirmation to order appearance
- Reservation booking rate >80% of reservation-intent calls result in a confirmed booking
- Average reservation call duration under 2 minutes
- Knowledge base answer rate >60% of general-question calls result in a correct KB-sourced answer (rather than escalation)
- Zero knowledge-base hallucinations — every general-question answer traceable to a retrieved chunk
- Zero cross-tenant data leaks

### Process Flow References

- Functional process flow (ordering, reservations, KB, webhooks): [functional-process-flow.md](functional-process-flow.md)
- Technical runtime architecture (apps, services, data plane): [../developer/architecture-diagram.md](../developer/architecture-diagram.md)

---

## 2. Target Audience

### Primary: Independent restaurants and small chains (1–5 locations)

- **Pickup and delivery focused** — pizzerias, Chinese/Thai/Indian takeout, sandwich shops, wing joints. These restaurants receive 30–60% of orders by phone and lose revenue to unanswered calls during rush hours.
- **Technically low-sophistication** — owners who use Square or a basic POS. Not looking to integrate with enterprise systems. Need a product that works out of the box.
- **Cost-sensitive** — staff costs for phone-order-taking are a real line item. DialTone needs to cost less than a part-time employee (~$500–800/month value proposition).

### Secondary: Restaurant technology resellers and consultants

- White-label or referral opportunity once the platform is proven. Not a v1 concern but informs multi-tenancy design.

### End Users Within a Restaurant

| Role | Interface | Key needs |
|---|---|---|
| Owner | Admin dashboard | Menu management, hours, table/reservation config, order history, Stripe connection |
| Manager | Admin dashboard | Same as owner minus billing/Stripe settings |
| Host / front-of-house | Admin dashboard (reservations view) | See today's reservations, assign tables, mark seated/completed/no-show |
| Kitchen staff | Kitchen tablet display | See new orders, move them through prep stages, audio alerts |
| Customer (caller) | Phone call + SMS | Natural voice ordering, reservation booking, SMS confirmations |

---

## 3. Core Features and Functionality

### 3.1 AI Voice Ordering Agent

The centerpiece of the product. An AI agent answers incoming calls and takes food orders through natural conversation.

**Platform:** Vapi (orchestration) + Twilio (telephony) + ElevenLabs (TTS)

**Behavior:**
- Greets caller with branching intent: *"Are you calling to place an order or make a reservation?"*
- **Order path:** asks pickup or delivery, takes order item by item, confirms, sends payment link via SMS
- **Reservation path:** asks for date, time, and party size, checks availability via `check_availability` tool, books or offers alternatives, sends confirmation SMS
- **General-question path:** caller asks about dietary options, catering, parking, hours, policies, or similar — agent calls `lookup_knowledge` to retrieve from the restaurant's curated knowledge base and answers from the retrieved content. If nothing retrieves above the similarity threshold, agent honestly says it doesn't have that information and offers to take an order or book a reservation instead
- All paths end gracefully with a call summary

**Key Rules:**
- Never invents menu items or prices — all data fetched via `get_menu` tool call
- Never quotes prices it hasn't confirmed via a tool call
- Never answers general questions from pretrained knowledge — all non-transactional answers come from `lookup_knowledge` retrieval, and the agent refuses honestly when retrieval returns nothing
- Never accepts payment info over the phone — redirects to SMS link
- Two-strike clarification rule: two failed attempts to understand → graceful call end
- Handles truly off-topic requests (complaints, refunds, speaking to a manager) by acknowledging and ending call. Catering, dietary, parking, and policy questions are NOT off-topic if the knowledge base covers them
- Honestly discloses AI nature if asked

**Tone Presets (configurable per restaurant):**
- `warm_casual` — friendly neighborhood restaurant feel
- `polished` — formal, maître d' style
- `fast_efficient` — short and direct, lunch-rush energy

**Acceptance Criteria:**
- Agent opens with branching intent question (order vs. reservation)
- Agent correctly handles orders with required modifier groups (e.g., pizza size)
- Agent does NOT prompt for optional modifier groups unprompted
- Agent handles "actually, change that" and "scratch that" mid-order
- Agent declines orders when restaurant is closed with next-open-time info
- Agent declines delivery outside radius and offers pickup
- Agent ends gracefully after two failed clarification attempts
- Agent redirects credit card attempts to SMS payment
- Abandoned calls (hangup before finalize) produce no order in the database
- Agent books a reservation when slot is available and reads back confirmation
- Agent offers alternative time slots when requested slot is unavailable
- Agent handles reservation modification requests ("actually make it 6 people")
- Agent handles reservation cancellation by phone
- Agent answers availability queries without booking ("Is Thursday 6pm available?")
- Full testing checklist of 20+ scenarios (ordering + reservation) passes before any restaurant goes live

**Technical Considerations:**
- Prompt is a Mustache template rendered per-call with restaurant context variables (name, hours, delivery settings, reservation settings, known customer info)
- Full menu is NOT in the prompt — fetched on-demand via `get_menu` to avoid context overflow
- Knowledge base content is NOT in the prompt — retrieved on-demand via `lookup_knowledge` using pgvector similarity search, which scales to large corpora without context bloat
- Nine tool calls: `get_menu`, `add_item_to_order`, `remove_last_item`, `finalize_order`, `check_availability`, `create_reservation`, `cancel_reservation`, `lookup_knowledge`, `end_call`
- `finalize_order` is the single source of truth for the spoken total — the LLM never computes arithmetic
- `check_availability` is the single source of truth for slot availability — the LLM never guesses
- `lookup_knowledge` is the single source of truth for general-question answers — the LLM never answers from pretrained knowledge
- Schema addendum required: `voice_agent_tone` and `voice_agent_greeting` columns on `restaurants`

### 3.2 Kitchen Tablet Display

A real-time, browser-based order display for kitchen staff. No app download required — runs on any tablet or phone browser.

**Platform:** React 19 + Vite, deployed to `kitchen.dialtone.menu` (Cloudflare Workers with Static Assets)

**Layout:** Three-column Kanban board:
- **New Orders** — orders with `status = 'paid'`
- **Being Prepared** — orders with `status = 'preparing'`
- **Ready** — orders with `status = 'ready'`

**Behavior:**
- Orders appear in real-time via Supabase Realtime (Postgres change notifications)
- Loud audio alert when a new order arrives
- Staff taps an order card to move it to the next column
- Order card displays: customer name, fulfillment type, all line items with modifiers, order time, special notes
- Only shows orders from the authenticated staff member's restaurant

**Acceptance Criteria:**
- New paid order appears on kitchen display within 2 seconds of payment confirmation
- Audio alert fires on every new order (even if tab is in background, where browser permits)
- Staff can move orders through New → Preparing → Ready → Completed flow via tap
- Display works on a $100 Android tablet in Chrome
- RLS prevents any cross-restaurant order visibility
- Works on WiFi with occasional drops — reconnects automatically

**Technical Considerations:**
- Supabase Realtime subscription filtered by `restaurant_id`
- RLS still applies to Realtime — change events only fire for the staff's own restaurant
- Optimized for cheap hardware: minimal bundle, no heavy animations, large touch targets
- Separate Vite app from admin dashboard for independent optimization and deployment

### 3.3 Restaurant Admin Dashboard

Menu management, settings, and order history for restaurant owners and managers.

**Platform:** React 19 + Vite, deployed to `admin.dialtone.menu` (Cloudflare Workers with Static Assets)

**Features:**

#### Menu Management
- CRUD operations on menu categories, items, modifier groups, and modifier options
- Four-level hierarchy: Categories → Items → Modifier Groups → Modifier Options
- Set item availability ("86'd" toggle — `is_available`) separately from soft delete (`is_active`)
- Configure modifier group rules: required/optional, min/max selections
- Support negative price deltas on modifier options (e.g., "Small" = -$2.00)
- Drag-and-drop or manual sort ordering at every level
- Item images (optional, URL-based)

**Acceptance Criteria:**
- Owner can create a full menu with categories, items, required/optional modifier groups, and options
- Toggling `is_available` on an item immediately removes it from the voice agent's menu (next call)
- Soft-deleted items (`is_active = false`) no longer appear in management UI but historical orders still reference them
- Modifier group validation: `min_selections <= max_selections`, required groups enforce `min >= 1`
- Changes are reflected in the next voice agent call without restart or redeployment

#### Operating Hours
- Set open/close times per day of week per location
- Mark days as closed
- Voice agent respects hours — declines orders when closed

**Acceptance Criteria:**
- Owner sets hours for each day of the week
- Voice agent correctly identifies open/closed state using restaurant timezone
- Closed-day calls are declined with next-open-time info

#### Order History
- Chronological list of all orders with status, total, customer name, fulfillment type
- Order detail view: line items, modifiers, payment status, timestamps through kitchen flow
- Link to voice call transcript and recording for debugging

**Acceptance Criteria:**
- Orders display in reverse chronological order with pagination
- Order detail shows full line item breakdown matching what the kitchen saw
- Stripe payment status and Vapi call transcript are accessible from order detail

#### Restaurant Settings
- Restaurant name, slug, timezone
- Stripe Connect onboarding (Standard accounts)
- Twilio phone number display
- Delivery settings per location: enabled/disabled, radius, fee, minimum
- Voice agent tone preset selection

#### Knowledge Base Management
- CRUD for knowledge sources: title, category, body (rich-text or markdown)
- On save, backend chunks the body, embeds the chunks, and replaces prior chunks for that source; UI shows indexing status (`indexing` / `ready` / `error`)
- "Try a question" preview that runs a live `lookup_knowledge` query against the restaurant's corpus and shows retrieved chunks plus similarity scores — same retrieval path the voice agent uses
- Recent KB queries activity log: question text, top match, similarity score, answered vs. escalated — lets owners spot missing or miscovered content

**Acceptance Criteria:**
- Owner can create, edit, and delete knowledge sources
- Indexing completes within 10 seconds for typical sources (<2000 tokens)
- Preview query returns the same results the voice agent would see
- Activity log shows recent voice queries with enough context for the owner to act on gaps
- RLS prevents any cross-restaurant retrieval

#### Authentication and Authorization
- Supabase Auth (email/password)
- Three roles: `owner`, `manager`, `staff`
- Owners can invite, promote, and deactivate staff
- Managers and staff can manage menu and view orders; only owners can modify restaurant settings and staff
- RLS enforces all access control at the database level

**Acceptance Criteria:**
- Owner can invite staff by email with a role assignment
- Staff see only their own restaurant's data (enforced by RLS, not just UI filtering)
- Owner-only sections (Stripe, staff management) are inaccessible to manager/staff roles
- Session persistence across browser restarts (JWT-based via Supabase Auth)

### 3.4 Payment Flow

Stripe-hosted payment via SMS link — no card data touches DialTone servers.

**Flow:**
1. Voice agent finalizes order → Edge Function writes order with `status = 'pending_payment'`
2. Edge Function creates Stripe Payment Link for the restaurant's connected Stripe account
3. SMS with payment link sent to customer's phone via Twilio
4. Customer taps link → Stripe Checkout page → pays
5. Stripe `payment_intent.succeeded` webhook → Edge Function updates order to `status = 'paid'`
6. Kitchen display shows the order

**Stripe Connect (Standard accounts):**
- Each restaurant onboards their own Stripe account
- DialTone takes a platform fee per transaction
- Payouts go directly to the restaurant
- Avoids money-transmitter licensing exposure

**Acceptance Criteria:**
- Payment link is generated and SMS sent within 5 seconds of call end
- Stripe webhook correctly transitions order from `pending_payment` to `paid`
- Webhook handler is idempotent (duplicate Stripe events don't double-process)
- Failed payments transition order to `failed` status
- Restaurant owner sees their connected Stripe account status in the dashboard
- All three Stripe IDs stored as they become known: Payment Link ID, Checkout Session ID, Payment Intent ID

**Technical Considerations:**
- `payment_events` table logs every Stripe webhook event raw, with `stripe_event_id` unique constraint for idempotency
- `paid_at` timestamp set only when `payment_intent.succeeded` fires
- Tax calculation is a known gap: `tax_cents` column exists, computation logic deferred. Recommended: add `tax_rate_bps` to `restaurants` and compute in Edge Function

### 3.5 SMS Notifications

Transactional SMS via Twilio for payment links and order status updates.

**v1 Use Cases:**
1. **Payment link delivery** — sent immediately after order finalization (critical path)
2. **Order status updates** — "Your order is being prepared" and "Your order is ready for pickup" (optional per restaurant)

**Acceptance Criteria:**
- Payment link SMS arrives within 10 seconds of call end
- All SMS logged in `sms_messages` table with Twilio SID, status, timestamps
- SMS purpose field distinguishes payment links from status updates
- Same Twilio number used for voice and SMS (single number per restaurant)

**Technical Considerations:**
- US A2P 10DLC registration required before production launch (brand approval + campaign approval)
- SMS sent from Edge Functions, never client-side
- Phone numbers stored in E.164 format, normalized before insert

### 3.6 Reservations

AI-powered reservation booking via phone, with real-time availability checking, SMS confirmations, and a host-facing reservation management view.

#### Voice Agent Reservation Flow

1. Call connects → agent asks: *"Are you calling to place an order or make a reservation?"*
2. Caller: "I'd like a table for 4 at 8pm Friday"
3. Agent calls `check_availability(date, time, party_size)` — Edge Function checks `dining_tables`, existing `reservations`, and `reservation_rules`
4. Edge Function returns `{ available: true }` or `{ available: false, alternatives: ['7:30pm', '8:30pm', '9:00pm'] }`
5. Agent confirms the slot or offers alternatives
6. Agent asks for name (caller ID provides phone number)
7. Agent calls `create_reservation(...)` — Edge Function writes to `reservations` with `status = 'confirmed'`, no table assigned yet
8. Agent reads back: date, time, party size, name — confirms, ends call
9. Confirmation SMS sent immediately after the call

#### What the System Does and Does Not Do

**Does:**
- Checks `dining_tables` for capacity matching the party size
- Checks existing `reservations` at the requested time window for conflicts
- Checks `reservation_rules` (lead time, max party size, covers per slot)
- Writes a confirmed reservation row
- Sends confirmation SMS with details
- Sends reminder SMS before the reservation (configurable, default 2 hours)

**Does not (intentionally):**
- Assign a specific table at booking time — `table_id` stays null until a human host seats the guests. This is how real restaurants operate: hosts optimize the room on the day based on who shows up, walk-ins, and actual turn times.
- Send reservation info to the kitchen display — kitchen is order-focused, not reservation-focused
- Predict arrival duration — 90-minute default is configurable but intentionally simple

#### New Schema Tables

**`dining_tables`**
- `id` (uuid), `restaurant_id`, `location_id`
- `label` (text) — "Table 1", "Booth 3", "Patio 7"
- `capacity` (smallint) — max party size this table can seat
- `tags` (text[]) — seating attributes like `"patio"`, `"bar"`, `"booth"`, `"window"` for filtering on guest preference queries
- `is_active` (boolean) — soft delete

**`reservation_rules`**
- `id` (uuid), `restaurant_id`, `location_id`
- `max_party_size` (smallint) — largest party the restaurant will accept by phone
- `min_lead_time_minutes` (integer) — how far ahead a reservation must be booked (e.g., 60 = at least 1 hour ahead)
- `max_lead_time_days` (integer) — how far out reservations can be made (e.g., 30 days)
- `default_duration_minutes` (integer, default 90) — assumed seating duration for availability calculation
- `max_covers_per_slot` (integer, nullable) — optional cap on total covers per time window, independent of table count
- `slot_interval_minutes` (integer, default 30) — reservation time granularity (30 = on the hour and half-hour)

**`reservations`**
- `id` (uuid), `restaurant_id`, `location_id`
- `customer_id` (uuid, nullable FK → customers)
- `customer_phone` (text, not null) — E.164, denormalized for historical accuracy
- `customer_name` (text)
- `party_size` (smallint, not null)
- `requested_for` (timestamptz, not null) — the reservation date/time
- `duration_minutes` (integer, not null) — copied from `reservation_rules.default_duration_minutes` at booking time
- `table_id` (uuid, nullable FK → dining_tables) — null at booking; assigned by host when seating
- `status` (enum: `confirmed`, `reminded`, `seated`, `completed`, `no_show`, `cancelled`)
- `special_requests` (text, nullable)
- `vapi_call_id` (text, nullable) — links to voice call for debugging
- `cancelled_at` (timestamptz, nullable)
- `seated_at` (timestamptz, nullable)
- `completed_at` (timestamptz, nullable)
- `created_at`, `updated_at`

**Reservation Status Flow:**
```
confirmed → reminded → seated → completed
    ↓          ↓         ↓
cancelled  cancelled  no_show
```

`reminded` is set when the reminder SMS is sent. `seated` is set by the host in the dashboard.

#### SMS for Reservations

- **Confirmation SMS** — sent immediately after the call. Contains: date, time, party size, restaurant name. This is table-stakes; without it callers have no record of the booking.
- **Reminder SMS** — sent N hours before (configurable per restaurant, default 2 hours). Requires scheduled jobs: pg_cron in Supabase or a scheduled Edge Function invocation.
- **Cancellation via SMS reply** (v1 stretch goal) — customer texts "CANCEL", Twilio routes inbound SMS to an Edge Function that flips reservation to `cancelled`. Requires inbound SMS handling and completed A2P 10DLC registration.

New `sms_purpose` enum values: `reservation_confirmation`, `reservation_reminder`.

#### Admin Dashboard — Reservations View

Minimum viable host-facing UI:

- **Today's reservations** — sorted by time, showing: time, name, party size, phone, status, special requests
- **Upcoming reservations** — next 7 days, filterable by date
- **Status management** — buttons to mark a reservation as `seated` / `completed` / `no_show` / `cancelled`
- **Table assignment** — a table field the host fills in when seating (this is when `table_id` gets assigned)

**Acceptance Criteria:**
- Host can view all of today's reservations sorted chronologically
- Host can tap to mark a reservation as seated, completed, no-show, or cancelled
- Host can assign a table when seating a guest
- New reservations appear in real-time (Supabase Realtime on `reservations` table)
- Reservation data is scoped by `restaurant_id` via RLS

#### Admin Dashboard — Table & Rules Configuration

- CRUD for dining tables: label, capacity, active/inactive
- Reservation rules: max party size, lead time, max lead time, default duration, max covers per slot, slot interval
- Enable/disable reservations per location

**Acceptance Criteria:**
- Owner can add/edit/deactivate dining tables with label and capacity
- Owner can configure reservation rules; changes take effect on the next call
- Reservations can be disabled per location (voice agent skips the reservation option in the greeting)

#### Voice Agent Tool Schemas (new)

**`check_availability`**
```json
{
  "name": "check_availability",
  "parameters": {
    "type": "object",
    "properties": {
      "date": { "type": "string", "description": "ISO date (e.g., '2026-04-25')" },
      "time": { "type": "string", "description": "24h time (e.g., '20:00')" },
      "party_size": { "type": "integer", "minimum": 1 },
      "seating_preference": { "type": "string", "description": "Optional seating tag (e.g., 'patio', 'booth', 'bar'). Filters tables by tags." }
    },
    "required": ["date", "time", "party_size"]
  }
}
```

Returns `{ available: true }` or `{ available: false, alternatives: ["19:30", "20:30", "21:00"] }`.

Edge Function logic: finds tables with `capacity >= party_size`, checks if any are free during the requested window (`requested_for` through `requested_for + duration_minutes`) by comparing against existing non-cancelled reservations, and respects `reservation_rules` constraints.

**`create_reservation`**
```json
{
  "name": "create_reservation",
  "parameters": {
    "type": "object",
    "properties": {
      "date": { "type": "string" },
      "time": { "type": "string" },
      "party_size": { "type": "integer" },
      "customer_name": { "type": "string" },
      "special_requests": { "type": "string" }
    },
    "required": ["date", "time", "party_size", "customer_name"]
  }
}
```

Edge Function: locks on `(location_id, requested_for)` window and rechecks availability inside a transaction (`SELECT ... FOR UPDATE`) to prevent double-booking from concurrent calls. Writes `reservations` row with `status = 'confirmed'`, `table_id = null`.

**`cancel_reservation`**
```json
{
  "name": "cancel_reservation",
  "parameters": {
    "type": "object",
    "properties": {
      "confirmation_details": {
        "type": "string",
        "description": "Customer name or date/time to identify the reservation to cancel"
      }
    },
    "required": ["confirmation_details"]
  }
}
```

Edge Function: looks up reservation by `customer_phone` (from caller ID) + matching details, sets `status = 'cancelled'`, `cancelled_at = now()`.

#### Concurrency: Double-Booking Prevention

Two callers on two phones simultaneously requesting 8pm Friday is a production scenario. The `create_reservation` Edge Function must:
1. Begin a transaction
2. `SELECT ... FOR UPDATE` on conflicting reservations in the time window
3. Recheck availability inside the lock
4. Insert or reject

PostgreSQL row-level locking handles this cleanly.

#### Edge Cases v1 Must Handle

| Scenario | Agent behavior |
|---|---|
| "Can I change my reservation?" | Modification flow: cancel existing + create new (simpler than in-place update for v1) |
| "I need to cancel" | Cancel flow via phone using `cancel_reservation` tool |
| "Is Thursday 6pm available?" | Availability query without booking — call `check_availability`, relay result, ask if they'd like to book |
| "Actually make it 6 people" | Mid-call party size change — re-run `check_availability` with new size before booking |
| "Do you have outdoor seating?" | `check_availability` filters `dining_tables.tags` for matching attributes; agent relays whether outdoor/bar/booth seating is available for the requested slot |

#### Deferred Reservation Features (not v1)

- Drag-and-drop visual table layout / floor map
- Waitlist management
- Automatic table optimization suggestions
- No-show rate reporting and average turn time analytics
- Deposit or pre-payment for large parties

### 3.7 Knowledge Base (RAG)

A curated, per-restaurant knowledge base that lets the voice agent answer general questions — dietary options, catering policy, parking, hours nuances, location details, menu explanations, special events — without hallucinating. The owner uploads or writes content in the admin dashboard; the system chunks, embeds, and indexes it; the voice agent retrieves relevant chunks via a tool call during the conversation and answers from them.

**Platform:** pgvector (Supabase extension) + OpenAI `text-embedding-3-small` (1536 dims)

#### Behavior

1. Caller asks a general question mid-call (e.g., *"Do you have gluten-free options?"*).
2. Agent calls `lookup_knowledge(question)`.
3. Edge Function embeds the question, runs cosine similarity search on `knowledge_chunks` scoped by `restaurant_id`, returns top K chunks above a similarity threshold.
4. Agent composes the spoken answer from the retrieved chunks. If nothing retrieves above the threshold, agent says it doesn't have that information and offers to take an order or book a reservation instead.
5. The question, top similarity score, and chunk IDs are logged on the call for audit.

#### Content Types (v1)

- FAQ entries (one Q&A per entry)
- Dietary & allergen information
- Catering policy and pricing
- Parking and accessibility information
- Location details and special-event hours
- Menu explanations (ingredients, preparation, spice level, pairings)
- Restaurant story / about

Content is free-form prose — no rigid categorization. The owner writes it the way they'd tell a server to explain it.

#### Admin Dashboard — Knowledge Management

- CRUD for knowledge sources (title, category, body)
- On save: backend chunks the body (by heading, or ~500-token windows with ~50-token overlap), embeds each chunk, replaces prior chunks for that source
- Re-indexing status indicator (embedding runs async; source shows "indexing" / "ready" / "error")
- Preview: "try a question" box that runs a live `lookup_knowledge` against the restaurant's corpus and shows the retrieved chunks and similarity scores — same path the voice agent uses
- Activity log: recent voice-agent KB queries with question, top match, similarity score, and whether the agent answered or escalated — makes it easy for the owner to spot gaps

**Acceptance Criteria:**

- Owner can create, edit, and delete knowledge sources in the admin dashboard
- Saving a source chunks, embeds, and indexes within 10 seconds for typical content (<2000 tokens)
- Voice agent correctly answers a question whose answer is in a source — verified in the preview tool
- Voice agent refuses honestly when no chunk clears the similarity threshold (never hallucinates)
- Owners can see recent KB queries and which were answered vs. escalated
- RLS prevents any cross-restaurant knowledge retrieval

#### Technical Considerations

- `pgvector` extension enabled in the Supabase Postgres project
- HNSW index on `knowledge_chunks.embedding` for fast cosine similarity search
- Embedding model: OpenAI `text-embedding-3-small` (1536 dims, $0.02 per 1M tokens). Stored as a config constant in the Edge Function; swapping later requires a one-shot re-embed batch job
- Similarity threshold default: 0.7 cosine similarity; adjustable per restaurant if needed
- Top-K default: 3 chunks returned per `lookup_knowledge` call
- Voice agent prompt forbids answering general questions without calling `lookup_knowledge` first, and forbids answering when the tool returns an empty result set
- KB queries are logged to `voice_calls.raw_payload` with question, retrieved chunk IDs, and top similarity score for later audit

#### Knowledge Base Edge Cases v1 Must Handle

| Scenario | Agent behavior |
|---|---|
| Question whose answer is in the KB | Retrieve, compose answer from retrieved chunks, continue the call |
| Question the KB doesn't cover | Honest refusal ("I don't have that information") — never invent from pretrained knowledge |
| Question the agent can answer from other tools instead (e.g., hours) | Prefer the structured tool (`operating_hours`) over the KB — don't paraphrase when a canonical source exists |
| Compound question (partly answerable, partly not) | Answer the covered part, decline the rest |
| Question that should be a complaint/refund/manager | Still escalate — the KB is for factual questions, not operational ones |

#### Deferred Knowledge Features (not v1)

- Automatic ingestion from a restaurant's website (crawl + chunk)
- Menu item descriptions auto-synced from `menu_items.description` (nice-to-have; v1 owners can duplicate content into the KB if they want it retrievable)
- Multi-language knowledge bases
- Feedback loop ("was this answer correct?") to surface stale or missing content
- Semantic re-ranking with a cross-encoder after initial vector retrieval

---

## 4. Technical Stack Recommendations

| Layer | Technology | Rationale |
|---|---|---|
| **Frontend** | React 19 + Vite | Near-instant dev server, simple mental model, separate apps for kitchen/admin |
| **Routing** | React Router v7 | Current stable, data routers available when needed |
| **UI/Styling** | Tailwind CSS + shadcn/ui | Velocity + accessible components, code lives in repo |
| **Database** | Supabase (Postgres) | Relational data model, RLS for multi-tenancy, Realtime for kitchen display |
| **Auth** | Supabase Auth | Integrated with RLS policies, JWT-based sessions |
| **Realtime** | Supabase Realtime | Postgres change notifications, sub-second kitchen updates |
| **Server/Webhooks** | Supabase Edge Functions (Deno) | Co-located with DB, deploy via CLI, direct Postgres access |
| **Voice AI** | Vapi | STT/LLM/TTS orchestration, function calling, turn-taking |
| **Telephony** | Twilio (via Vapi) | Phone number provisioning, carrier relationships |
| **TTS** | ElevenLabs (via Vapi) | Best-in-class natural voice synthesis |
| **Knowledge base / RAG** | pgvector (Supabase extension) + OpenAI `text-embedding-3-small` | In-DB vector search, RLS-scoped, no separate vendor for tens-of-chunks corpora |
| **Payments** | Stripe (Payment Links + Connect) | PCI-compliant hosted checkout, multi-tenant payouts |
| **SMS** | Twilio Messaging | Same vendor as telephony, single phone number |
| **Validation** | Zod | Runtime schema validation at every boundary, TypeScript inference |
| **Error Tracking** | Sentry | Exception capture with call context, set up day one |
| **Deployment** | Cloudflare Workers with Static Assets (frontend) + Supabase Cloud (backend) | Edge network, no bandwidth cap on free tier, zone already on Cloudflare DNS |
| **Package Manager** | pnpm workspaces | Two apps (`apps/kitchen`, `apps/admin`) + shared package (`packages/shared`) |

### Rejected Alternatives

- **Firebase/Firestore** — document model is a poor fit for relational restaurant data; Firestore security rules harder to reason about than SQL RLS
- **Next.js** — unnecessary framework complexity; Vite is faster for two separate SPAs; Edge Functions cover the API need
- **Separate Node/Express backend** — overkill for v1 webhook volume; Edge Functions suffice
- **Single React app** — kitchen and admin have fundamentally different concerns (cheap tablet vs. desktop data management)
- **Direct Twilio without Vapi** — 2–3 month detour to build voice pipeline from scratch
- **Dedicated vector DB (Pinecone / Weaviate / Qdrant)** — overkill for dozens of chunks per restaurant; pgvector handles the workload and inherits RLS
- **Self-hosted embeddings (BGE / GTE via Ollama)** — OpenAI embeddings are effectively free at v1 scale; self-hosting adds GPU infra for no material savings

---

## 5. Conceptual Data Model

### Entity Relationship Overview

```
restaurants (top-level tenant)
├── locations (1:many, v1 uses exactly 1 per restaurant)
│   ├── operating_hours (1:many, per day-of-week per location)
│   ├── dining_tables (1:many, label + capacity)
│   └── reservation_rules (1:1 per location, booking constraints)
├── staff (1:many, linked to Supabase auth.users)
├── customers (1:many, scoped per restaurant by phone)
├── menu_categories (1:many)
│   └── menu_items (1:many)
│       └── modifier_groups (1:many)
│           └── modifier_options (1:many)
├── orders (1:many)
│   └── order_items (1:many, with snapshot fields)
│       └── order_item_modifiers (1:many, with snapshot fields)
├── reservations (1:many, table_id null until seated)
├── knowledge_sources (1:many, owner-curated content)
│   └── knowledge_chunks (1:many, chunked + embedded for RAG)
├── payment_events (1:many, Stripe webhook log)
├── sms_messages (1:many, Twilio SMS log)
└── voice_calls (1:many, Vapi call log)
```

### Key Design Decisions

| Decision | Rationale |
|---|---|
| `restaurant_id` on every tenant-scoped row | Enables trivial RLS policies; prevents cross-tenant data leaks without joins |
| UUIDs for all primary keys | No sequential IDs leaking business information |
| Money as `*_cents` integer fields | No floating-point drift; Stripe works in cents; clean tax rounding |
| Snapshot fields on order items/modifiers | Menu changes don't retroactively alter historical orders |
| Soft delete (`is_active`) vs. availability (`is_available`) | Separate concerns: permanent removal vs. temporary "86'd" |
| `customers` unique on `(restaurant_id, phone)` | Data isolation between restaurants; per-restaurant stats |
| Separate `locations` table | Multi-location ready without migration; delivery settings are per-location |
| Three Stripe ID columns on orders | Stripe surfaces different IDs at different lifecycle stages |
| Denormalized `customer_phone`/`customer_name` on orders | Historical accuracy preserved if customer record changes or is deleted |
| `line_total_cents` denormalized on order items | Single source of truth matching Stripe charge; fast revenue aggregation |
| `table_id` null on reservations at booking time | Host assigns table when seating; mirrors real restaurant workflow |
| `reservation_rules` separate from `locations` | Rules are complex enough to warrant their own table; one-to-one per location |
| `duration_minutes` copied to reservation at booking | Rule changes don't retroactively alter existing reservation windows |
| `knowledge_chunks` separate from `knowledge_sources` | Source is the owner-facing editable unit; chunks are the retrieval unit. Re-chunking on edit replaces chunks without touching the source row or its history |
| HNSW index on `knowledge_chunks.embedding` | Fast cosine similarity search; optimized for read-heavy, small-to-medium corpora — matches voice-agent retrieval pattern |

### Order Status Flow

```
pending_payment → paid → preparing → ready → completed
                   ↓        ↓         ↓
               cancelled cancelled cancelled

                        failed (payment failure / abandoned)
```

Kitchen display only shows `paid` and beyond (enforced at app layer for flexibility with test/manual orders).

### Reservation Status Flow

```
confirmed → reminded → seated → completed
    ↓          ↓         ↓
cancelled  cancelled  no_show
```

`reminded` is set when the reminder SMS fires. `seated` and `completed` are set by the host in the admin dashboard. `no_show` is a terminal state set by the host when a party doesn't arrive.

---

## 6. UI Design Principles

### Kitchen Tablet Display
- **Large touch targets** — all interactive elements minimum 48px, designed for greasy-finger accuracy
- **High contrast** — order cards easily readable at arm's length in a bright kitchen
- **Audio-first alerts** — loud, distinct sound on new order arrival; visual alone is insufficient in a busy kitchen
- **Minimal navigation** — single-screen Kanban board; no page transitions, no menus to dig through
- **Resilient to connectivity** — auto-reconnect on WiFi drops; show connection status indicator
- **Works on $100 hardware** — tested on budget Android tablets in Chrome; minimal JS bundle, no heavy animations

### Admin Dashboard
- **Desktop-first** — menu management and order history are data-dense tasks best done on a laptop/desktop
- **Familiar patterns** — standard table layouts, form inputs, sidebar navigation; no novel UI paradigms
- **Drag-and-drop for ordering** — menu categories, items, modifier groups, and options support reordering
- **Immediate feedback** — toggling item availability or modifier settings takes effect on the next voice call without requiring a publish/deploy step

### Shared Principles
- Tailwind CSS for consistency; shadcn/ui for accessible primitives (dialogs, dropdowns, forms)
- No custom design system in v1 — leverage shadcn defaults
- Responsive where it matters (kitchen), desktop-optimized where it doesn't (admin)

---

## 7. Security Considerations

### Multi-Tenancy Isolation
- **Row-Level Security (RLS)** on every table, enforced at the database level via `user_restaurant_ids()` helper function
- All tenant-scoped queries go through RLS — client code never uses `service_role`
- `service_role` reserved exclusively for Edge Functions (webhooks from Vapi, Stripe, Twilio)
- RLS is the last line of defense, not the only line — app-layer validation still required for business logic

### Payment Security
- **PCI compliance via Stripe-hosted Checkout** — no card data ever touches DialTone servers
- Stripe Connect Standard accounts — DialTone never holds merchant funds
- Payment confirmed only via `payment_intent.succeeded` webhook, not client-side callbacks
- Webhook idempotency via unique `stripe_event_id` constraint on `payment_events`
- Voice agent explicitly refuses to accept card numbers over the phone

### Authentication
- Supabase Auth with JWT-based sessions
- Role-based access: `owner` > `manager` > `staff`
- Owner-only operations: restaurant settings, Stripe connection, staff management
- `SECURITY DEFINER` on `user_restaurant_ids()` to prevent RLS chicken-and-egg on the `staff` table

### Data Privacy
- Customer phone numbers stored in E.164 format, normalized at ingestion
- Marketing SMS consent tracked with explicit timestamp (`marketing_consent_at`) for TCPA compliance
- Customer records scoped per-restaurant — Restaurant A cannot see Restaurant B's customers
- Orders gracefully orphaned if customer record is deleted (denormalized fields preserved)

### Operational Security
- Three separate environments (dev / staging / prod) with separate Supabase projects, Vapi agents, and Stripe keys
- `service_role` keys only in Edge Function environment variables, never in client bundles
- Sentry for error tracking from day one — captures exceptions with call context for debugging
- All webhook payloads logged raw for audit trail

### Known RLS Limitations (app-layer enforcement required)
- RLS does not prevent a staff member from making unauthorized menu changes within their own restaurant
- Modifier group min/max selection validation must happen in Edge Functions
- Price manipulation checks (negative totals, mismatched line totals) must happen in Edge Functions
- Race conditions (two staff marking the same order) are app-layer concerns
- Reservation double-booking prevention requires `SELECT ... FOR UPDATE` locking in the `create_reservation` Edge Function — RLS alone does not prevent concurrent conflicting bookings

---

## 8. Development Phases / Milestones

### Phase 1: Foundation

**Goal:** Database, auth, and basic admin dashboard with menu and reservation configuration.

- [ ] Initialize pnpm workspace with `apps/admin`, `apps/kitchen`, `packages/shared`
- [ ] Set up Supabase project (dev environment), apply schema as initial migration (including `dining_tables`, `reservation_rules`, `reservations`, `knowledge_sources`, `knowledge_chunks` tables)
- [ ] Enable `pgvector` extension; create HNSW index on `knowledge_chunks.embedding`
- [ ] Configure Supabase Auth (email/password)
- [ ] Implement Supabase client wrapper and types in `packages/shared`
- [ ] Build admin dashboard: login, restaurant settings view
- [ ] Build menu management CRUD: categories, items, modifier groups, modifier options
- [ ] Build operating hours management
- [ ] Build dining table management CRUD: label, capacity, active/inactive
- [ ] Build reservation rules configuration: max party, lead times, duration, covers per slot, slot interval
- [ ] Deploy admin app to Cloudflare Workers (`admin.dialtone.menu`)

### Phase 2: Voice Agent + Order & Reservation Pipeline

**Goal:** Vapi agent takes a call and produces an order or reservation in the database.

- [ ] Set up Vapi account and configure voice agent with system prompt template (branching intent: order vs. reservation)
- [ ] Provision Twilio phone number
- [ ] Build Edge Function: `vapi_call_start` — renders prompt template with restaurant context including reservation settings
- [ ] Build Edge Function: `vapi_get_menu` — returns menu JSON filtered by availability
- [ ] Build Edge Function: `vapi_add_item` — validates modifiers, manages in-call order state
- [ ] Build Edge Function: `vapi_finalize_order` — computes totals, writes order, creates Stripe Payment Link
- [ ] Build Edge Function: `vapi_check_availability` — checks tables, existing reservations, and rules; returns availability or alternatives
- [ ] Build Edge Function: `vapi_create_reservation` — transactional insert with `SELECT ... FOR UPDATE` locking to prevent double-booking
- [ ] Build Edge Function: `vapi_cancel_reservation` — lookup by caller phone + details, set status to cancelled
- [ ] Build Edge Function: `vapi_lookup_knowledge` — embeds the caller's question, runs cosine similarity search scoped by `restaurant_id`, returns top-K chunks above the similarity threshold (or empty result set)
- [ ] Build Edge Function: `vapi_call_end` — logs voice call (including KB query metadata), triggers appropriate SMS (payment link for orders, confirmation for reservations)
- [ ] Add schema columns: `voice_agent_tone`, `voice_agent_greeting` on `restaurants`
- [ ] Run through full 20+ scenario testing checklist (ordering + reservation) with a test restaurant

### Phase 3: Payments + SMS

**Goal:** End-to-end paid order flow and reservation confirmation flow via SMS.

- [ ] Set up Stripe Connect (Standard) with platform account
- [ ] Build Stripe onboarding flow in admin dashboard
- [ ] Build Edge Function: `stripe_webhook` — handle `payment_intent.succeeded`, update order status, log `payment_events`
- [ ] Build Edge Function: `send_sms` — send payment link or reservation confirmation via Twilio, log to `sms_messages`
- [ ] Add `sms_purpose` enum values: `reservation_confirmation`, `reservation_reminder`
- [ ] Implement order status update SMS (preparing, ready) — optional per restaurant
- [ ] Implement reservation confirmation SMS (immediately after booking)
- [ ] Implement reservation reminder SMS (scheduled, configurable hours before reservation) — via pg_cron or scheduled Edge Function
- [ ] A2P 10DLC registration for production Twilio number
- [ ] End-to-end test: call → order → SMS → pay → order appears as `paid`
- [ ] End-to-end test: call → reservation → confirmation SMS → reservation appears in dashboard

### Phase 4: Kitchen Display

**Goal:** Real-time kitchen tablet app showing and managing orders.

- [ ] Build kitchen display app: three-column Kanban (New / Preparing / Ready)
- [ ] Implement Supabase Realtime subscription for orders, filtered by restaurant
- [ ] Implement audio alert on new order arrival
- [ ] Implement tap-to-advance order status (paid → preparing → ready → completed)
- [ ] Order card: customer name, fulfillment type, line items with modifiers, time, notes
- [ ] Test on budget Android tablet in Chrome
- [ ] Implement auto-reconnect on WiFi drops with connection status indicator
- [ ] Enable Realtime publication on `orders`, `order_items`, `order_item_modifiers`
- [ ] Deploy kitchen app to Cloudflare Workers (`kitchen.dialtone.menu`)

### Phase 5: Reservation Management UI

**Goal:** Host-facing reservation view in the admin dashboard.

- [ ] Build reservations view: today's reservations sorted by time (name, party size, phone, status, special requests)
- [ ] Build upcoming reservations view (next 7 days, filterable by date)
- [ ] Implement status management buttons: seated / completed / no_show / cancelled
- [ ] Implement table assignment field (host fills in when seating)
- [ ] Enable Supabase Realtime on `reservations` table for live updates
- [ ] RLS policies on `reservations`, `dining_tables`, `reservation_rules`

### Phase 5.5: Knowledge Base (RAG)

**Goal:** Voice agent answers general questions from curated per-restaurant content.

- [ ] Build admin dashboard: knowledge sources CRUD (title, category, body editor)
- [ ] Build Edge Function: `knowledge_reindex` — on source save/update, chunk by heading or ~500-token windows, embed each chunk via OpenAI `text-embedding-3-small`, replace prior chunks for that source
- [ ] Wire the voice agent's `lookup_knowledge` tool end-to-end (Edge Function + prompt guardrails)
- [ ] Build admin preview tool: "try a question" against the live KB showing retrieved chunks and similarity scores
- [ ] Build admin KB activity log: recent voice queries with question, top match, similarity, answered vs. escalated
- [ ] RLS policies on `knowledge_sources`, `knowledge_chunks`
- [ ] Test: question with KB answer → agent answers correctly from retrieval
- [ ] Test: question without KB answer → agent refuses honestly, never invents
- [ ] Test: RLS prevents cross-restaurant retrieval

### Phase 6: Polish + Production Readiness

**Goal:** Hardened, production-ready system for first restaurant launch.

- [ ] Staff invitation flow (owner invites by email, role assignment)
- [ ] Order history view in admin dashboard with detail drill-down
- [ ] Voice call transcript/recording accessible from order detail
- [ ] Sentry integration across all apps and Edge Functions
- [ ] Set up staging environment (separate Supabase project, Vapi agent, Stripe keys)
- [ ] Set up production environment
- [ ] Security audit: verify RLS policies (including reservation tables), review Edge Function auth, check for exposed secrets
- [ ] Load testing: simulate concurrent calls, orders, and overlapping reservation requests
- [ ] Onboard first restaurant: seed menu, configure tables and reservation rules, configure hours, connect Stripe, provision number

---

## 9. Potential Challenges and Solutions

| Challenge | Risk | Mitigation |
|---|---|---|
| **Voice agent arithmetic errors** | LLM quotes wrong prices mid-conversation | `finalize_order` is sole price/total source of truth; prompt explicitly forbids inline price quoting; validation in Edge Functions |
| **Complex modifier group confusion** | Agent asks modifiers in wrong order or misses required ones | `add_item_to_order` validates against group rules server-side; validation errors return human-readable messages for the agent to relay |
| **STT garbling delivery addresses** | Apartment numbers, suite numbers, regional pronunciations | Two-strike clarification rule; consider dedicated address confirmation step in v2 |
| **Payment link abandonment** | Customer doesn't open SMS or doesn't complete payment | Order stays in `pending_payment`; consider reminder SMS or expiration logic in v2 |
| **A2P 10DLC registration delays** | Twilio business SMS registration can take weeks | Start registration early in Phase 3; use personal number for dev/staging |
| **Supabase Realtime reliability** | WebSocket drops on cheap tablets with poor WiFi | Auto-reconnect logic in kitchen app; visual connection status; audio alert catches attention even if order was missed during disconnect |
| **Cross-tenant data leaks** | RLS misconfiguration exposes data | Every RLS policy uses the same `user_restaurant_ids()` pattern; integration tests that verify cross-tenant isolation |
| **Stripe webhook ordering** | Events arrive out of order or duplicated | `stripe_event_id` unique constraint for idempotency; status transitions validated (can't go from `completed` back to `paid`) |
| **Tax calculation complexity** | Tax rules vary by jurisdiction | v1 defers to flat rate per restaurant (`tax_rate_bps`); flag as known gap; extensible to tax API (TaxJar, Avalara) later |
| **LLM model changes** | Vapi's underlying model quality shifts | Test suite of 20+ scenarios run before any deployment; prompt version tracked; tone presets allow quick adjustment |
| **Reservation double-booking** | Two concurrent calls request the same slot | `SELECT ... FOR UPDATE` locking in `create_reservation` Edge Function; recheck availability inside the transaction |
| **Reservation reminder scheduling** | Scheduled SMS requires a job runner (pg_cron or external) | pg_cron in Supabase or a scheduled Cloudflare Worker hitting an Edge Function; test timing edge cases (reservation in <2 hours, timezone boundaries) |
| **Date/time parsing from voice** | STT garbles "this Friday" vs "next Friday", "8" vs "80" | Edge Function normalizes relative dates using restaurant timezone; agent confirms the interpreted date back to the caller before booking |
| **Seating preference requests** | "Do you have outdoor seating?" — common request | `dining_tables.tags` (text[]) supports attribute filtering; `check_availability` can filter by tag; agent relays whether preferred seating is available |
| **KB hallucination** | Agent invents answers for general questions when retrieval returns nothing | Prompt forbids answering without a successful `lookup_knowledge` call; empty retrieval maps to "I don't have that information"; spot-check via admin KB activity log |
| **Stale KB content** | Restaurant changes policy (new hours, new caterer, new allergen) but forgets to update the KB | Admin KB activity log surfaces recent queries and answers, making gaps visible; owner can click through to edit the source; no v1 automation |
| **Question collision with structured data** | Caller asks hours — answerable from `operating_hours` OR from a KB chunk; divergent answers possible | Prompt tells the agent to prefer structured tools (hours, menu, availability) over KB for questions the system already has canonical data for |
| **Similarity threshold tuning** | Default 0.7 is too loose for some corpora (false positives) or too strict (false negatives) | Per-restaurant override on the threshold; admin preview tool lets owners test and tune |

---

## 10. Future Expansion Possibilities

These features are explicitly deferred from v1 but the schema and architecture are designed to accommodate them without significant refactoring.

### Near-Term (post-launch, driven by customer demand)

| Feature | Schema readiness | Work required |
|---|---|---|
| **Returning customer recognition** ("Hi Mike, your usual?") | `customers` table has `total_orders`, `total_spent`, `last_seen_at` | Prompt change + customer lookup in `vapi_call_start` Edge Function |
| **Analytics dashboard** | All data captured (orders, calls, payments, SMS) | SQL views + React page in admin app |
| **Printer integration** | Additive: `printed_at` on orders, `print_order` Edge Function | Star CloudPRNT or Epson ePOS-Print HTTP integration |
| **Scheduled / future orders** | `requested_for` column exists on `orders` | Kitchen display logic for time-delayed surfacing; agent prompt update |
| **Multi-location per restaurant** | `locations` table is first-class; `location_id` on orders | Admin dashboard location management; kitchen display routing |

### Medium-Term

| Feature | Notes |
|---|---|
| **Marketing SMS campaigns** | `marketing_sms_consent` and `marketing_consent_at` fields ready; needs `marketing_campaigns` table and TCPA compliance flow |
| **Web ordering** | Order schema supports `source = 'web'`; build a customer-facing web menu that writes to the same order pipeline |
| **Order modifications after submission** | Hard problem (refunds, kitchen state). v1 workaround: refund + new order |
| **Staff role granularity** | Current `owner/manager/staff` enum; migration needed for new roles |

### Long-Term

| Feature | Notes |
|---|---|
| **Multi-channel customer identity** | Separate `customer_identities` layer stitching records across restaurants — sits above `customers` table |
| **Multi-currency support** | Requires `currency` column on `orders` and `restaurants`; currently USD-only |
| **White-label / reseller program** | Multi-tenancy is already first-class; needs billing/provisioning layer |
| **Dine-in ordering at the table** | Different payment flow (tip handling, table-linked orders); reservations provide the seating foundation |
| **Visual floor plan / table map** | Drag-and-drop table layout editor; real-time occupancy view for hosts |
| **Waitlist management** | Walk-in queue with estimated wait times; SMS notification when table is ready |
| **Reservation deposits** | Stripe pre-auth or deposit collection for large parties to reduce no-shows |
| **No-show analytics** | Reporting on no-show rates, average turn times, peak hours; data is already captured |

---

## 11. Cost Estimates

### Per-Order Variable Costs (estimated, 2026 rates)

| Service | Cost per order | Notes |
|---|---|---|
| Vapi (voice orchestration) | $0.08–0.15 | Depends on call duration; includes STT + LLM + TTS |
| Twilio (telephony) | ~$0.02 | Inbound call minutes |
| ElevenLabs (TTS via Vapi) | Included in Vapi | Bundled |
| Twilio SMS | ~$0.01 | Payment link + status updates |
| Stripe | 2.9% + $0.30 | Standard processing fee; passed to restaurant or absorbed in platform fee |
| **Total variable** | **~$0.11–0.18 + Stripe %** | Per completed order |

### Per-Reservation Variable Costs (estimated, 2026 rates)

| Service | Cost per reservation | Notes |
|---|---|---|
| Vapi (voice orchestration) | $0.05–0.10 | Reservation calls are shorter than order calls |
| Twilio (telephony) | ~$0.01 | Shorter call duration |
| Twilio SMS | ~$0.02 | Confirmation + reminder (2 messages) |
| **Total variable** | **~$0.08–0.13** | Per confirmed reservation, no Stripe fee |

### Knowledge Base Variable Costs (estimated, 2026 rates)

| Service | Cost | Notes |
|---|---|---|
| OpenAI embedding — indexing | ~$0.02 per 1M tokens | One-time per source save/edit; typical restaurant corpus (~20K tokens) costs a fraction of a cent to embed end-to-end |
| OpenAI embedding — query | ~$0.0000002 per call | Embedding the caller's question at ~10–20 tokens; effectively free |
| pgvector search | Included in Supabase | No marginal cost |
| **Total variable** | **negligible** | KB lookups do not meaningfully change the per-call cost profile |

### Fixed Monthly Costs

| Service | Cost | Notes |
|---|---|---|
| Twilio phone number | $1.15/mo per number | One per restaurant |
| Supabase (Pro) | $25/mo | Shared across all restaurants |
| Cloudflare Workers | $0 | Free tier covers v1 scale (100k req/day/Worker); $5/mo floor on Workers Paid if limits grow |
| Sentry | Free tier | Sufficient for v1 volume |
| Vapi | Usage-based | No monthly minimum |

### Pricing Implication

At ~$0.15/order variable cost and 500 orders/month for a restaurant, the per-restaurant cost is ~$75–100/month including the phone number. A SaaS price of $199–299/month plus a small per-order fee is viable while leaving margin for the platform fee on Stripe transactions.

---

## Appendix A: Schema Reference

Full database schema: `developer/dialtone-schema.sql` (includes `knowledge_sources` and `knowledge_chunks` tables, `pgvector` extension, HNSW index)
Schema design notes: `developer/dialtone-schema-notes.md`
Voice agent prompt + tool schemas: `developer/dialtone-vapi-prompt.md` (includes `lookup_knowledge` tool)
Tech stack rationale: `developer/dialtone-tech-stack.md` (includes Knowledge base & RAG section)
