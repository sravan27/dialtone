/**
 * Storage RLS isolation for the restaurant-logos bucket (#261, migration
 * 0047). Verifies that owner/manager staff can write only their own
 * restaurant's logo path, that 'staff'-role users and cross-tenant writes
 * are denied, and that reads are public.
 *
 * Requires a running local Supabase instance with migrations applied:
 *   pnpm supabase start && pnpm supabase db reset
 *
 * Run with: pnpm test:integration
 */
import { afterAll, describe, expect, it } from 'vitest';

import { RIVAL_RAMEN_ID, SUIS_SUSHI_ID, anonClient, serviceClient, signInAs } from './helpers';

const BUCKET = 'restaurant-logos';

// A tiny valid-ish PNG byte payload — content doesn't matter to the policy,
// only the object path + caller identity do.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function suisPath(): string {
  return `${SUIS_SUSHI_ID}/logo.png`;
}
function rivalPath(): string {
  return `${RIVAL_RAMEN_ID}/logo.png`;
}

afterAll(async () => {
  // Clean up anything the tests uploaded (service role bypasses RLS).
  await serviceClient.storage.from(BUCKET).remove([suisPath(), rivalPath()]);
});

describe('restaurant-logos Storage RLS', () => {
  it("Sui's owner can upload to their own restaurant's logo path", async () => {
    const client = await signInAs('owner@suissushi.test');
    const { error } = await client.storage
      .from(BUCKET)
      .upload(suisPath(), PNG_BYTES, { upsert: true, contentType: 'image/png' });
    expect(error).toBeNull();
  });

  it("Sui's manager can upload to their own restaurant's logo path", async () => {
    const client = await signInAs('manager@suissushi.test');
    const { error } = await client.storage
      .from(BUCKET)
      .upload(suisPath(), PNG_BYTES, { upsert: true, contentType: 'image/png' });
    expect(error).toBeNull();
  });

  it("Sui's owner CANNOT upload to Rival Ramen's logo path (cross-tenant)", async () => {
    const client = await signInAs('owner@suissushi.test');
    const { error } = await client.storage
      .from(BUCKET)
      .upload(rivalPath(), PNG_BYTES, { upsert: true, contentType: 'image/png' });
    expect(error).not.toBeNull();
  });

  it("'staff'-role users cannot upload even to their own restaurant (owner/manager only)", async () => {
    const client = await signInAs('staff@suissushi.test');
    const { error } = await client.storage
      .from(BUCKET)
      .upload(`${SUIS_SUSHI_ID}/logo.webp`, PNG_BYTES, {
        upsert: true,
        contentType: 'image/webp',
      });
    expect(error).not.toBeNull();
  });

  it('anonymous users cannot upload', async () => {
    const { error } = await anonClient.storage
      .from(BUCKET)
      .upload(`${SUIS_SUSHI_ID}/logo.jpg`, PNG_BYTES, {
        upsert: true,
        contentType: 'image/jpeg',
      });
    expect(error).not.toBeNull();
  });

  it('logos are publicly readable once uploaded', async () => {
    // Ensure an object exists (service role).
    await serviceClient.storage
      .from(BUCKET)
      .upload(suisPath(), PNG_BYTES, { upsert: true, contentType: 'image/png' });

    const { data } = serviceClient.storage.from(BUCKET).getPublicUrl(suisPath());
    const res = await fetch(data.publicUrl);
    expect(res.ok).toBe(true);
  });
});
