import { describe, expect, it } from 'vitest';

import { buildSilenceHooks } from '../../src/voice/hooks';

describe('buildSilenceHooks (#242)', () => {
  it('returns no hooks when restaurant is closed', () => {
    // Closed-state flow has the agent invoke end_call immediately as
    // its first action; a silence hook would race with that path and
    // produce a doubled goodbye. Skip hooks entirely.
    expect(buildSilenceHooks(false)).toEqual([]);
  });

  it('returns two-tier silence policy when restaurant is open', () => {
    const hooks = buildSilenceHooks(true);
    expect(hooks).toHaveLength(2);
    // Order matters for thresholds but Vapi semantically supports
    // multiple hooks of the same event type — see issue #242.
    expect(hooks.every((h) => h.on === 'customer.speech.timeout')).toBe(true);
  });

  it('first hook is the 12-second reprompt (up to 3x per call)', () => {
    const [reprompt] = buildSilenceHooks(true);
    expect(reprompt!.options.timeoutSeconds).toBe(12);
    expect(reprompt!.options.triggerMaxCount).toBe(3);
    // onUserSpeech reset is critical — without it, every mid-call
    // think-pause (cart confirmation, name capture) would consume
    // the reprompt counter.
    expect(reprompt!.options.triggerResetMode).toBe('onUserSpeech');
    expect(reprompt!.do).toHaveLength(1);
    expect(reprompt!.do[0]).toEqual({
      type: 'say',
      exact: "Are you still there? I'm here whenever you're ready.",
    });
  });

  it('second hook is the 20-second polite hangup (fires once)', () => {
    const [, hangup] = buildSilenceHooks(true);
    expect(hangup!.options.timeoutSeconds).toBe(20);
    expect(hangup!.options.triggerMaxCount).toBe(1);
    expect(hangup!.options.triggerResetMode).toBe('onUserSpeech');
    // do[] chains: spoken handoff, then endCall tool. Vapi executes
    // them in order; the call terminates after the say completes.
    expect(hangup!.do).toHaveLength(2);
    expect(hangup!.do[0]).toEqual({
      type: 'say',
      exact: "I'll let you go — feel free to call back anytime.",
    });
    expect(hangup!.do[1]).toEqual({
      type: 'tool',
      tool: { type: 'endCall' },
    });
  });

  it('hangup threshold strictly exceeds reprompt threshold', () => {
    // If the hangup fires before the reprompt, the caller never
    // gets a chance to re-engage. Lock the invariant.
    const [reprompt, hangup] = buildSilenceHooks(true);
    expect(hangup!.options.timeoutSeconds).toBeGreaterThan(reprompt!.options.timeoutSeconds);
  });
});
