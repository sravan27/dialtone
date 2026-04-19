# DialTone — Functional Process Flow

End-to-end customer interaction: the three in-call intents (order, reservation, general question), the admin data plane that feeds every retrieval tool, and the payment + kitchen completion path after a successful order.

```mermaid
flowchart TD
    %% ===== Intake =====
    caller([Customer calls]) --> twilio[Twilio routes call]
    twilio --> vapi[Vapi voice assistant]
    vapi --> intent{Customer intent}

    %% ===== Admin data plane (feeds every retrieval tool) =====
    admin["Owner or manager edits menu / hours / delivery rules / knowledge base"] --> db[(Supabase Postgres with RLS)]

    %% ===== Ordering path =====
    intent -->|Place order| get_menu[get_menu]
    db --> get_menu
    get_menu --> add_item[add_item_to_order or remove_last_item]
    add_item --> finalize[finalize_order]
    finalize --> pending["Create order (status = pending_payment)"]
    pending --> pay_link[Create Stripe payment link]
    pay_link --> pay_sms[Send payment link via Twilio SMS]
    pay_sms --> customer_pay[Customer pays via Stripe Checkout]
    customer_pay --> webhook["Stripe webhook: payment_intent.succeeded"]
    webhook --> log_pay["Log payment event (idempotent)"]
    log_pay --> paid[Order status becomes paid]
    paid --> rt[Supabase Realtime emits change]
    rt --> kitchen[Kitchen board receives new paid order]
    kitchen --> prep["Staff advances status: preparing then ready then completed"]
    prep --> status_sms[Optional order-status SMS to customer]

    %% ===== Reservation path =====
    intent -->|Book reservation| avail[check_availability]
    db --> avail
    avail --> slot{Slot available?}
    slot -->|Yes| create_res[create_reservation]
    create_res --> res_sms[Send reservation confirmation SMS]
    res_sms --> host[Reservation appears in admin host view]
    slot -->|No| alt[Offer alternate times]
    alt --> vapi

    %% ===== Knowledge-base path =====
    intent -->|General question| kb[lookup_knowledge]
    db --> kb
    kb --> match{Relevant knowledge?}
    match -->|Yes| kb_ans[Answer from retrieved restaurant knowledge]
    match -->|No| kb_no[Honest decline; offer order or reservation]
```

## Related

- [developer/architecture-diagram.md](../developer/architecture-diagram.md) — runtime topology
- [developer/dialtone-vapi-prompt.md](../developer/dialtone-vapi-prompt.md) — voice agent tool contracts
- [docs/PRD-DialTone-2026-04-17.md](PRD-DialTone-2026-04-17.md) — v1 product scope
