# DialTone - Functional Process Flow

```mermaid
flowchart TD
    caller([Customer calls restaurant number]) --> twilio_voice[Twilio routes voice call]
    twilio_voice --> vapi[Vapi assistant handles conversation]
    vapi --> intent{Customer intent}

    admin_updates[Owner or manager updates menu, hours, delivery rules, and knowledge base] --> db[(Supabase Postgres with RLS)]
    db --> menu_tool[Tool: get_menu]
    db --> availability_tool[Tool: check_availability]
    db --> kb_tool[Tool: lookup_knowledge]

    intent -->|Place order| menu_tool
    menu_tool --> add_item[Tool: add_item_to_order or remove_last_item]
    add_item --> finalize[Tool: finalize_order]
    finalize --> pending_order[Create order with pending_payment status]
    pending_order --> payment_link[Create Stripe payment link]
    payment_link --> sms_link[Send payment link by Twilio SMS]
    sms_link --> customer_pay[Customer opens Stripe Checkout and pays]

    stripe_webhook[Stripe payment webhook arrives] --> payment_events[Log payment event and enforce idempotency]
    payment_events --> paid_status[Update order status to paid]
    paid_status --> realtime[Supabase Realtime emits order event]
    realtime --> kitchen_board[Kitchen board receives the new paid order]
    kitchen_board --> prep_flow[Staff moves order through preparing, ready, and completed]
    prep_flow --> optional_sms[Optional order status SMS updates]

    intent -->|Book reservation| availability_tool
    availability_tool --> slot{Requested slot available}
    slot -->|Yes| create_res[Tool: create_reservation]
    create_res --> res_sms[Send reservation confirmation SMS]
    res_sms --> host_view[Reservation appears in admin and host view]
    slot -->|No| alt_slots[Offer alternate times]
    alt_slots --> vapi

    intent -->|Ask general question| kb_tool
    kb_tool --> kb_match{Relevant knowledge found}
    kb_match -->|Yes| answer[Answer from retrieved restaurant knowledge]
    kb_match -->|No| fallback[Decline gracefully and offer order or reservation help]
```