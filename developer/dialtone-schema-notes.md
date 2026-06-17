# DialTone — Schema Notes

Companion document to `dialtone-schema.sql`. Explains the design decisions, how the pieces fit together, and what to watch out for when building against it.

**Last updated:** June 17, 2026
**Schema version:** v1

---

## Design principles

A few rules the schema follows consistently. Worth internalizing before reading the tables:

- **Every tenant-scoped row carries `restaurant_id`.** Not derivable via joins, not implicit — explicit on every table. This makes RLS policies trivial and prevents "how did this order end up on the wrong kitchen display?" bugs.
- **UUIDs everywhere, `gen_random_uuid()` as default.** No sequential IDs leaking business info ("we've done 47 orders this week" from order #1047).
- **Money is always `*_cents` as integer.** No `numeric`, no floats. Stripe works in cents, taxes round cleanly, no floating-point drift.
- **Snapshots on historical records.** Orders carry a copy of the item name, price, and modifier details at order time. Changing the menu tomorrow doesn't rewrite yesterday's orders.
- **Soft delete where it matters, hard delete where it doesn't.** `is_active` on menu items and staff (so historical orders still reference them). Cascade deletes where orphaned rows would be meaningless (modifier options when their group is deleted).
- **`service_role` bypasses RLS by design.** Edge Functions handling webhooks write with elevated privileges. Client code (staff dashboard, kitchen tablet) always goes through RLS.

---

## Core tenancy

### `restaurants` → `locations` → `staff`

The tenancy model is a three-layer structure:

- A **restaurant** is the top-level tenant — it owns a Stripe Connect account, a Twilio phone number, a brand.
- A **location** is a physical site — address, delivery settings, hours. V1 always creates exactly one location per restaurant (`is_primary = true`), but the schema is multi-location ready.
- **Staff** are Supabase auth users linked to a restaurant with a role (`owner` / `manager` / `staff`).

### Why locations are separate from restaurants

It would be simpler to put the address directly on the restaurant. Resisted that because:

1. Multi-location is the #1 feature request for any restaurant SaaS. Baking location into the tenant row means a painful migration when the first paying customer asks for it.
2. Delivery radius and hours are location-level concerns, not brand-level. A chain with three stores has three different delivery zones.
3. Orders need `location_id` anyway — which kitchen tablet shows this order? Having locations as first-class makes that obvious.

### The `user_restaurant_ids()` helper

Every RLS policy starts with `restaurant_id in (select user_restaurant_ids())`. That function returns the set of restaurants the current authenticated user belongs to.

Two things to notice:

- It's `SECURITY DEFINER` — meaning it runs with the function owner's permissions, not the caller's. This is deliberate. Without it, the policy on `staff` would prevent the function from reading the `staff` table to determine restaurant membership. Classic chicken-and-egg.
- It's `STABLE` — Postgres caches the result within a statement, so a query with 100 RLS-protected rows doesn't run this 100 times.

This is the single most important helper in the schema. Every policy depends on it.

### Platform tiers and entitlements

`restaurants.tier` is the platform-owned tier signal (`pilot` / `starter` / `pro` / `enterprise`). Feature access is resolved in two layers:

1. **Entitlement:** tier default, optionally overridden by `restaurant_entitlement_overrides`.
2. **Operational toggle:** the existing restaurant/location/rules flag controlled by the operator, such as `beverage_console_enabled`, `delivery_enabled`, `reservations_enabled`, or the effective knowledge-base readiness gate.

Both must be true for a gated feature to run. The shared resolver in `packages/shared/src/entitlements.ts` is the application source of truth for the tier matrix; database overrides are intentionally sparse exceptions, not a duplicate matrix.

`platform_admins` records platform super-user identities and backs `is_platform_admin()`, but it does **not** bypass tenant RLS in the foundation migration. Cross-tenant platform-admin access is a separate security-sensitive phase.

---

## Menu structure

### Four-level hierarchy

```
restaurants
  └─ menu_categories        (Pizzas, Salads, Drinks)
      └─ menu_items         (Margherita, Pepperoni)
          └─ modifier_groups   (Size, Toppings, Sauces)
              └─ modifier_options   (Large, Pepperoni, Marinara)
```

### Why full modifier support from day one

Decided in the planning conversation: going with Toast/Square-level flexibility rather than simple size-and-options. The reasoning was that retrofitting modifier structure after real orders exist is painful — referential changes cascade through order history.

The schema supports every realistic modifier pattern:

| Pattern | Config |
|---|---|
| Required single choice ("pick a size") | `is_required=true, min=1, max=1` |
| Optional single choice ("add a drink?") | `is_required=false, min=0, max=1` |
| Required multi-select ("pick 2 sides") | `is_required=true, min=2, max=2` |
| Optional multi-select ("up to 5 toppings") | `is_required=false, min=0, max=5` |
| Free multi-select ("which sauces on side") | `is_required=false, min=0, max=99` |

### Price deltas can be negative

`price_delta_cents` is a signed integer. A "Small" size can be `-200` cents relative to the base price. This is deliberate — the alternative (modeling each size as a separate menu item) multiplies the menu management burden for the restaurant.

### The "86'd" pattern

`is_available` is separate from `is_active`:

- `is_active = false` → soft delete; item is gone, old orders still reference it.
- `is_available = false` → "we're out of this for tonight"; comes back tomorrow with a tap.

Both menu items and modifier options have this. The Vapi agent should respect `is_available` when offering items — the menu fetch endpoint filters on it.

---

## Customers

### Level 3 schema, Level 2 behavior

The decision from planning: the `customers` table exists from day one with full fields (first_seen, last_seen, total_orders, total_spent, marketing consent), but v1 behavior stops at Level 2 — the agent captures a name per call and doesn't use history yet.

Turning on Level 3 ("Hi Mike, welcome back — would you like your usual?") is entirely a prompt change plus a customer lookup in the menu-fetch Edge Function. Zero schema work. This is the modularity selling point for the SaaS pitch.

### Why `unique (restaurant_id, phone)` and not just `unique (phone)`

Same phone number at two different restaurants = two different customer records. Intentional, for two reasons:

1. **Data isolation.** Restaurant A has no business knowing that this customer orders from Restaurant B.
2. **Historical stats are per-relationship.** "Total spent" means "total spent *at this restaurant*" — that's what the restaurant owner cares about.

If multi-channel identity (Level 5) ever gets built, it sits *above* this table as a separate `customer_identities` layer that stitches matching records together. Not the job of this table.

### Phone numbers are E.164

All phones stored in E.164 format (`+19015551234`). Normalization happens in the Edge Function before insert — clients and the Vapi agent should never store raw local-format numbers. Makes Twilio integration painless and deduplication reliable.

### Marketing consent hooks

`marketing_sms_consent` and `marketing_consent_at` are present but unused in v1. When Level 4 (marketing campaigns) ships, these fields plus a separate `marketing_campaigns` table is all that's needed. The TCPA compliance story hangs on these timestamps — **never send marketing SMS without a true value and a timestamp recording the moment consent was given**.

---

## Orders — the main event

### The status flow

```
pending_payment → paid → preparing → ready → completed
                    ↓        ↓         ↓
                cancelled cancelled cancelled
```

Plus a `failed` terminal state for payment failures or abandoned orders.

### Kitchen only sees `paid` and beyond

This is enforced at the app layer (the kitchen tablet's Supabase query filters `status in ('paid', 'preparing', 'ready')`), not in the database. Rationale: test orders and manual orders need to skip the payment step, and that's easier with app-layer filtering than with extra columns or views.

### Denormalized customer info

`customer_phone` and `customer_name` are duplicated on `orders` even though `customer_id` points to the customers table. Intentional:

- If a customer's name is corrected later ("actually it's Mike, not Mack"), old orders still show what the kitchen printed that night.
- If a customer record is deleted for privacy reasons, orders are orphaned gracefully (`customer_id` → null) without losing what the kitchen needed.

### Money fields

Six money columns on `orders`:

- `subtotal_cents` — sum of line items before tax and fees
- `tax_cents` — calculated at order time (see note below)
- `delivery_fee_cents` — copied from location's setting at order time
- `tip_cents` — pickup usually 0; delivery or dine-in later may be non-zero
- `total_cents` — what Stripe charges; should equal subtotal + tax + delivery_fee + tip

Discrepancies between `total_cents` and the computed sum should raise alarms in the Edge Function before the order is written. Never trust the voice agent to do arithmetic.

### Tax calculation is not in the schema

Flagged in the handoff notes: `tax_cents` is a column but nothing computes it. The recommended path is a `tax_rate_bps` column on `restaurants` (basis points — 7.5% = 750) and tax computation in the order-creation Edge Function. Not added yet because tax rules vary by jurisdiction and "flat rate per restaurant" is a v1 simplification that not every client will accept.

### `stripe_payment_intent_id` vs `stripe_checkout_session_id` vs `stripe_payment_link_id`

Three Stripe IDs, because Stripe's API surface isn't clean about which you'll have when:

- **Payment Link** is created first; you get a `stripe_payment_link_id`.
- When the customer opens the link, Stripe creates a **Checkout Session** under the hood; webhooks reference `stripe_checkout_session_id`.
- When payment succeeds, a **Payment Intent** is the record that proves the money moved; `stripe_payment_intent_id` is the one you want for refunds and reconciliation.

Store all three as they become known. The `paid_at` timestamp is set when the `payment_intent.succeeded` webhook fires.

### `vapi_call_id` for traceability

Every voice order carries the Vapi call ID. This is critical for debugging "what did the customer actually say?" — it links the order to the `voice_calls` row with the transcript and recording URL. You *will* need this within the first week of real usage.

### `requested_for` is a hook, not a feature

Null in v1 (everything is ASAP). When scheduled orders ship, this field holds the customer's requested pickup/delivery time. Kitchen display will then need logic to surface orders 20 minutes before `requested_for`, not at `paid_at`. Not v1.

---

## Order items and modifiers

### Snapshot everything

Every `order_items` row carries `name` and `base_price_cents` snapshots. Every `order_item_modifiers` row carries `group_name`, `option_name`, and `price_delta_cents` snapshots.

Why: the menu will change. Prices will go up. Items will be renamed or deleted. None of that should mutate historical orders — the kitchen printed a receipt that said "Large Pepperoni — $18.50", and the orders table needs to reflect that forever.

The foreign keys to `menu_items`, `modifier_options`, and `modifier_groups` are `on delete set null` specifically so a deleted menu item doesn't nuke the order history.

### `line_total_cents` is denormalized

Could be computed from `base_price_cents * quantity + sum(price_delta_cents)`. Stored explicitly anyway because:

1. It should match exactly what Stripe charged. One source of truth beats two sources that *should* agree.
2. Aggregates across historical orders ("what's our revenue?") become a single column sum instead of a join.

The Edge Function computes it at insert time. Always verify the computed value matches the sum of parts before writing.

---

## Reservations

Phone-based reservations live alongside orders as a first-class tenant-scoped entity. Three tables carry the feature: `dining_tables`, `reservation_rules`, and `reservations`.

### Three tables, not one

It would be simpler to stuff booking constraints onto `locations` and model tables as a JSON column. Resisted both:

1. **`dining_tables` is its own table** because tables have meaningful attributes of their own — capacity, tags (patio / booth / bar / window), active/inactive. A host's "do you have outdoor seating?" question is answerable only if tags are first-class.
2. **`reservation_rules` is its own table** because the rule set is wide (lead times, duration, slot interval, covers-per-slot cap, reminder window) and these are the knobs that change as a restaurant learns its own booking patterns. Keeping them separate from `locations` avoids polluting the location row with booking policy.

Unique constraint on `reservation_rules.location_id` enforces the 1:1 relationship. v1 writes exactly one rules row per location.

### `table_id` is null until the guest is seated

Deliberate — and counterintuitive if you've only used OpenTable. Real hosts don't pre-assign tables at booking time; they optimize the room on the day based on walk-ins, actual turn times, and who shows up. Assigning a table to a future booking is work that gets thrown away the moment a larger walk-in party arrives.

So: `create_reservation` writes `table_id = null, status = 'confirmed'`. When the host hits "seat" in the dashboard, they pick a table and the row transitions to `status = 'seated', table_id = <chosen>`.

### `duration_minutes` is copied at booking time, not looked up

`reservation_rules.default_duration_minutes` is the source, but the reservation row carries its own `duration_minutes`. Same reason as menu-item snapshots on order rows: changing the rule tomorrow (bumping 90 min to 120 min) should not silently widen yesterday's existing reservations and create false conflicts.

### Double-booking prevention requires `SELECT ... FOR UPDATE`

RLS does not help here. Two concurrent calls on two phones can both pass availability checks against the same slot if each reads-then-writes without locking. The `vapi_create_reservation` Edge Function must:

1. Begin a transaction.
2. `SELECT ... FOR UPDATE` over conflicting reservations in the window `[requested_for, requested_for + duration_minutes)` for the target `location_id`.
3. Recheck table capacity and `max_covers_per_slot` inside the lock.
4. Insert or reject.

The partial index `reservations_location_time_idx` (where `status not in ('cancelled', 'no_show')`) makes the availability query fast — cancelled and no-show rows don't need to be scanned during slot conflict checks.

### The reservation status flow

```text
confirmed → reminded → seated → completed
    ↓          ↓         ↓
cancelled  cancelled  no_show
```

- `confirmed` — fresh booking; the default state after `create_reservation`.
- `reminded` — reminder SMS has fired (set by the scheduled reminder job).
- `seated` — host has seated the party; this is when `table_id` gets assigned and `seated_at` is set.
- `completed` — party has left; host sets this when turning the table.
- `no_show` — terminal; party never arrived. Important for future analytics.
- `cancelled` — cancelled by guest (via phone re-call or future SMS reply) or by staff.

`seated`, `completed`, `no_show` are host-set from the admin dashboard. `reminded` is set by a scheduled job (pg_cron recommended). `cancelled` comes from the voice agent's `cancel_reservation` tool or manual staff action.

### Denormalized customer fields (same pattern as orders)

`customer_phone` and `customer_name` are duplicated on `reservations` just like on `orders`. Same rationale: if the customer record is edited later or deleted for privacy, the host's reservation list still shows what was booked. `customer_id` is a nullable FK that gets set when the phone matches an existing `customers` row.

### `dining_tables.tags` for seating preferences

Stored as `text[]` (not JSON) — Postgres array operators (`&&`, `@>`) are the right fit for "does this table match any of the preferred tags?" queries. The voice agent's `check_availability` tool accepts an optional `seating_preference` argument that filters by tag. "Do you have outdoor seating?" becomes a SQL filter, not a prompt gamble.

### Realtime is on `reservations`

The host-facing reservations view in the admin dashboard subscribes to the `reservations` table via Supabase Realtime, scoped by `restaurant_id` — same pattern as the kitchen display for orders. New bookings appear live on the host's screen without polling.

### Not v1

- Drag-and-drop visual table layout / floor map.
- Automatic table-assignment suggestions.
- Waitlist management.
- Reservation deposits (Stripe pre-auth).
- Analytics (no-show rate, turn time, peak hours). The data is captured; the reporting UI isn't.

---

## Knowledge base (RAG)

Two tables: `knowledge_sources` (owner-facing content) and `knowledge_chunks` (retrieval-facing embeddings). The voice agent answers general questions ("do you have gluten-free options?", "where can I park?", "do you cater?") by retrieving chunks and composing from them — never from pretrained knowledge.

### Why two tables

Sources are what the owner edits — one row per document or FAQ entry. Chunks are what the retrieval layer queries — N rows per source, each with a `vector(1536)` embedding. Keeping them separate means:

1. **Editable unit ≠ retrieval unit.** A 1500-token catering policy becomes three or four chunks for better recall, but the owner still sees and edits a single document.
2. **Re-indexing is a delete-then-insert on chunks only.** The `knowledge_sources` row keeps its id across edits, which matters for activity-log traceability ("this answer came from the catering policy").
3. **RLS scope is clean.** Both tables carry `restaurant_id`; both policies use `user_restaurant_ids()`. No joins required to enforce tenancy on retrieval.

### Indexing flow

Triggered on source insert or update (application side — the Edge Function, not a DB trigger, since embedding requires an external API call):

1. Flip `knowledge_sources.index_status` to `indexing`.
2. Delete existing chunks for the source (`delete from knowledge_chunks where source_id = ...`).
3. Chunk the body — by heading if the content has headings, else ~500-token windows with ~50-token overlap.
4. Embed each chunk via OpenAI `text-embedding-3-small` (1536 dims, $0.02 per 1M tokens).
5. Insert chunks with their ordinal `chunk_index` (0-based, unique per source).
6. On success: flip `index_status` to `ready`, set `indexed_at = now()`.
7. On failure: flip `index_status` to `error`, populate `index_error` with the message.

The admin UI polls `index_status` to show indexing progress.

### Retrieval flow

The `vapi_lookup_knowledge` Edge Function:

1. Takes the caller's raw question.
2. Embeds it via the same model (`text-embedding-3-small`).
3. Runs cosine similarity search:

   ```sql
   select content, (1 - (embedding <=> $1)) as similarity
     from knowledge_chunks
    where restaurant_id = $2
    order by embedding <=> $1
    limit 3;
   ```

4. Filters by similarity threshold (default 0.7). If nothing clears, returns an empty result set — the agent prompt translates this to "I don't have that information".
5. Logs the question, top similarity score, and returned chunk IDs to `voice_calls.raw_payload` for audit.

### HNSW index, cosine distance

The index is `using hnsw (embedding vector_cosine_ops)`. HNSW outperforms IVFFlat on read-heavy, small-to-medium corpora — which matches this workload (tens to low-thousands of chunks per restaurant, read on every general-question tool call). Cosine distance is the correct metric for normalized OpenAI embeddings.

pgvector's `<=>` operator returns cosine *distance* (0 = identical, 2 = opposite). The retrieval query converts to *similarity* with `1 - (embedding <=> query)`.

### Embedding model is a config constant

The model (`text-embedding-3-small`, 1536 dims) is hard-coded into the Edge Function. Swapping to `voyage-3` (1024 dims) or `text-embedding-3-large` (3072 dims) later requires:

1. Changing the `vector(1536)` column dimension (a migration).
2. Re-embedding the full corpus (a one-shot batch job per restaurant).
3. Rebuilding the HNSW index.

Doable, not trivial. v1 commits to `text-embedding-3-small` because it's cheap, ubiquitous, and good enough.

### Why `knowledge_chunks` is read-only in RLS

The policy on `knowledge_chunks` is `select`-only for authenticated users. Writes happen exclusively from the `knowledge_reindex` Edge Function using `service_role`. Rationale: chunks are derived data. Owners edit sources, not chunks. Letting the client write chunks directly would invite drift between source body and embeddings.

### No service_role bypass on search — but it's still fine

The `vapi_lookup_knowledge` Edge Function runs with `service_role` and reads across tenants without RLS. It's responsible for filtering by `restaurant_id` in its SQL query — the `restaurant_id` comes from the Vapi call context (looked up from the Twilio destination number at call start) and is not caller-supplied. This is the same trust model as every other `vapi_*` Edge Function.

### Knowledge base deferred features

- Auto-ingestion from a restaurant's website (crawl + chunk).
- Menu item description auto-sync from `menu_items.description`.
- Multi-language knowledge bases (would need per-chunk language tagging and retrieval filtering).
- Feedback loop ("was this answer correct?") to drive content improvement.
- Semantic re-ranking with a cross-encoder after initial retrieval.

---

## Observability tables

Three tables exist purely for debugging and monitoring. Read-only for staff, written by Edge Functions with `service_role`.

### `payment_events`

Every Stripe webhook event is logged here, raw. The unique constraint on `stripe_event_id` is how idempotency works — Stripe retries webhooks, and duplicate processing must be safe. If a webhook arrives and the event ID is already in this table, the handler returns immediately.

### `sms_messages`

Every outbound SMS (and eventually inbound, if reply handling ships). `twilio_sid` gets patched in after the Twilio API call succeeds. `twilio_status` is updated from Twilio status webhooks. The `sent_at` / `delivered_at` / `error_code` columns answer the inevitable "the customer says they didn't get the link" question.

Critical field: `purpose`. Knowing which SMSes were payment links vs status updates vs marketing is what makes the debug flow sane.

### `voice_calls`

Vapi call log. Holds the transcript, recording URL, duration, cost, and the raw Vapi payload. Linked to the resulting order via `order_id` (nullable — not every call produces an order; someone might hang up).

The `cost_cents` column is the one to watch — it's how you answer "what does a voice order actually cost us?" when pricing the SaaS. Expect $0.08–0.15 per call with Vapi + ElevenLabs + Twilio at current 2026 rates.

---

## RLS — the policy model

### One pattern, applied consistently

Almost every tenant-scoped table has the same policy:

```sql
create policy <table>_all on <table>
  for all to authenticated
  using      (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));
```

Staff can read and write rows belonging to restaurants they're on. That's it.

### Exceptions to the pattern

A few tables break the pattern for specific reasons:

- **`restaurants`**: select is standard; update is restricted to `owner` role only. Staff shouldn't be able to change the restaurant's Stripe account or Twilio number.
- **`staff`**: select allows users to see their own row *plus* other staff in their restaurants. Modifications (`for all`) are restricted to owners — only an owner can invite, promote, or deactivate staff.
- **`payment_events`**, **`sms_messages`**, **`voice_calls`**: staff can `select` only. Writes happen exclusively via `service_role` from Edge Functions. This prevents client code from ever injecting fake payment confirmations or SMS log entries.

### `service_role` bypasses RLS — that's the point

Edge Functions (Vapi webhook, Stripe webhook, Twilio webhook, SMS sender) use the `service_role` key and skip all policies. This is correct:

- Webhooks don't have an authenticated user session; they're called by external systems.
- They need to write to tables across tenant boundaries (Stripe webhook for Restaurant A, then for Restaurant B — same function, different rows).
- They must be trusted by the schema because they're the trusted layer enforcing business logic.

**Never expose `service_role` to client code.** Only in Edge Function environment variables.

### RLS is not a substitute for app-layer validation

RLS prevents a malicious authenticated user from reading another tenant's data. It does **not** prevent:

- A staff member at Restaurant A modifying Restaurant A's menu in ways the owner wouldn't want
- A malformed modifier selection violating a group's `min_selections` / `max_selections`
- A negative `price_delta` that makes an order total negative
- A race condition where two staff mark the same order "preparing" simultaneously

Those are app-layer and Edge-Function concerns. RLS is the last line of defense, not the only line.

---

## Realtime

The kitchen tablet relies on Supabase Realtime to get orders pushed as they land. Three tables need to be in the realtime publication:

```sql
alter publication supabase_realtime add table orders;
alter publication supabase_realtime add table order_items;
alter publication supabase_realtime add table order_item_modifiers;
```

These are in the SQL as comments, not executable statements, because they need to be run after initial migration and can fail silently if the publication doesn't exist yet (fresh Supabase project vs. existing one).

The kitchen tablet's subscription filter should be something like:

```ts
supabase
  .channel('kitchen-orders')
  .on('postgres_changes', {
    event: '*',
    schema: 'public',
    table: 'orders',
    filter: `restaurant_id=eq.${restaurantId}`
  }, handler)
  .subscribe()
```

RLS still applies to realtime — staff only get change events for their own restaurants.

---

## Indexes — what's there and why

Indexes added deliberately, not speculatively:

| Index | Query it supports |
|---|---|
| `orders(restaurant_id, status)` | Kitchen display filter |
| `orders(location_id, status)` | Multi-location kitchen display |
| `orders(restaurant_id, created_at desc)` | Order history view |
| `orders(vapi_call_id)` | Linking calls to orders for debugging |
| `menu_items(category_id)` | Menu rendering |
| `modifier_groups(menu_item_id, sort_order)` | Menu rendering |
| `modifier_options(modifier_group_id, sort_order)` | Menu rendering |
| `customers(restaurant_id, phone)` | Vapi customer lookup |
| `staff(user_id)`, `staff(restaurant_id)` | Auth lookups in every RLS policy |

Things *not* indexed yet, on purpose:

- Text search on menu items — add when search is a feature
- `voice_calls(vapi_call_id)` beyond the unique constraint — unique constraint already creates a usable index
- `sms_messages(customer_id)` — low-cardinality until marketing campaigns exist

Premature indexes are a subtle form of technical debt. Add them when a slow query demands it.

---

## Known gaps / future work

- **Tax calculation** — column exists, no computation logic. Add `tax_rate_bps` to `restaurants` + compute in Edge Function.
- **Scheduled orders** — `requested_for` column is a hook. Kitchen display logic doesn't support time-delayed surfacing yet.
- **Order modifications after submission** — no schema support. Refund + new order is the v1 workaround.
- **Multi-location per restaurant** — schema supports it; admin dashboard and kitchen router logic don't yet.
- **Staff roles beyond owner/manager/staff** — enum is fixed; adding new roles is a migration.
- **Printer integration** — no columns yet. Additive when needed (`printed_at` timestamp on orders, `print_target_id` maybe).
- **Customer identity Levels 4 and 5** — marketing campaigns, multi-channel identity. Positioned as add-on modules; schema is ready for the first without changes.
- **Internationalization of money** — everything assumes USD cents. Multi-currency needs a `currency` column on orders and restaurants.

---

## Migration strategy

The SQL file is a single migration. For Supabase projects, the recommended flow:

1. Create a fresh Supabase project (dev environment).
2. Copy `dialtone-schema.sql` into `supabase/migrations/0001_initial.sql` in your repo.
3. `supabase db push` to apply.
4. Run the realtime publication statements manually in the SQL editor.
5. Seed a dev restaurant, location, and staff user for local development.

For staging and prod, repeat with separate Supabase projects. Never point dev Vapi or dev Stripe keys at the prod database — this is why three environments exist.
