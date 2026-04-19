/**
 * vapi_call_end — fires when Vapi ends the call. Patches the
 * `voice_calls` row with duration, transcript, recording URL, cost, and
 * the `ended_reason` the agent reported. SMS + payment-link dispatch is
 * out-of-scope for M6 (wired in M7).
 */

import { z } from 'zod';

import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  ended_reason: z.string().optional(),
  ended_at: z.string().datetime().optional(),
  duration_seconds: z.number().int().nonnegative().optional(),
  transcript: z.string().optional(),
  recording_url: z.string().url().optional(),
  cost_cents: z.number().int().nonnegative().optional(),
  notes: z.string().optional(),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const {
      call_id,
      ended_reason,
      ended_at,
      duration_seconds,
      transcript,
      recording_url,
      cost_cents,
    } = parsed.data;

    const client = serviceClient();
    const { data: existing, error: fetchErr } = await client
      .from('voice_calls')
      .select('id, raw_payload')
      .eq('vapi_call_id', call_id)
      .maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!existing) return notFound(`No active call ${call_id}`);

    const patch: Record<string, unknown> = {
      ended_at: ended_at ?? new Date().toISOString(),
      ended_reason: ended_reason ?? null,
      duration_seconds: duration_seconds ?? null,
      transcript: transcript ?? null,
      recording_url: recording_url ?? null,
      cost_cents: cost_cents ?? null,
    };

    const { error: updateErr } = await client
      .from('voice_calls')
      .update(patch)
      .eq('vapi_call_id', call_id);
    if (updateErr) throw updateErr;

    return jsonResponse({ status: 'ok' });
  } catch (e) {
    return serverError('call_end_failed', e);
  }
});
