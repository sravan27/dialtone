/**
 * Vapi assistant `hooks` config (#242 — dead-air handling).
 *
 * Vapi's `customer.speech.timeout` hook fires after N seconds of
 * silence from the caller. Each hook has its own threshold +
 * `triggerMaxCount` + `triggerResetMode` and a `do[]` list of
 * actions (`say` for a spoken reprompt, `tool.endCall` for a
 * graceful hangup).
 *
 * V1 policy (this file) is intentionally simpler than the full per-
 * conversation-state design in issue #242. Two hooks with cumulative
 * timeouts:
 *   - 12s of silence → spoken reprompt ("Are you still there?...")
 *   - 20s of silence → polite hangup ("I'll let you go...") + endCall
 *
 * Both reset on user speech, so mid-conversation think pauses (cart
 * confirmation, name capture, etc.) don't trigger spuriously. The
 * reprompt can fire up to 3 times per call (Vapi default); the
 * hangup once.
 *
 * The full per-state policy from the issue (15s wait at greeting,
 * 6s post-mid-order-reprompt, etc.) requires either swapping hooks
 * mid-call via Vapi call-control or a different mechanism — deferred
 * as a v2. V1 ships the safety case (calls don't hang forever on
 * dead air) and the most-common reprompt opportunity.
 *
 * Vapi compatibility caveat (CLAUDE.md "Keep the transient
 * assistant-request payload minimal"): several optional Vapi fields
 * have been silently ignored on transient assistants in the past.
 * If live calls show hooks not firing, the fallback path is server-
 * side dead-air detection via the status-update webhook — design
 * sketched in #242 under section (C).
 */

export interface VapiSilenceHook {
  on: 'customer.speech.timeout';
  options: {
    timeoutSeconds: number;
    triggerMaxCount: number;
    triggerResetMode: 'onUserSpeech' | 'never';
  };
  do: Array<
    | { type: 'say'; exact: string }
    | { type: 'tool'; tool: { type: 'endCall' } }
  >;
}

/**
 * Builds the silence-handling hooks for the assistant response.
 *
 * @param isCurrentlyOpen — when false (closed-state branch), returns
 *   an empty array. The closed-state flow has the agent invoke
 *   end_call immediately as its first action; a silence reprompt
 *   would race with that path and produce a doubled goodbye.
 * @returns array of Vapi hook objects, spread directly into the
 *   assistant config's `hooks` field.
 */
export function buildSilenceHooks(isCurrentlyOpen: boolean): VapiSilenceHook[] {
  if (!isCurrentlyOpen) return [];
  // OPEN QUESTION (verify on live calls per #243 test plan):
  // Both hooks share `customer.speech.timeout` and are measured from
  // the same origin (last user speech). On a SINGLE unbroken 20s
  // silence window, will the 12s reprompt fire-and-be-done, or
  // re-fire at 20s alongside the hangup hook? Vapi's docs show a
  // 10s + 20s + 30s pattern with `triggerMaxCount: 3` on all hooks
  // implying independent-timer semantics — but the mutual-exclusivity
  // behavior within an unbroken silence window isn't documented.
  //
  // If live calls show a doubled "Are you still there?" + "I'll let
  // you go..." back-to-back at 20s, the mitigation is one of:
  //   (a) drop the reprompt's `triggerMaxCount` from 3 to 1 — reprompt
  //       fires at most once per CALL (not per silence window). Caller
  //       still gets one re-engagement opportunity before hangup; the
  //       three-silence-windows case loses the second/third reprompt.
  //   (b) widen the gap (12 → 8, 20 → 25+) so the gap is more
  //       observably "after the reprompt" rather than "alongside it".
  //   (c) split into two ASSISTANT updates via Vapi call-control —
  //       the bigger refactor toward the full #242 per-state policy.
  //
  // The triggerMaxCount=3 + reset-on-user-speech combo gives the
  // caller up to 3 separate reprompts across multiple silence
  // windows in a long conversation, which is the desirable shape
  // IF the same-window-overlap doesn't happen. Verifying first
  // before pessimizing the policy.
  return [
    {
      on: 'customer.speech.timeout',
      options: {
        timeoutSeconds: 12,
        triggerMaxCount: 3,
        triggerResetMode: 'onUserSpeech',
      },
      do: [
        {
          type: 'say',
          // Short, warm, doesn't presume a problem. Fires up to 3x
          // per call across separate silence windows.
          exact: "Are you still there? I'm here whenever you're ready.",
        },
      ],
    },
    {
      on: 'customer.speech.timeout',
      options: {
        timeoutSeconds: 20,
        triggerMaxCount: 1,
        triggerResetMode: 'onUserSpeech',
      },
      do: [
        {
          type: 'say',
          // Polite handoff so the line doesn't go cold. Same warmth
          // bar as the closed-state goodbye per [[agent-naturalness-paramount]].
          exact: "I'll let you go — feel free to call back anytime.",
        },
        // Terminal action — Vapi hangs up after the say completes.
        { type: 'tool', tool: { type: 'endCall' } },
      ],
    },
  ];
}
