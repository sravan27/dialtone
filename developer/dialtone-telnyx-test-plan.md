# DialTone — Telnyx + Vapi Migration Test Plan

**Owner:** Steve
**Target:** DialTone v1.0 (voice ordering)
**Stack under test:** Telnyx SIP trunk → Vapi → ElevenLabs TTS + Vapi STT → DialTone backend
**Goal:** Validate that Telnyx + Vapi delivers equal or better voice AI quality than Twilio + Vapi for restaurant ordering, and that the switch is production-ready before first paying customer.

---

## Test environment

**Required before testing:**
- [ ] Telnyx account fully verified (Level 2 complete — start this today, it can take days)
- [ ] One test DID provisioned on Telnyx
- [ ] SIP trunk pointed at Vapi, using **IP address** not FQDN (Vapi's Telnyx integration returns 400 on `sip.telnyx.com`)
- [ ] Vapi assistant wired to the Telnyx number, configured with a real pizza-ordering system prompt
- [ ] Parallel Twilio + Vapi setup still live for A/B comparison
- [ ] Test menu loaded: ~20 items, 3 sizes, 5+ toppings, specials, modifiers
- [ ] Call recording enabled in Vapi for post-call review
- [ ] Logging/observability on: capture call SID, latency metrics, transcripts, DTMF events

**Required test devices (call FROM these):**
- [ ] iPhone on cellular (not WiFi calling)
- [ ] Android on cellular
- [ ] Bluetooth headset paired to phone (AirPods, car Bluetooth)
- [ ] Landline if accessible (a hotel phone counts)
- [ ] VoIP softphone (Linphone, Zoiper) — represents other AI agents or call forwarders

**Required environments (call FROM these locations):**
- [ ] Quiet room (baseline)
- [ ] Car, engine running, windows down (drive-thru sim)
- [ ] Simulated restaurant noise (YouTube "busy restaurant ambience" playing nearby)
- [ ] Outdoor with wind
- [ ] Low signal area (one bar of cell service)

---

## Part 1: Barge-in testing

Target: AI stops talking within **300ms** of caller speech start. Acceptable ceiling: 500ms. Fail: >750ms.

### 1.1 Clean interrupt
- [ ] Call in from quiet room, iPhone cellular. Let AI start greeting, interrupt at word 2. Measure stop-talking latency.
- [ ] Same, interrupt at mid-sentence.
- [ ] Same, interrupt 1 word before end of AI utterance.
- [ ] Same test from Android cellular.
- [ ] Same test from Bluetooth headset.
- [ ] **Pass criteria:** All interrupts detected, AI stops within 500ms, 10/10 trials.

### 1.2 Noisy environment interrupt
- [ ] Call from car with engine running. Interrupt AI mid-greeting.
- [ ] Call with restaurant noise playing. Interrupt AI at 3 different points in conversation.
- [ ] **Check for false positives:** With noise playing, DON'T interrupt. Does the AI falsely detect speech and stop talking?
- [ ] **Pass criteria:** True interrupts detected >95% of the time. False positives <5% over a 2-minute AI monologue with noise.

### 1.3 Double-talk (stress test)
- [ ] Start talking the exact moment the AI starts its greeting. Does the AI yield, or do both parties talk over each other?
- [ ] Interrupt the AI, then stop abruptly mid-interruption. Does the AI resume correctly?
- [ ] **Pass criteria:** No deadlocks, no infinite "sorry, what was that?" loops.

### 1.4 Rapid back-and-forth (ordering flow)
Script a realistic order and run it at speed:
- [ ] "Large pepperoni" → AI: "Got it, anything—" → "That's it" → AI: "Confirm—" → "Yes"
- [ ] Measure end-to-end time for full order capture. Target: <45 seconds for a simple order.
- [ ] **Pass criteria:** All interrupts caught, no missed turns, order captured correctly.

### 1.5 "Never mind" / mid-turn change
- [ ] Start an order, interrupt mid-way with "wait, change that to a medium."
- [ ] Start an order, interrupt with "actually, never mind, start over."
- [ ] Start ordering, interrupt with "is this place open?" (off-topic)
- [ ] **Pass criteria:** LLM handles the state change gracefully. No order corruption.

### 1.6 Echo cancellation sanity check
This is where Telnyx's network should shine vs Twilio.
- [ ] Call from Bluetooth headset in a small room. Does the AI ever interrupt itself (thinking its own voice is you)?
- [ ] Call from speakerphone. Same test.
- [ ] **Compare against Twilio baseline:** Run the same test on the parallel Twilio trunk. Note any difference.
- [ ] **Pass criteria:** Zero self-interruption events in 5 minutes of AI-led conversation.

### 1.7 Vapi tuning parameters to record
Document the values that produce the best results. You'll need these for per-restaurant tuning later.
- [ ] `numWordsToInterruptAssistant`: tested values and chosen value
- [ ] `endpointing` settings: tested values and chosen value
- [ ] `backchannelingEnabled`: on/off decision
- [ ] `backgroundSound` (if any): chosen value
- [ ] VAD sensitivity: chosen value

---

## Part 2: DTMF testing

Target: 100% digit capture accuracy across all test devices.

### 2.1 Single-digit capture
Build a test flow: "Press a number from 1 to 9."
- [ ] Press 1-9 from iPhone cellular. Verify each digit received correctly. 3 trials each = 27 total.
- [ ] Same from Android cellular.
- [ ] Same from landline.
- [ ] Same from VoIP softphone.
- [ ] Same from Bluetooth headset.
- [ ] **Pass criteria:** 100% accuracy across all 135 presses.

### 2.2 Multi-digit sequences
"Enter your 10-digit phone number."
- [ ] Enter 5551234567 from each device. Verify full sequence received in order.
- [ ] Enter with deliberate pauses between digits (0.5s, 1s, 2s). Does Vapi correctly aggregate?
- [ ] Enter rapidly (mash the number).
- [ ] **Pass criteria:** 100% accuracy on sequence, no dropped or duplicated digits.

### 2.3 Long-press vs short-press
- [ ] Quick tap (~80ms hold) on each digit. Should register as 1 digit.
- [ ] Long hold (~500ms) on each digit. Should register as 1 digit, not multiple.
- [ ] **Pass criteria:** No duplicate digit events from long presses.

### 2.4 DTMF during AI speech (barge-in via keypad)
- [ ] While AI is mid-greeting, press 1. Does it trigger barge-in AND get captured as a digit event?
- [ ] Press # while AI is explaining specials. Expected behavior: AI stops, # is captured.
- [ ] **Pass criteria:** DTMF works as a parallel input channel; never requires voice to trigger first.

### 2.5 Mixed voice + DTMF in ordering flow
- [ ] "Tell me your order, then press # when done." Say order, press #. Order captured, # ends turn.
- [ ] "Press 1 for pickup, 2 for delivery." Press each. Verify routing.
- [ ] Say "I want pizza" then press 1 to confirm. Both should be captured.
- [ ] **Pass criteria:** Voice and DTMF can be used interchangeably or in combination without mode switching.

### 2.6 Credit card entry simulation (PCI pattern)
Even if Stripe Connect handles the actual payment, test the pattern you'll need for phone-based payment:
- [ ] "Enter your 16-digit card number." Enter 4242424242424242. Verify all 16 digits captured in order.
- [ ] Enter with 1 typo, then ##  to clear and re-enter (if you implement that flow). Verify clearing works.
- [ ] Verify card digits do NOT appear in logs or transcripts. Check Vapi call logs.
- [ ] **Pass criteria:** 100% digit accuracy; zero card data leakage into logs or transcripts.

### 2.7 DTMF reliability over degraded connections
- [ ] From low-signal area, press digits. Verify RFC 2833 events still arrive clean.
- [ ] From Bluetooth headset in moving car, press digits. Verify no codec mangling.
- [ ] **Pass criteria:** >98% digit accuracy even on degraded connections.

---

## Part 3: End-to-end ordering scenarios

These are full conversational flows, no isolated feature tests. Run each from at least 2 device types.

### 3.1 Happy path: simple order
- [ ] "Large pepperoni pizza, that's it, for pickup in 30 minutes."
- [ ] Verify: correct item, size, modifier, fulfillment type, timing captured.
- [ ] **Target:** <60s call duration, 100% accuracy.

### 3.2 Happy path: complex order
- [ ] 3 pizzas, different sizes, multiple toppings, one with half-and-half, one with extra cheese, plus drinks and sides.
- [ ] Verify every line item, modifier, and quantity.
- [ ] **Target:** <3min, 100% accuracy.

### 3.3 Order modification mid-flow
- [ ] Start order, add 2 items, then say "actually remove the second one."
- [ ] Start order, then "change the large to a medium."
- [ ] Start order, then "wait, do you have gluten-free crust?" (question mid-flow).
- [ ] **Pass criteria:** State tracked correctly, final order matches intent.

### 3.4 Menu navigation
- [ ] "What specials do you have?" → AI lists → Interrupt with selection.
- [ ] "What comes on the supreme?" → AI describes → "I'll take that."
- [ ] **Pass criteria:** Barge-in works on menu recitation; selections captured.

### 3.5 Accent / speech variation
Recruit 3-5 different people to call. Mix of:
- [ ] Non-native English speaker
- [ ] Southern US accent
- [ ] Fast talker
- [ ] Slow/deliberate talker
- [ ] Someone with a cold or hoarse voice
- [ ] **Pass criteria:** Order accuracy >90% across all speakers. Flag systematic failures.

### 3.6 DTMF accessibility fallback
- [ ] Call in, say nothing for 5 seconds. AI should offer keypad fallback.
- [ ] Drive the entire order with DTMF only (after triggering fallback mode).
- [ ] **Pass criteria:** Full order completable via keypad.

### 3.7 Call handoff / escalation
- [ ] Say "I want to talk to a human." Does Vapi route correctly to restaurant's phone?
- [ ] Say "transfer me" mid-order. Verify transfer works, context preserved or cleanly restarted.
- [ ] **Pass criteria:** Handoff works on first try, no dropped calls during transfer.

### 3.8 Hang-up detection
- [ ] Hang up mid-greeting. Verify Vapi registers hang-up within 2s.
- [ ] Hang up mid-order. Verify no zombie call in logs.
- [ ] Walk out of cell range mid-call. Verify clean teardown.
- [ ] **Pass criteria:** All hang-ups register within 3s, no orphaned sessions.

---

## Part 4: Failure modes & edge cases

### 4.1 Silence handling
- [ ] Call in, say nothing for 30s. AI should prompt, then eventually end call gracefully.
- [ ] Verify `endpointing` isn't firing too aggressively on natural pauses.

### 4.2 Background conversation
- [ ] Call in from room where someone else is talking (not to the AI). Does VAD pick up the wrong speaker?
- [ ] **Pass criteria:** AI doesn't respond to background speech.

### 4.3 Codec negotiation
- [ ] Test calls from devices that negotiate different codecs (Opus, G.711, G.722).
- [ ] Verify audio quality across each. Note any codec that produces worse STT accuracy.

### 4.4 Reconnection
- [ ] Briefly toggle airplane mode during a call. Does call survive or cleanly fail?
- [ ] **Pass criteria:** Clean failure with logged reason; no zombie sessions.

### 4.5 Concurrent calls
- [ ] Have 5 callers dial in simultaneously. Verify all get through, all get separate Vapi sessions.
- [ ] Have 10 callers dial in simultaneously. Verify trunk capacity holds.
- [ ] **Pass criteria:** No dropped calls or session crosstalk up to planned capacity.

---

## Part 5: Comparison against Twilio baseline

Run these same tests against the existing Twilio trunk. Record results side-by-side.

| Metric | Twilio result | Telnyx result | Winner |
|---|---|---|---|
| Barge-in latency (avg) | | | |
| Barge-in false positive rate (noisy env) | | | |
| Self-interruption events (5 min) | | | |
| DTMF accuracy (quiet) | | | |
| DTMF accuracy (degraded) | | | |
| Call setup time (dial to "hello") | | | |
| MOS score (subjective, 1-5) | | | |
| Cost per test call (actual billed) | | | |

**Decision rule:** If Telnyx is equal or better on all critical metrics (barge-in latency, DTMF accuracy, self-interruption) — ship it. If Telnyx is worse on any critical metric, file a Telnyx support ticket before cutover.

---

## Part 6: Pre-launch checklist

Before routing a real customer call:

- [ ] All Part 1-4 tests pass at agreed thresholds
- [ ] Telnyx vs Twilio comparison documented, Telnyx wins or ties on critical metrics
- [ ] Provider abstraction layer in code (so Twilio can be re-enabled in <1hr if needed)
- [ ] Call recording and transcript logging verified end-to-end
- [ ] PCI-safe DTMF path verified (no card data in logs)
- [ ] On-call runbook written: what to do if calls start failing in production
- [ ] Twilio account kept active (not deleted) for 30 days post-cutover as rollback option
- [ ] First restaurant notified of the cutover window and rollback plan

---

## Appendix: Metrics to capture for every test call

For every call during this test plan, log:
- Call ID / SID
- From number, to number
- Device type + network type (e.g. "iPhone 15, Verizon LTE")
- Call setup time (dial → audio path established)
- Time-to-first-word from AI
- Barge-in events: timestamp, stop-speaking latency
- DTMF events: timestamp, digit, duration
- STT confidence scores per utterance
- Any errors, dropped frames, or codec renegotiations
- Final call duration, end reason
- Subjective quality note (1-5)

Dump these to a CSV after each test session. You'll want the data when something goes wrong in production and you need a baseline to compare against.
