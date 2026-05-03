
Perfect. Building both now — the visual HTML diagram and the written breakdown.Click any node to ask a deeper question about that step. Here's the written breakdown to code against:

---

**Concept overview — the three layers**

Every DialTone call passes through three distinct layers: Telnyx handles the PSTN routing (the actual phone call), Vapi orchestrates the AI conversation (STT → LLM → TTS), and your Cloudflare Worker + Supabase handle the business logic (orders, consent, payments).

---

**Full call flow — all branches**

**Leg 1 — The conversation**
1. Customer calls the restaurant's DID number (hosted on Telnyx)
2. Telnyx routes the call to Vapi via SIP
3. Vapi spins up the STT/LLM/TTS pipeline, ElevenLabs voice kicks in
4. AI greets the customer using the restaurant's name
5. Customer speaks — Vapi transcribes in real time
6. **Decision: understood?**
   - **No (up to 2 times)** → AI asks for clarification using two-strike rule
   - **After 2 failures** → transfer to staff, log the attempt
   - **Hangup at any point** → call ends, logged, no order created
   - **Yes** → build the order (items + modifiers extracted from transcript)
7. AI reads back the full order — items, total, estimated pickup time

**Leg 2 — Consent**

8. AI requests verbal SMS consent using the scripted consent language logged in your Vapi prompt
9. **Decision: consent given?**
   - **Refused** → no SMS sent, route to staff to handle manually
   - **Given** → timestamp + consent logged in Supabase, proceed

**Leg 3 — Payment**

10. Stripe payment link generated and sent via Telnyx SMS
11. Customer opens link on their phone, completes payment
12. **Decision: payment result?**
    - **Failed** → retry SMS sent with new link
    - **Confirmed** → Stripe webhook fires to your Cloudflare Worker

**Leg 4 — Completion**

13. Worker writes order record to Supabase
14. Three things fire in parallel:
    - Kitchen ticket appears on `kitchen.dialtone.pro` display
    - SMS receipt sent to customer (order summary + total)
    - Order logged for analytics and restaurant reporting

---

**Key implementation notes for wiring this up:**

The consent log (step 9) must be written to Supabase *before* the SMS is sent — that's your compliance gate. The Vapi function tool `log_consent` should be the blocking step before `send_payment_link` is ever called. The two-strike clarification rule lives in your Vapi prompt system message, not in code — the LLM enforces it through conversation.
