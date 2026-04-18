```mermaid
flowchart LR
    subgraph channels
        caller
        sms_phone
    end

    subgraph externals
        twilio
        vapi
        stripe
        openai
        elevenlabs
    end

    subgraph apps
        admin
        kitchen
    end

    subgraph backend
        edge
        auth
        db
        realtime
        vector
    end

    subgraph observability
        sentry
    end

    caller --> twilio
    twilio --> vapi
    vapi --> elevenlabs
    vapi -->|tool calls| edge
    sms_phone --> stripe

    edge --> db
    edge --> vector
    edge --> twilio
    edge --> stripe
    edge --> openai

    stripe -->|payment_intent.succeeded webhook| edge

    admin --> auth
    kitchen --> auth
    admin --> db
    kitchen --> realtime
    db --> realtime
    realtime --> kitchen

    admin -->|menu, hours, KB saves| edge

    edge --> sentry
    admin --> sentry
    kitchen --> sentry

```