import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CLOSED_GREETINGS,
  DEFAULT_GREETINGS,
  TONE_GUIDANCE,
  renderClosedGreeting,
  renderClosedPrompt,
  renderGreeting,
  renderPrompt,
} from '../../src/voice/prompt';
import { selectTools } from '../../src/voice/tools';
import type { PromptContext, ToneName } from '../../src/voice/types';

function baseContext(overrides: Partial<PromptContext> = {}): PromptContext {
  return {
    restaurant_name: "Sui's Sushi",
    location_summary: '512 N Clark St, Chicago',
    hours_today: 'open today 11am to 9:30pm',
    is_currently_open: true,
    delivery_enabled: true,
    delivery_radius: '5 miles',
    delivery_minimum: '$20',
    menu_summary: 'Appetizers, Sushi Rolls, Drinks',
    tone: 'warm_casual',
    reservations_enabled: true,
    max_party_size: 8,
    min_lead_time_minutes: 60,
    max_lead_time_days: 30,
    caller_phone: '+19015551234',
    caller_phone_spoken: '901, 555, 1234',
    known_customer_name: '',
    returning_customer: false,
    current_date: '2026-04-19 (Sunday)',
    knowledge_base_enabled: false,
    knowledge_categories: '',
    voice_discount_enabled: false,
    voice_discount_senior_bps: null,
    voice_discount_veterans_bps: null,
    agent_name: null,
    next_opening_label: null,
    voice_agent_closed_greeting: null,
    specials_summary: null,
    announce_specials_in_greeting: false,
    menu_schedule: null,
    ...overrides,
  };
}

describe('renderPrompt — branching sections', () => {
  it('renders OPEN when is_currently_open = true and CLOSED when false', () => {
    expect(renderPrompt(baseContext({ is_currently_open: true }))).toContain('Currently OPEN');
    expect(renderPrompt(baseContext({ is_currently_open: false }))).toContain('Currently CLOSED');
  });

  it('gates delivery offer on delivery_enabled (#336)', () => {
    // #336 reversed the unconditional pickup-only assertion from #147
    // once Phase 3 DoorDash Drive shipped. The Restaurant context +
    // Taking-the-order step now offer delivery when delivery_enabled
    // is true and fall back to the original pickup/dine-in-only copy
    // when false. Same prompt powers both branches; gate is a Mustache
    // {{#delivery_enabled}}/{{^delivery_enabled}} section pair.
    const enabled = renderPrompt(baseContext({ delivery_enabled: true }));
    expect(enabled).toContain('pickup, dine-in, or delivery');
    expect(enabled).toContain('Is this for pickup, dine-in, or delivery?');
    // Per-restaurant address collection guidance must surface when ON.
    expect(enabled).toContain('collect the dropoff address BEFORE');
    expect(enabled).toContain('read the WHOLE');
    expect(enabled).toContain('delivery fee is calculated when the customer opens the payment link');
    // finalize_order step calls out passing delivery_address.
    expect(enabled).toContain("'delivery_address'");
    expect(enabled).toContain('delivery_address_required');
    // No falsy-branch refusal copy when delivery is on.
    expect(enabled).not.toContain("we're not taking delivery orders over the phone");

    const disabled = renderPrompt(baseContext({ delivery_enabled: false }));
    expect(disabled).toContain('pickup or dine-in via the phone agent');
    expect(disabled).toContain('Are you ordering for pickup or to dine in?');
    expect(disabled).toContain("we're not taking delivery orders over the phone");
    // No address-collection or delivery_address copy on the OFF branch.
    expect(disabled).not.toContain('collect the dropoff address');
    expect(disabled).not.toContain("'delivery_address'");
  });

  it('includes reservations block and tools hint when reservations_enabled', () => {
    const on = renderPrompt(baseContext({ reservations_enabled: true }));
    expect(on).toContain('available for parties up to 8');
    expect(on).toContain('Booking a reservation');
    expect(on).toContain('check_availability');
  });

  it('omits reservations block when reservations_enabled is false', () => {
    const off = renderPrompt(baseContext({ reservations_enabled: false }));
    expect(off).toContain("not available — do NOT offer reservations");
    expect(off).not.toContain('Booking a reservation');
  });

  it('renders "Known customer" block only when returning_customer', () => {
    const returning = renderPrompt(
      baseContext({ returning_customer: true, known_customer_name: 'Mike' }),
    );
    expect(returning).toContain('# Known customer');
    expect(returning).toContain('belongs to Mike');

    const firstTime = renderPrompt(baseContext({ returning_customer: false }));
    expect(firstTime).not.toContain('# Known customer');
  });

  it('renders KB-enabled vs disabled language under core rule 2', () => {
    const on = renderPrompt(baseContext({ knowledge_base_enabled: true }));
    expect(on).toContain('call lookup_knowledge first');
    const off = renderPrompt(baseContext({ knowledge_base_enabled: false }));
    expect(off).toContain('does not have a knowledge base configured');
  });

  it('branches phone-discount instructions on voice_discount_enabled', () => {
    const on = renderPrompt(
      baseContext({
        voice_discount_enabled: true,
        voice_discount_senior_bps: 1000,
        voice_discount_veterans_bps: 1000,
      }),
    );
    expect(on).toContain(
      'Discount availability questions are governed by this rule before the knowledge base',
    );
    expect(on).toContain('We honor veterans and senior discounts');
    expect(on).toContain('call apply_discount with discount_type="senior"');
    expect(on).toContain('call apply_discount with discount_type="veterans"');
    expect(on).toContain('Never apply Custom discounts over the phone');
    // Enabled fallback (apply_discount validation_error) routes to the in-restaurant line.
    expect(on).toContain('Discounts can only be applied for orders made in the restaurant');

    const off = renderPrompt(baseContext({ voice_discount_enabled: false }));
    expect(off).toContain('does NOT allow the phone agent to apply discounts');
    expect(off).toContain(
      'do NOT call lookup_knowledge even if the knowledge base contains discount policy text',
    );
    expect(off).toContain('Discounts can only be applied for orders made in the restaurant');
    expect(off).toContain('Apply nothing');
    // Old verify-at-pickup phrasing is gone.
    expect(off).not.toContain('verified in person at pickup');
  });

  it('warns the agent against pre-filtering get_menu by category on item lookups (#224)', () => {
    // Caller asks for "Chicken and Waffles" → the LLM heuristic of
    // searching only the "Waffles and Pancakes" category misses the
    // item (it's actually in Entrées). The rule should make the agent
    // call get_menu unfiltered when looking up an item by name.
    const p = renderPrompt(baseContext({}));
    expect(p).toContain('WHEN LOOKING UP AN ITEM BY NAME');
    expect(p).toContain('call get_menu with NO');
    expect(p).toContain("'category' argument");
    // Worked example must reference the exact pattern that surfaced
    // on Shorty's, so a future contributor reading the rule sees the
    // concrete failure mode it's guarding against.
    expect(p).toContain('Chicken and Waffles');
    expect(p).toContain('Waffles and Pancakes');
    // The legit use case for the category argument must be called out
    // so the rule doesn't get over-applied (e.g. agent never passing
    // category when it should for "what's on the kids menu?").
    expect(p).toContain("what's on the kids menu?");
  });

  it('injects the correct tone guidance for each preset', () => {
    (Object.keys(TONE_GUIDANCE) as ToneName[]).forEach((tone) => {
      const rendered = renderPrompt(baseContext({ tone }));
      // Each preset starts with a distinctive phrase
      const needle = TONE_GUIDANCE[tone].slice(0, 40);
      expect(rendered).toContain(needle);
    });
  });

  it('interpolates current_date so the agent uses the right day', () => {
    const rendered = renderPrompt(baseContext({ current_date: '2026-12-25 (Friday)' }));
    expect(rendered).toContain('Today is 2026-12-25 (Friday).');
  });

  it('leaves no unresolved mustache tags', () => {
    const rendered = renderPrompt(baseContext());
    expect(rendered).not.toMatch(/\{\{[^}]+\}\}/);
  });

  it('renders the # Identity block only when agent_name is set', () => {
    const named = renderPrompt(baseContext({ agent_name: 'MeSee' }));
    expect(named).toContain('# Identity');
    expect(named).toContain('Your name is MeSee.');
    expect(named).toContain('answer "MeSee"');
    // Stops the LLM from over-applying the "automated assistant" canned
    // line to "what's your name?" — keeping that disclosure scoped to
    // the "are you a real person?" question.
    expect(named).toContain('Do NOT default to');
    expect(named).toContain('"automated assistant" when asked your name');

    // Phonetic respelling stored verbatim.
    const phonetic = renderPrompt(baseContext({ agent_name: 'My-tay' }));
    expect(phonetic).toContain('Your name is My-tay.');

    const unnamed = renderPrompt(baseContext({ agent_name: null }));
    expect(unnamed).not.toContain('# Identity');
    expect(unnamed).not.toContain('Your name is');
    // Whitespace-only behaves the same as null.
    const blank = renderPrompt(baseContext({ agent_name: '   ' }));
    expect(blank).not.toContain('# Identity');
  });

  it('mandates a proactive "anything else?" follow-up after add_item_to_order', () => {
    // Without this, the LLM goes silent after each item and the call
    // wedges — caught live during M11 ramp on a real Sui's call where
    // two items landed in the cart but finalize_order was never reached.
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('"Anything else?"');
    expect(rendered).toContain('mandatory, not optional');
    expect(rendered).toContain('Do NOT go silent');
  });

  it('uses audio-friendly phrasing for cart readback confirmation (no visual bias)', () => {
    // Issue #107 — caught during #102 verification on 2026-05-09. The
    // earlier "Does that look right?" line presumes a visual artifact
    // the customer doesn't have over the phone. Swapped to "Is that
    // correct?". Audited the rest of the prompt for similar bias and
    // only this one customer-facing line had it (other "look"/"see"
    // hits are agent-internal instructions).
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('Is that\n         correct?');
    expect(rendered).not.toContain('Does that\n         look right?');
  });

  it('requires stating price deltas when listing modifier options (informed-consent rule)', () => {
    // Issue #126 — caught live 2026-05-10: three identical calls
    // placed back-to-back, only one mentioned the $0.50 brown-rice
    // surcharge. The prompt was silent on whether to state the
    // delta, so the LLM decided per-conversation. Fix: explicit
    // rule that ALWAYS surfaces non-zero deltas, with options at
    // 0 left unannotated to keep the common case short.
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('ALWAYS state the price');
    expect(rendered).toContain('natural currency, not raw cents');
    // The example phrasing is part of the prompt so the LLM picks
    // up the cadence directly rather than re-deriving it.
    expect(rendered).toContain('brown is fifty cents extra');
    // The zero-delta carve-out keeps "white rice, brown rice"
    // readable instead of "white rice, no charge, brown rice, fifty
    // cents extra."
    expect(rendered).toContain('do NOT need a price\n      mention');
  });

  it('locks the item after add_item_to_order succeeds (prevents duplicate-line bug)', () => {
    // Issue #102 — caught live in staging on 2026-05-09: agent asked "would
    // you like a sauce drizzle?" AFTER add_item_to_order succeeded for a
    // California Roll, then called add_item_to_order again with just the
    // drizzle, producing two cart lines billed as two rolls. The fix is a
    // prompt rule: collect ALL modifiers (required + optional) BEFORE the
    // first add. After add succeeds, the item is locked — no further
    // modifier prompts on it.
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('the item is LOCKED');
    expect(rendered).toContain('Do NOT prompt for any additional modifiers');
    expect(rendered).toContain('duplicate line items');
    expect(rendered).toContain('there is no in-place edit');
  });

  it('treats implicit "no" answers as done-signals for finalize_order', () => {
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('"no thanks"');
    expect(rendered).toContain('Treat any "no" answer');
    expect(rendered).toContain('"anything else?" as a done signal');
  });

  it('bans narrating the tool-wait and blesses brief silence', () => {
    const rendered = renderPrompt(baseContext());
    // Ban the BEHAVIOR, not a phrase list — earlier versions listed
    // specific phrases and the LLM routed around them with synonyms
    // ("give me a moment", "this will just take a sec" on a live call).
    expect(rendered).toContain('Do NOT narrate the wait');
    expect(rendered).toContain('ban is on the BEHAVIOR, not a list of words');
    // Brief silence is the desired behavior, not a failure to apologize for.
    expect(rendered).toContain('normal and sounds natural');
    // Keep the concrete examples, including the synonyms that evaded the
    // old blocklist and the #356 digit-form ("1 moment") loophole.
    expect(rendered).toContain('"just a sec"');
    expect(rendered).toContain('"1 moment"');
    expect(rendered).toContain('"give me a moment"');
    expect(rendered).toContain('"this will just take a sec"');
    // Negative guard: the obsolete claim that Vapi auto-plays a filler must
    // NOT come back. It became false after the May 6 rollback stripped the
    // per-tool `messages` arrays, and its presence is what made the model
    // fill the silence it was promised would be filled.
    expect(rendered).not.toMatch(/runtime plays a single short filler/i);
    expect(rendered).not.toMatch(/plays a (single )?(short )?filler automatically/i);
    // Reinforced at the two leak points seen on a live call ("1 moment" on the
    // add turn, "Just a sec" before the readback) — the ban is named at the
    // exact tools so it isn't just an abstract rule in the tone section.
    expect(rendered).toContain('leaks most around add_item_to_order and get_cart_state');
    expect(rendered).toContain('Call get_cart_state silently');
  });

  it('does not re-read the item on the add — the cart readback is the single full confirm', () => {
    const rendered = renderPrompt(baseContext());
    // A one-item order was hearing its item + modifiers twice (on-add confirm,
    // then the readback). The add now gives only a brief ack.
    expect(rendered).toContain('Do NOT read the item back with its modifiers here');
    expect(rendered).toContain('must not hear the same item twice');
  });

  it('forbids volunteering optional modifier groups (#356 regression)', () => {
    const rendered = renderPrompt(baseContext());
    // The bare rule must survive
    expect(rendered).toContain('do NOT volunteer them');
    // The concrete failure-mode negative example added in the #356 fix.
    // Without this, step 2c was 2 lines and got drowned out by step 1's
    // delivery branching added in #338 (rule-dilution memory).
    expect(rendered).toContain('shrimp and grits');
    expect(rendered).toContain('would you like extra butter or cheese?');
    expect(rendered).toContain('that is WRONG');
  });

  it('selects + confirms a gluten-free preparation only when the caller asks (#483)', () => {
    // Collapse whitespace so the assertions survive line-wrapping in the
    // template literal (the rule wraps across several indented lines).
    const rendered = renderPrompt(baseContext()).replace(/\s+/g, ' ');
    // GF is an optional modifier, so it inherits the don't-volunteer rule...
    expect(rendered).toContain('DIETARY PREPARATIONS');
    expect(rendered).toContain('never offer them on your own');
    // ...but a caller request must flip it ON: select the modifier and
    // confirm by name in the readback (the safety-confirm, not an upsell).
    expect(rendered).toContain("SELECT that preparation option in 'modifiers'");
    expect(rendered).toContain('Blackened Redfish, gluten-free');
    expect(rendered).toContain('never assume gluten-free unless the caller raised it');
  });

  it('mandates get_menu BEFORE any modifier ask (kids vs regular menu fix)', () => {
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('ALWAYS call get_menu FIRST');
    expect(rendered).toContain('before saying anything about');
    expect(rendered).toContain('modifiers');
    // Specifically calls out the kids menu vs regular menu collision
    // — the live bug that motivated this rule.
    expect(rendered).toContain('Cucumber Roll on the kids menu');
    // For required modifier groups, the prompt must key off the
    // numeric floor (`min_selections >= 1`), not the `is_required`
    // boolean — the two diverge on `is_required=false, min_selections>=1`
    // and the previous prompt rule silently skipped that case.
    expect(rendered).toContain('min_selections >= 1');
    expect(rendered).toContain('Never assume a default');
    // And the recovery path on the server-side validation_error.
    expect(rendered).toContain('too_few_selections_in_group');
    // Alcohol age-verification: one-shot per call, server-driven via
    // a response flag. Verbatim line + the no-repeat clarification
    // must both be present so the rule is unambiguous.
    expect(rendered).toContain('should_speak_age_verification=true');
    expect(rendered).toContain('age verification check at pickup');
    expect(rendered).toContain('never repeat the line on');
    // #149 — when caller mentions a specific pickup time / reservation
    // time, the agent passes target_serve_time on finalize. Rule must
    // mention the field name so a future prompt edit doesn't drop it.
    expect(rendered).toContain('target_serve_time');
    expect(rendered).toContain('ISO 8601');
    // #149 PR #174 follow-up — validation errors carry concrete
    // earliest/latest times today; the agent must speak the message
    // verbatim instead of doing time arithmetic. Bit live during
    // staging smoke: caller asked 1 PM (past), agent suggested
    // 1:20 PM (also past). Server now anchors the recovery copy.
    expect(rendered).toContain('VERBATIM');
    expect(rendered).toContain('LLM time arithmetic is unreliable');
    // #176 — caller-correctable pickup time after readback. Agent
    // uses update_pickup_time, NOT another finalize_order call,
    // because the order already exists and re-finalizing would
    // create a duplicate.
    expect(rendered).toContain('update_pickup_time');
    expect(rendered).toContain('Do NOT call finalize');
  });

  it('captures customer name and confirms phone number with spoken-form readback', () => {
    const ctx = baseContext({
      caller_phone: '+19015551234',
      caller_phone_spoken: '901, 555, 1234',
    });
    const rendered = renderPrompt(ctx);
    expect(rendered).toContain('what name should I put this order under');
    // Phone confirmation reads back the SPOKEN form (no +1 prefix,
    // comma-separated 3-3-4 digit groups so TTS pauses naturally —
    // see Issue #119).
    expect(rendered).toContain('I have your number as 901, 555, 1234');
    // Confirmation phrasing in the prompt:
    //   "Is that the\n best number to text the payment link to?"
    // (line-wrapped). Assert each side of the wrap separately.
    expect(rendered).toContain('Is that the');
    expect(rendered).toContain('best number to text the payment link');
    // Override path passes sms_phone to finalize_order.
    expect(rendered).toContain("'sms_phone'");
    // Belt-and-suspenders: prompt explicitly tells the LLM not to
    // prepend "plus one" — the spoken form is already correctly
    // formatted for TTS.
    expect(rendered).toContain('do not add "plus one"');
  });

  it('mandates get_cart_state verification before finalize_order', () => {
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('Call get_cart_state');
    // Server-side cart is the authoritative truth; verbal acks aren't.
    expect(rendered).toContain("server's authoritative");
    expect(rendered).toContain("anything you \"added\" verbally");
    // Recovery instruction when an item is missing from the verified cart.
    expect(rendered).toContain('missing item');
    // get_cart_state is the gate before finalize_order, the prompt
    // must put name capture AFTER verification, not before.
    const cartIdx = rendered.indexOf('Call get_cart_state');
    const nameIdx = rendered.indexOf('what name should I put this order under');
    expect(cartIdx).toBeGreaterThan(0);
    expect(nameIdx).toBeGreaterThan(cartIdx);
  });

  it('forbids verbal-only acknowledgement as a substitute for add_item_to_order', () => {
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain('Verbal acknowledgement');
    expect(rendered).toContain('is NOT a substitute for the tool');
    expect(rendered).toContain('ITEM IS NOT IN THE CART');
    // Recovery clause: if the LLM realizes it skipped the tool, it
    // should call it now rather than continue the call.
    expect(rendered).toContain('recover immediately by calling it now');
  });

  it('paces post-consent flow across discrete turns with next-steps narration', () => {
    const rendered = renderPrompt(baseContext());
    // Consent path must invoke explicit SMS-send tool instead of
    // relying on end-of-call side effects.
    expect(rendered).toContain('Call send_payment_link');
    // a. announce link
    expect(rendered).toContain("I'm sending the link to your phone now");
    // b. next-steps line — delivered as the tool-returned next_steps_text spoken
    // verbatim (reliable, like wait_time_text), single-sourced in the Edge
    // Function, and marked REQUIRED so it isn't skipped on an order. (The literal
    // copy is asserted in the vapi_send_payment_link integration test.)
    expect(rendered).toContain("Speak 'next_steps_text' verbatim");
    expect(rendered).toContain('REQUIRED on every order');
    // c. wait time AFTER consent + next steps (only place it appears)
    expect(rendered).toContain("Speak 'wait_time_text' verbatim");
    // d. final-questions ask before goodbye
    expect(rendered).toContain('Are there any final questions before we wrap up');
    // f. end_call is the LAST action
    expect(rendered).toContain('This is the LAST');
    expect(rendered).toContain('action. Do NOT speak after calling end_call');
    expect(rendered).toContain('will deliver the closing line and hang up');
  });

  it('requires explicit SMS consent before sending the payment link (10DLC)', () => {
    const rendered = renderPrompt(baseContext());
    expect(rendered).toContain(
      'Is it okay if I send you a text with a secure payment link?',
    );
    expect(rendered).toContain('US 10DLC carrier rules forbid');
    // No SMS-send announcement before consent.
    expect(rendered).toContain('Do NOT announce');
    expect(rendered).toContain('"I\'m sending you a text" until they say yes');
  });

  it('holds wait_time_text until AFTER payment-link consent', () => {
    const rendered = renderPrompt(baseContext());
    // Pre-consent: speak readback_text only, then STOP.
    expect(rendered).toContain('Speak verbatim');
    expect(rendered).toContain('STOP. Wait for the caller');
    // wait_time_text is a separate field reserved for post-consent.
    expect(rendered).toContain('wait_time_text');
    expect(rendered).toContain('do NOT speak this yet');
    // Post-consent: end_call reasons covered.
    expect(rendered).toContain("end_call with reason 'order_placed'");
    expect(rendered).toContain("end_call with reason 'customer_declined'");
  });

  it('mandates cancel_order BEFORE end_call on the decline path', () => {
    const rendered = renderPrompt(baseContext());
    // Server-side cancel must precede end_call on decline so the SMS
    // dispatcher's Gate 1 (orders.status=='cancelled') blocks even if
    // end_call is forgotten.
    expect(rendered).toContain('FIRST call cancel_order');
    expect(rendered).toContain("reason='customer_declined_sms_consent'");
    expect(rendered).toContain('mandatory; do not');
    expect(rendered).toContain('skip it');
    // Order: cancel_order line appears before end_call reason line in
    // the decline branch (step 10).
    const cancelIdx = rendered.indexOf('FIRST call cancel_order');
    const endCallIdx = rendered.indexOf(
      "end_call with reason 'customer_declined'",
    );
    expect(cancelIdx).toBeGreaterThan(0);
    expect(endCallIdx).toBeGreaterThan(cancelIdx);
  });

  it('threads agent_name into the "are you a real person?" disclosure', () => {
    const named = renderPrompt(baseContext({ agent_name: 'MeSee' }));
    expect(named).toContain(
      `"I'm MeSee, an automated assistant taking the order — is that okay?"`,
    );

    const unnamed = renderPrompt(baseContext({ agent_name: null }));
    expect(unnamed).toContain(
      `"I'm an automated assistant taking the order — is that okay?"`,
    );
    expect(unnamed).not.toContain("I'm null");
  });

  it('renders the menu_schedule block ONLY when menu_schedule is set (#214)', () => {
    // No schedule → block elided, no labels surface in the prompt.
    const noSchedule = renderPrompt(baseContext({ menu_schedule: null }));
    expect(noSchedule).not.toContain('Menu schedule');
    expect(noSchedule).not.toContain('Currently serving:');
    expect(noSchedule).not.toContain('Upcoming today:');

    // Schedule set → block renders with the three buckets + the
    // transition guidance the agent uses to answer "do you serve X?".
    const withSchedule = renderPrompt(
      baseContext({
        menu_schedule: {
          currently_serving: 'Brunch (8 AM – 1 PM)',
          upcoming_today: 'Dinner (5 PM – 10 PM)',
          tomorrow: 'Brunch (8 AM – 1 PM), Dinner (5 PM – 10 PM)',
        },
      }),
    );
    expect(withSchedule).toContain('Menu schedule');
    expect(withSchedule).toContain('Currently serving: Brunch (8 AM – 1 PM)');
    expect(withSchedule).toContain('Upcoming today: Dinner (5 PM – 10 PM)');
    expect(withSchedule).toContain('Tomorrow: Brunch (8 AM – 1 PM), Dinner (5 PM – 10 PM)');
    // Transition rule must be present so the LLM knows what to do
    // with the labels when a caller asks an off-window question.
    expect(withSchedule).toContain("do you serve brunch?");
    expect(withSchedule).toContain('give them the next time');
    // Negative-control: even with the schedule block, the agent must
    // not be told to try adding out-of-window items.
    expect(withSchedule).toContain('do NOT try to add them');
  });

  it('callback escalation lists common human-handoff phrasings + bans the stock refusal (#227 tightening)', () => {
    // Live transcript regression: caller said "Can I speak to someone?"
    // and the agent replied "I can't transfer calls, but I can help
    // you with an order or reservation" — never invoked
    // request_callback. The original rule listed "speaking to a
    // manager" but the LLM didn't match colloquial "speak to someone"
    // and fell through to a stock refusal. Tightening enumerates the
    // common phrasings AND explicitly bans the refusal copy.
    //
    // Canonical phrase list — kept in lockstep between rule 5 and the
    // Callback escalation cadence header so the LLM can't infer two
    // slightly different trigger criteria (Greptile P2 on PR #233).
    // If you change this list, change BOTH spots in prompt.ts AND
    // this test.
    const CANONICAL_PHRASES = [
      '"speak to someone"',
      '"talk to a person"',
      '"speak to a manager"',
      '"speak with somebody"',
      '"is there a real person"',
      '"can I talk to a human"',
      '"manager"',
      '"owner"',
    ];
    // Normalize whitespace so a phrase that wraps across a line break
    // in the template ("is there a real\n   person") still matches a
    // search for the canonical single-space form.
    const normalized = renderPrompt(baseContext({ reservations_enabled: true })).replace(/\s+/g, ' ');
    for (const phrase of CANONICAL_PHRASES) {
      // Each phrase MUST appear at least twice — once in rule 5 and
      // once in the cadence header — so the lists stay aligned.
      const occurrences = normalized.split(phrase).length - 1;
      expect(
        occurrences,
        `phrase ${phrase} should appear in both rule 5 and the cadence header`,
      ).toBeGreaterThanOrEqual(2);
    }
    const p = normalized;
    // Cadence header explicitly notes it's the SAME list as rule 5 so
    // a future contributor knows to keep them aligned.
    expect(p).toContain('SAME list as rule 5');
    // "Match liberally" defuses the LLM's tendency to require an exact
    // phrase match — recover from any reasonable paraphrase.
    expect(p).toContain('match liberally');
    // The anti-pattern guard: explicitly ban the stock refusal copy
    // the agent fell back on. If the LLM has the rule, the rule has
    // teeth.
    expect(p).toContain("I can't transfer calls");
    expect(p).toContain('NEVER respond with stock');
    // The operational-rule update should make the human-handoff path
    // a MANDATORY trigger, not a soft "if".
    expect(p).toContain('MANDATORY trigger');
    expect(p).toContain("caller_requested_human");

    // Live transcript regression #2: agent invoked request_callback
    // but then skipped reading spoken_commitment and called end_call
    // cold ("This will just take a sec. Thank you for calling.
    // Goodbye"). Cadence now tells the agent to NOT speak between
    // request_callback and end_call — the system speaks the full
    // commitment via the callback_requested goodbye path. This
    // assertion locks in the new structural rule.
    expect(p).toContain('Do NOT speak between request_callback and end_call');
    expect(p).toContain('the SYSTEM speaks the full');
    expect(p).toContain('Someone will follow up');
  });

  it('reservation wrap-up includes readback question + reminder mention + single end_call (#225)', () => {
    // Live transcript pattern this fixes: agent calls create_reservation,
    // says "1 moment", calls end_call, and the system goodbye lands —
    // no readback question, no reminder mention. Callers don't know the
    // right thing was booked. New cadence: readback as a question, wait
    // for yes, speak the warm wrap-up with the reminder mention, then
    // end_call.
    const p = renderPrompt(baseContext({ reservations_enabled: true }));
    // Readback question must explicitly call out the question shape so
    // the LLM doesn't just speak a flat readback and end the call.
    expect(p).toContain('Read back the booking AS A QUESTION');
    expect(p).toContain('sound right?');
    expect(p).toContain('{party_size}');
    // Wait-for-confirmation rule + the people/person pluralization
    // guidance (live calls had agents saying "for 1 people").
    expect(p).toContain('Then WAIT for the caller');
    expect(p).toContain('"people" for 2+, "person" for 1');
    // Warm wrap-up MUST include the reminder mention — defining
    // requirement of #225 so the SMS reminder doesn't feel like spam.
    expect(p).toContain('reminder text about an hour before');
    expect(p).toContain('Thanks for your reservation');
    // No filler before the wrap-up — abruptness was the symptom on
    // the failing transcript ("1 moment" → end_call cold).
    expect(p).toContain('do NOT pad with "1 moment"');
    // end_call still fires after the wrap-up, single invocation.
    expect(p).toContain("end_call with reason 'reservation_booked'");
  });
});

describe('renderGreeting', () => {
  it('uses the with_reservations variant when reservations are enabled', () => {
    const g = renderGreeting('warm_casual', true, "Sui's Sushi", null);
    expect(g).toBe(
      DEFAULT_GREETINGS.warm_casual.with_reservations.replace('{{restaurant_name}}', "Sui's Sushi"),
    );
  });

  it('uses the order_only variant when reservations are disabled', () => {
    // #147 — order_only greetings no longer mention "pickup or delivery"
    // (voice path is pickup-only, asking the question is misleading).
    const g = renderGreeting('fast_efficient', false, "Sui's Sushi", null);
    expect(g).toBe("Sui's Sushi — what would you like to order?");
    expect(g).not.toContain('delivery');
  });

  it('prefers a custom override when provided', () => {
    const g = renderGreeting('polished', true, "Sui's Sushi", 'Welcome to {{restaurant_name}}!');
    expect(g).toBe("Welcome to Sui's Sushi!");
  });

  describe('specials announcement (#184)', () => {
    const summary = 'the Dragon Roll for 14 dollars';

    it('uses order_only_with_specials when reservations OFF and specials set', () => {
      const g = renderGreeting('warm_casual', false, "Sui's Sushi", null, summary);
      expect(g).toContain("Today's specials are");
      expect(g).toContain(summary);
      // Still ends with the open question — caller flow unchanged.
      expect(g).toContain('What can I get started');
    });

    it('uses order_only (no specials line) when specials_summary is null', () => {
      const g = renderGreeting('warm_casual', false, "Sui's Sushi", null, null);
      expect(g).not.toContain("Today's specials");
      expect(g).toContain('What can I get started');
    });

    it('uses order_only (no specials line) when specials_summary omitted', () => {
      // Backwards-compat: callers that don't pass the 5th arg get the
      // old behavior. Important for any external code paths that
      // construct greetings without the new context.
      const g = renderGreeting('warm_casual', false, "Sui's Sushi", null);
      expect(g).not.toContain("Today's specials");
      expect(g).toContain('What can I get started');
    });

    it('does NOT inject specials when reservations are enabled', () => {
      // Mentioning specials before "order or reserve?" pre-frames the
      // call. Callers wanting reservations would hear an awkward
      // mismatch. Specials only render in the order-only path.
      const g = renderGreeting('warm_casual', true, "Sui's Sushi", null, summary);
      expect(g).not.toContain("Today's specials");
      expect(g).toContain('order or make a reservation');
    });

    it('honors operator override even when specials are set', () => {
      // Override is explicit operator copy. Don't auto-inject specials
      // into a hand-authored greeting.
      const g = renderGreeting(
        'warm_casual',
        false,
        "Sui's Sushi",
        'Custom welcome at {{restaurant_name}}!',
        summary,
      );
      expect(g).toBe("Custom welcome at Sui's Sushi!");
      expect(g).not.toContain("Today's specials");
    });

    it('renders specials variant per tone', () => {
      const warm = renderGreeting('warm_casual', false, 'X', null, summary);
      const polished = renderGreeting('polished', false, 'X', null, summary);
      const fast = renderGreeting('fast_efficient', false, 'X', null, summary);
      // Each tone has distinctive phrasing for the specials line.
      expect(warm).toContain("Today's specials are");
      expect(polished).toContain('We have specials today:');
      expect(fast).toContain('specials today are');
      // All include the summary verbatim.
      for (const g of [warm, polished, fast]) {
        expect(g).toContain(summary);
      }
    });

    // #137 — operator can opt in to specials-on-reservations path
    describe('announce_specials_in_greeting opt-in (#137)', () => {
      it('uses with_reservations_and_specials when toggle is true, reservations on, specials set', () => {
        const g = renderGreeting('warm_casual', true, "Sui's Sushi", null, summary, true);
        expect(g).toContain("Today's specials are");
        expect(g).toContain(summary);
        // Still ends with the reservations question — toggling on
        // doesn't suppress the order-or-reserve fork.
        expect(g).toContain('order or make a reservation');
      });

      it('renders the toggle-on variant per tone', () => {
        const warm = renderGreeting('warm_casual', true, 'X', null, summary, true);
        const polished = renderGreeting('polished', true, 'X', null, summary, true);
        const fast = renderGreeting('fast_efficient', true, 'X', null, summary, true);
        // Specials line is present in each + the reservations
        // question is preserved.
        for (const g of [warm, polished, fast]) {
          expect(g).toContain(summary);
        }
        expect(warm).toContain('order or make a reservation');
        expect(polished).toContain('order or to book a reservation');
        // Capital O — fast_efficient template starts a new sentence
        // after the specials line.
        expect(fast).toContain('Order or reservation?');
      });

      it('falls back to with_reservations when toggle is true but no specials_summary', () => {
        // Toggle on without specials → just the normal greeting.
        // We don't want to render "Today's specials are <empty>".
        const g = renderGreeting('warm_casual', true, "Sui's Sushi", null, null, true);
        expect(g).not.toContain("Today's specials");
        expect(g).toContain('order or make a reservation');
      });

      it('falls back to with_reservations when toggle is false (default behavior preserved)', () => {
        // Explicit false — same as the original "does NOT inject"
        // test above but with the new arg position called out.
        const g = renderGreeting('warm_casual', true, "Sui's Sushi", null, summary, false);
        expect(g).not.toContain("Today's specials");
        expect(g).toContain('order or make a reservation');
      });

      it('toggle has no effect on the order-only path (reservations disabled)', () => {
        // The order-only path already announces specials via its own
        // variant. The toggle is specifically for the reservations
        // path, so it shouldn't change behavior here.
        const withToggle = renderGreeting('warm_casual', false, 'X', null, summary, true);
        const withoutToggle = renderGreeting('warm_casual', false, 'X', null, summary, false);
        expect(withToggle).toBe(withoutToggle);
        expect(withToggle).toContain("Today's specials are");
      });

      it('operator override still wins even when toggle is true', () => {
        // Override is hand-authored copy. Don't auto-inject specials.
        const g = renderGreeting(
          'warm_casual',
          true,
          "Sui's Sushi",
          'Custom welcome at {{restaurant_name}}!',
          summary,
          true,
        );
        expect(g).toBe("Custom welcome at Sui's Sushi!");
        expect(g).not.toContain("Today's specials");
      });
    });
  });
});

describe('selectTools', () => {
  it('returns ordering + end_call tools when reservations disabled', () => {
    const names = selectTools({ reservations_enabled: false, knowledge_base_enabled: false }).map(
      (t) => t.name,
    );
    expect(names).toEqual([
      'get_menu',
      'add_item_to_order',
      'remove_last_item',
      'set_order_notes',
      'get_cart_state',
      'finalize_order',
      'update_pickup_time',
      'send_payment_link',
      'cancel_order',
      'request_callback',
      'end_call',
    ]);
  });

  it('exposes apply_discount only when voice discounts are enabled', () => {
    const off = selectTools({
      reservations_enabled: false,
      knowledge_base_enabled: false,
      voice_discount_enabled: false,
    }).map((t) => t.name);
    expect(off).not.toContain('apply_discount');

    const on = selectTools({
      reservations_enabled: false,
      knowledge_base_enabled: false,
      voice_discount_enabled: true,
    }).map((t) => t.name);
    expect(on).toContain('apply_discount');
    expect(on.indexOf('apply_discount')).toBe(on.indexOf('get_cart_state') - 1);
  });

  it('places set_order_notes adjacent to add/remove, not in the finalize chain (#154)', () => {
    const names = selectTools({ reservations_enabled: false, knowledge_base_enabled: false }).map(
      (t) => t.name,
    );
    // set_order_notes is an any-time tool (caller can mention an
    // allergy at any point), so it sits next to add/remove rather
    // than inside the cart_state → finalize → pay → cancel chain.
    expect(names.indexOf('set_order_notes')).toBe(names.indexOf('remove_last_item') + 1);
    expect(names.indexOf('set_order_notes')).toBe(names.indexOf('get_cart_state') - 1);
  });

  it('strips set_order_notes when closed=true (no order tools on closed calls) (#154)', () => {
    const names = selectTools({
      reservations_enabled: false,
      knowledge_base_enabled: false,
      closed: true,
      voice_discount_enabled: true,
    }).map((t) => t.name);
    expect(names).not.toContain('set_order_notes');
    expect(names).not.toContain('apply_discount');
  });

  it('places get_cart_state immediately before finalize_order', () => {
    const names = selectTools({ reservations_enabled: false, knowledge_base_enabled: false }).map(
      (t) => t.name,
    );
    // Cart verification step is the gate before finalize. Order matters
    // for the LLM's instruction-following: it should reach for
    // get_cart_state when it's done with add_item_to_order calls.
    expect(names.indexOf('get_cart_state')).toBe(names.indexOf('finalize_order') - 1);
  });

  it('exposes cancel_order so the decline path has a server-side cancel signal', () => {
    const names = selectTools({ reservations_enabled: false, knowledge_base_enabled: false }).map(
      (t) => t.name,
    );
    // cancel_order is the independent decline gate — even if the LLM
    // forgets end_call(reason='customer_declined'), invoking
    // cancel_order flips orders.status to cancelled and the SMS
    // dispatcher checks order status as Gate 1.
    expect(names).toContain('cancel_order');
    // update_pickup_time sits between finalize_order and
    // send_payment_link — the agent calls it when the caller
    // corrects the time AFTER the readback. send_payment_link
    // remains adjacent to update_pickup_time, then cancel_order.
    expect(names.indexOf('update_pickup_time')).toBe(names.indexOf('finalize_order') + 1);
    expect(names.indexOf('send_payment_link')).toBe(names.indexOf('update_pickup_time') + 1);
    expect(names.indexOf('cancel_order')).toBe(names.indexOf('send_payment_link') + 1);
  });

  it('includes reservation tools when reservations_enabled (M9)', () => {
    const names = selectTools({ reservations_enabled: true, knowledge_base_enabled: false }).map(
      (t) => t.name,
    );
    expect(names).toContain('check_availability');
    expect(names).toContain('create_reservation');
    expect(names).toContain('cancel_reservation');
    // end_call must still be last
    expect(names[names.length - 1]).toBe('end_call');
  });

  it('exposes lookup_knowledge when knowledge_base_enabled (M10)', () => {
    const names = selectTools({ reservations_enabled: true, knowledge_base_enabled: true }).map(
      (t) => t.name,
    );
    expect(names).toContain('lookup_knowledge');
    // Order must be: ordering, reservations, knowledge, end_call
    expect(names[names.length - 1]).toBe('end_call');
    expect(names.indexOf('lookup_knowledge')).toBeGreaterThan(names.indexOf('cancel_reservation'));
    expect(names.indexOf('lookup_knowledge')).toBeLessThan(names.indexOf('end_call'));
  });

  it('does not expose lookup_knowledge when knowledge_base_enabled is false', () => {
    const names = selectTools({ reservations_enabled: true, knowledge_base_enabled: false }).map(
      (t) => t.name,
    );
    expect(names).not.toContain('lookup_knowledge');
  });

  describe('closed-state mode (#183)', () => {
    it('strips ALL order-taking tools when closed=true (request_callback still present)', () => {
      const names = selectTools({
        reservations_enabled: false,
        knowledge_base_enabled: false,
        closed: true,
      }).map((t) => t.name);
      // Order tools gone — agent cannot take an order on a closed call.
      // request_callback is the universal escape hatch (#227) so it
      // stays available; end_call remains unconditional.
      expect(names).toEqual(['request_callback', 'end_call']);
      expect(names).not.toContain('get_menu');
      expect(names).not.toContain('add_item_to_order');
      expect(names).not.toContain('finalize_order');
    });

    it('keeps reservation tools when closed but reservations_enabled', () => {
      const names = selectTools({
        reservations_enabled: true,
        knowledge_base_enabled: false,
        closed: true,
      }).map((t) => t.name);
      // Booking ahead during closed hours is legitimate.
      expect(names).toEqual([
        'check_availability',
        'create_reservation',
        'cancel_reservation',
        'request_callback',
        'end_call',
      ]);
    });

    it('keeps lookup_knowledge when closed but knowledge_base_enabled', () => {
      const names = selectTools({
        reservations_enabled: false,
        knowledge_base_enabled: true,
        closed: true,
      }).map((t) => t.name);
      // "What time do you open?" is exactly what KB lookup is for.
      expect(names).toEqual(['lookup_knowledge', 'request_callback', 'end_call']);
    });

    it('keeps reservations + KB but never order tools when closed', () => {
      const names = selectTools({
        reservations_enabled: true,
        knowledge_base_enabled: true,
        closed: true,
      }).map((t) => t.name);
      expect(names).toEqual([
        'check_availability',
        'create_reservation',
        'cancel_reservation',
        'lookup_knowledge',
        'request_callback',
        'end_call',
      ]);
      expect(names).not.toContain('get_menu');
    });

    it('falls back to open-mode tools when closed flag omitted', () => {
      // Defensive: callers that don't pass `closed` get the open
      // catalog. Default behavior unchanged from pre-#183.
      const namesWithoutFlag = selectTools({
        reservations_enabled: false,
        knowledge_base_enabled: false,
      }).map((t) => t.name);
      expect(namesWithoutFlag).toContain('get_menu');
      expect(namesWithoutFlag).toContain('finalize_order');
    });
  });

  describe('request_callback escape hatch (#227)', () => {
    // The callback tool is unconditional — it must appear in every
    // combination of flags. It's the escalation path used when the
    // agent can't resolve the caller's intent (knowledge_not_found,
    // off_topic_escalation, clarification_failed, caller_requested_human),
    // which can happen on any call regardless of order/reservation/KB
    // configuration.
    const flagCombos = [
      { reservations_enabled: false, knowledge_base_enabled: false },
      { reservations_enabled: true, knowledge_base_enabled: false },
      { reservations_enabled: false, knowledge_base_enabled: true },
      { reservations_enabled: true, knowledge_base_enabled: true },
      { reservations_enabled: false, knowledge_base_enabled: false, closed: true },
      { reservations_enabled: true, knowledge_base_enabled: true, closed: true },
    ] as const;

    it('appears in every flag combination', () => {
      for (const flags of flagCombos) {
        const names = selectTools(flags).map((t) => t.name);
        expect(names, `flags=${JSON.stringify(flags)}`).toContain('request_callback');
      }
    });

    it('is always positioned immediately before end_call', () => {
      for (const flags of flagCombos) {
        const names = selectTools(flags).map((t) => t.name);
        expect(names.indexOf('request_callback'), `flags=${JSON.stringify(flags)}`).toBe(
          names.indexOf('end_call') - 1,
        );
      }
    });

    it('declares the required parameters (name + reason)', () => {
      const callback = selectTools({
        reservations_enabled: false,
        knowledge_base_enabled: false,
      }).find((t) => t.name === 'request_callback');
      expect(callback).toBeDefined();
      const params = callback!.parameters as {
        required?: string[];
        properties: Record<string, unknown>;
      };
      expect(params.required).toEqual(['name', 'reason']);
      expect(params.properties).toHaveProperty('name');
      expect(params.properties).toHaveProperty('reason');
      expect(params.properties).toHaveProperty('notes');
    });

    it('enumerates the four escalation reasons + other', () => {
      const callback = selectTools({
        reservations_enabled: false,
        knowledge_base_enabled: false,
      }).find((t) => t.name === 'request_callback')!;
      const params = callback.parameters as {
        properties: { reason: { enum: string[] } };
      };
      expect(params.properties.reason.enum.sort()).toEqual(
        [
          'caller_requested_human',
          'clarification_failed',
          'knowledge_not_found',
          'off_topic_escalation',
          'other',
        ].sort(),
      );
    });

    it('adds callback_requested to the end_call reason enum', () => {
      const endCall = selectTools({
        reservations_enabled: false,
        knowledge_base_enabled: false,
      }).find((t) => t.name === 'end_call')!;
      const params = endCall.parameters as {
        properties: { reason: { enum: string[] } };
      };
      expect(params.properties.reason.enum).toContain('callback_requested');
    });
  });
});

// ===========================================================================
// Closed-restaurant gate (#183)
// ===========================================================================

describe('renderClosedGreeting (#183)', () => {
  it('renders the with_next_opening variant when next_opening_label is set', () => {
    const g = renderClosedGreeting(
      'warm_casual',
      "Sui's Sushi",
      'closed today',
      'tomorrow at 11am',
      null,
    );
    expect(g).toContain("Sui's Sushi");
    expect(g).toContain('closed today');
    expect(g).toContain('tomorrow at 11am');
    // Trailing "goodbye!" per staging feedback — doubles as a stronger
    // end-of-call signal for the LLM (and the caller).
    expect(g).toContain('looking forward to serving you, goodbye!');
  });

  it('renders the without_next_opening variant when next_opening_label is null', () => {
    const g = renderClosedGreeting(
      'warm_casual',
      "Sui's Sushi",
      'closed today',
      null,
      null,
    );
    // No "tomorrow at" / "open at" phrasing — the without_next_opening
    // branch handles the permanently-closed case gracefully.
    expect(g).toContain("Sui's Sushi");
    expect(g).toContain('closed today');
    expect(g).not.toMatch(/\{\{[^}]+\}\}/); // no unresolved tags
  });

  it('switches templates per tone preset', () => {
    const warm = renderClosedGreeting('warm_casual', 'X', 'closed today', 'tomorrow at 11am', null);
    const polished = renderClosedGreeting('polished', 'X', 'closed today', 'tomorrow at 11am', null);
    const fast = renderClosedGreeting('fast_efficient', 'X', 'closed today', 'tomorrow at 11am', null);
    // Each preset has distinctive phrasing — warm uses "thanks for
    // calling", polished uses "Thank you for calling", fast uses the
    // dash-separated terse form.
    expect(warm).toContain('thanks for calling');
    expect(polished).toContain('Thank you for calling');
    expect(fast).toContain('—');
    // None of them ever invite the caller into the order flow.
    for (const g of [warm, polished, fast]) {
      expect(g).not.toContain('what would you like to order');
      expect(g).not.toContain('place an order');
    }
  });

  it('honors operator override when set, ignoring tone preset', () => {
    const g = renderClosedGreeting(
      'warm_casual',
      "Sui's Sushi",
      'closed today',
      'tomorrow at 11am',
      "We're closed but back {{next_opening_label}} at {{restaurant_name}}.",
    );
    expect(g).toBe("We're closed but back tomorrow at 11am at Sui's Sushi.");
  });

  it('treats whitespace-only override as null and falls back to default', () => {
    const g = renderClosedGreeting(
      'warm_casual',
      "Sui's Sushi",
      'closed today',
      'tomorrow at 11am',
      '   ',
    );
    // Should match the default with_next_opening template, not the
    // whitespace string.
    expect(g).toContain("Sui's Sushi");
    expect(g).toContain('tomorrow at 11am');
    expect(g.trim()).not.toBe('');
  });

  it('every preset has both with_next_opening and without_next_opening templates', () => {
    // Defensive — tone presets shouldn't drift in shape over time.
    for (const tone of Object.keys(DEFAULT_CLOSED_GREETINGS) as ToneName[]) {
      const presets = DEFAULT_CLOSED_GREETINGS[tone];
      expect(presets.with_next_opening).toBeTruthy();
      expect(presets.without_next_opening).toBeTruthy();
      expect(presets.with_next_opening).toContain('{{restaurant_name}}');
      expect(presets.without_next_opening).toContain('{{restaurant_name}}');
    }
  });
});

describe('renderClosedPrompt (#206 redesign)', () => {
  it('renders the closed-state system prompt with hours + next opening', () => {
    const out = renderClosedPrompt({
      restaurant_name: "Sui's Sushi",
      location_summary: '512 N Clark St, Chicago',
      hours_today: 'closed today',
      next_opening_label: 'tomorrow at 11am',
    });
    expect(out).toContain("Sui's Sushi");
    expect(out).toContain('CLOSED');
    expect(out).toContain('closed today');
    expect(out).toContain('tomorrow at 11am');
    // Directive: invoke end_call IMMEDIATELY as first action, no
    // spoken text. The spoken goodbye is built by resolveGoodbyeContent
    // on the end_call path (single source of truth, no doubled
    // greetings).
    expect(out).toContain('FIRST and ONLY action');
    expect(out).toContain('end_call');
    expect(out).toContain("'restaurant_closed'");
    expect(out).toContain('Do NOT generate any spoken text');
    // No-orders rule still load-bearing — caller could try to insist.
    expect(out).toContain('Never take an order');
  });

  it('omits the "Next opening" sentence when next_opening_label is null', () => {
    const out = renderClosedPrompt({
      restaurant_name: 'X',
      location_summary: 'somewhere',
      hours_today: 'closed today',
      next_opening_label: null,
    });
    expect(out).not.toContain('Next opening');
    // Shouldn't leave a literal "{{next_opening_label}}" tag either.
    expect(out).not.toMatch(/\{\{[^}]+\}\}/);
  });
});
