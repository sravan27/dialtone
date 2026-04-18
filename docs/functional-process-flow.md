flowchart TD
    caller("s1") --> twilio_voice["s2"]
    twilio_voice --> vapi["s3"]
    vapi --> intent{"s28"}

    admin_updates["s4"] --> db["s5"]
    db --> menu_tool["s6"]
    db --> availability_tool["s7"]
    db --> kb_tool["s8"]

    intent -->|"s31"| menu_tool
    menu_tool --> add_item["s9"]
    add_item --> finalize["s10"]
    finalize --> pending_order["s11"]
    pending_order --> payment_link["s12"]
    payment_link --> sms_link["s13"]
    sms_link --> customer_pay["s14"]

    stripe_webhook["s15"] --> payment_events["s16"]
    payment_events --> paid_status["s17"]
    paid_status --> realtime["s18"]
    realtime --> kitchen_board["s19"]
    kitchen_board --> prep_flow["s20"]
    prep_flow --> optional_sms["s21"]

    intent -->|"s32"| availability_tool
    availability_tool --> slot{"s29"}
    slot -->|"s33"| create_res["s22"]
    create_res --> res_sms["s23"]
    res_sms --> host_view["s24"]
    slot -->|"s34"| alt_slots["s25"]
    alt_slots --> vapi

    intent -->|"s35"| kb_tool
    kb_tool --> kb_match{"s30"}
    kb_match -->|"s36"| answer["s26"]
    kb_match -->|"s37"| fallback["s27"]