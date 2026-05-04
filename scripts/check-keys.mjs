#!/usr/bin/env node
// scripts/check-keys.mjs
//
// Validates the secrets DialTone needs to run end-to-end.
//
// Usage:
//   node scripts/check-keys.mjs                       # format check only, reads supabase/.env.local
//   node scripts/check-keys.mjs --live                # also ping vendor APIs to confirm keys actually work
//   node scripts/check-keys.mjs --env <path>          # use a different env file (default: supabase/.env.local)
//   node scripts/check-keys.mjs --json                # machine-readable output
//   node scripts/check-keys.mjs --help                # show this header
//
// Exit code: 0 if all REQUIRED checks pass, 1 otherwise.
//
// Required vs optional:
//   - "required" means the system needs this to operate. Missing → exit 1.
//   - "optional with mock-mode" means the system falls through to deterministic
//     mock behavior when missing AND the corresponding *_MOCK_MODE is not 'never'.
//   - The script reports both states distinctly so an operator can tell the
//     difference between "intentional dev mode" and "production misconfig".
//
// What this script DOES NOT check:
//   - Cloud Supabase Edge Function secrets — those live in the Supabase
//     dashboard, not in any local file. This script validates the LOCAL
//     `supabase/.env.local` (developer machine) and ambient process.env
//     (CI runners). For cloud secrets, run from a host that can hit the
//     cloud Edge Functions and use --live to confirm each function actually
//     reaches its vendor.
//   - GitHub Actions secrets (CLOUDFLARE_API_TOKEN, SUPABASE_ACCESS_TOKEN,
//     etc.) — those live in GitHub repo settings; check via `gh secret list`.

import { readFile } from 'node:fs/promises';
import { argv, env, exit } from 'node:process';

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const args = parseArgs(argv.slice(2));
if (args.help) {
  console.log(headerHelp());
  exit(0);
}

const ENV_FILE = args.env ?? 'supabase/.env.local';
const LIVE = Boolean(args.live);
const JSON_OUT = Boolean(args.json);

// ---------------------------------------------------------------------------
// Load env file (lightweight dotenv-style parse — no dep)
// ---------------------------------------------------------------------------

const fileEnv = await loadEnvFile(ENV_FILE);
const merged = { ...fileEnv, ...env }; // process.env wins

// ---------------------------------------------------------------------------
// Check definitions
// ---------------------------------------------------------------------------

const checks = [
  // ---- Stripe ----
  {
    name: 'STRIPE_SECRET_KEY',
    required: true,
    mockEnv: 'STRIPE_MOCK_MODE',
    format: (v) => /^sk_(test|live)_[A-Za-z0-9]{24,}$/.test(v),
    formatHint: 'expected sk_test_… or sk_live_… (24+ chars)',
    live: async (v) => stripePing(v),
  },
  {
    name: 'STRIPE_WEBHOOK_SECRET',
    required: true,
    mockEnv: 'STRIPE_MOCK_MODE',
    format: (v) => /^whsec_[A-Za-z0-9]{20,}$/.test(v),
    formatHint: 'expected whsec_… (20+ chars)',
    live: null, // signing secret — no API ping; verify via test webhook delivery instead
  },

  // ---- Telnyx ----
  {
    name: 'TELNYX_API_KEY',
    required: true,
    mockEnv: 'TELNYX_MOCK_MODE',
    format: (v) => /^KEY[A-Za-z0-9_-]{20,}$/.test(v),
    formatHint: 'expected KEY… (20+ chars)',
    live: async (v) => telnyxPing(v),
  },
  {
    name: 'TELNYX_MESSAGING_PROFILE_ID',
    required: false, // not strictly required, but US prod sends should use profile path
    mockEnv: 'TELNYX_MOCK_MODE',
    format: (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
    formatHint: 'expected UUID',
    live: async (v) => telnyxProfilePing(merged.TELNYX_API_KEY, v),
    note: 'Required for US 10DLC compliance; if absent, system falls back to from-number path which is non-compliant for production.',
  },
  {
    name: 'TELNYX_FROM_NUMBER',
    required: false, // optional if TELNYX_MESSAGING_PROFILE_ID is set
    mockEnv: 'TELNYX_MOCK_MODE',
    format: (v) => /^\+1\d{10}$/.test(v),
    formatHint: 'expected +1XXXXXXXXXX (US E.164)',
    live: null, // no per-number live check needed
    note: 'Used as fallback when TELNYX_MESSAGING_PROFILE_ID is absent. At least one of (PROFILE_ID, FROM_NUMBER) must be set.',
  },

  // ---- OpenAI ----
  {
    name: 'OPENAI_API_KEY',
    required: true,
    mockEnv: 'OPENAI_MOCK_MODE',
    format: (v) => /^sk-(proj-)?[A-Za-z0-9_-]{20,}$/.test(v),
    formatHint: 'expected sk-… or sk-proj-… (20+ chars)',
    live: async (v) => openaiPing(v),
  },

  // ---- Supabase ----
  {
    name: 'SUPABASE_URL',
    required: true,
    format: (v) => /^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(v),
    formatHint: 'expected http(s)://host[:port]',
    live: async (v) => supabaseUrlPing(v),
  },
  {
    name: 'SUPABASE_SERVICE_ROLE_KEY',
    required: false, // auto-injected by Supabase CLI in Edge Functions; required for direct client use
    format: (v) => isJwtWithRole(v, 'service_role'),
    formatHint: 'expected a Supabase JWT with role=service_role',
    live: async (v) => supabaseRolePing(merged.SUPABASE_URL, v, 'service_role'),
    note: 'Auto-injected by `supabase functions serve`. Set explicitly only when calling the Supabase REST API from outside an Edge Function.',
  },
  {
    name: 'SUPABASE_ANON_KEY',
    required: false,
    format: (v) => isJwtWithRole(v, 'anon'),
    formatHint: 'expected a Supabase JWT with role=anon',
    live: async (v) => supabaseRolePing(merged.SUPABASE_URL, v, 'anon'),
    note: 'Required for browser clients (admin/kitchen apps via VITE_SUPABASE_ANON_KEY). The Edge Function path uses service_role.',
  },
];

// ---------------------------------------------------------------------------
// Run checks
// ---------------------------------------------------------------------------

const results = [];
for (const c of checks) {
  const value = merged[c.name];
  const present = Boolean(value && value.trim());
  const mockMode = c.mockEnv ? merged[c.mockEnv] ?? '' : '';
  const mockAllowed = c.mockEnv && mockMode !== 'never';

  /** @type {'ok'|'warn'|'fail'|'skip'} */
  let status = 'skip';
  const messages = [];

  if (!present) {
    if (c.required && !mockAllowed) {
      status = 'fail';
      messages.push('missing — required and mock-mode is `never`');
    } else if (c.required && mockAllowed) {
      status = 'warn';
      messages.push(`missing — required for production, but ${c.mockEnv}≠'never' so mock fallback is allowed locally`);
    } else {
      status = 'skip';
      messages.push('not set (optional)');
    }
  } else {
    const formatOk = c.format(value);
    if (!formatOk) {
      status = 'fail';
      messages.push(`bad format — ${c.formatHint}`);
    } else {
      status = 'ok';
      messages.push('format OK');
      if (LIVE && c.live) {
        const liveResult = await c.live(value);
        if (liveResult.ok) {
          messages.push(`live OK${liveResult.detail ? ` — ${liveResult.detail}` : ''}`);
        } else {
          status = 'fail';
          messages.push(`live FAIL — ${liveResult.detail}`);
        }
      } else if (c.live && !LIVE) {
        messages.push('live ping skipped (re-run with --live)');
      }
    }
  }

  results.push({ name: c.name, status, mockMode, messages, note: c.note ?? null });
}

// ---------------------------------------------------------------------------
// Cross-check: at least one of TELNYX_MESSAGING_PROFILE_ID / TELNYX_FROM_NUMBER
// ---------------------------------------------------------------------------

const hasProfile = merged.TELNYX_MESSAGING_PROFILE_ID && merged.TELNYX_MESSAGING_PROFILE_ID.trim();
const hasFrom = merged.TELNYX_FROM_NUMBER && merged.TELNYX_FROM_NUMBER.trim();
const telnyxMockAllowed = (merged.TELNYX_MOCK_MODE ?? '') !== 'never';

if (!hasProfile && !hasFrom) {
  results.push({
    name: 'TELNYX_*',
    status: telnyxMockAllowed ? 'warn' : 'fail',
    mockMode: merged.TELNYX_MOCK_MODE ?? '',
    messages: [
      telnyxMockAllowed
        ? 'neither MESSAGING_PROFILE_ID nor FROM_NUMBER set — mock-mode allowed locally'
        : 'must set at least one of TELNYX_MESSAGING_PROFILE_ID or TELNYX_FROM_NUMBER',
    ],
    note: null,
  });
}

// ---------------------------------------------------------------------------
// Mock-mode summary
// ---------------------------------------------------------------------------

const mockSummary = {
  STRIPE_MOCK_MODE: merged.STRIPE_MOCK_MODE ?? '(unset → fallback allowed)',
  TELNYX_MOCK_MODE: merged.TELNYX_MOCK_MODE ?? '(unset → fallback allowed)',
  OPENAI_MOCK_MODE: merged.OPENAI_MOCK_MODE ?? '(unset → fallback allowed)',
};

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const counts = results.reduce(
  (acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc),
  {},
);

if (JSON_OUT) {
  console.log(JSON.stringify({
    env_file: ENV_FILE,
    live_pinged: LIVE,
    mock_modes: mockSummary,
    results,
    summary: counts,
  }, null, 2));
} else {
  printHumanReport(results, mockSummary, counts);
}

const failed = results.filter((r) => r.status === 'fail').length;
exit(failed > 0 ? 1 : 0);

// ===========================================================================
// Helpers
// ===========================================================================

function parseArgs(rest) {
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--live') out.live = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--env') {
      out.env = rest[i + 1];
      i++;
    } else {
      console.error(`unknown arg: ${arg}`);
      exit(2);
    }
  }
  return out;
}

function headerHelp() {
  return `check-keys — validate DialTone secrets

Usage:
  node scripts/check-keys.mjs                   format check only (reads supabase/.env.local)
  node scripts/check-keys.mjs --live            also ping vendor APIs
  node scripts/check-keys.mjs --env <path>      use a different env file
  node scripts/check-keys.mjs --json            machine-readable output

Exit code: 0 if all required checks pass, 1 otherwise.`;
}

async function loadEnvFile(path) {
  try {
    const text = await readFile(path, 'utf8');
    const result = {};
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      // strip surrounding quotes
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      result[key] = val;
    }
    return result;
  } catch (e) {
    if (e.code === 'ENOENT') {
      // Not fatal — fall back to process.env. Surface the fallback on
      // stderr so an operator on a fresh machine doesn't think the env
      // file was validated when it was actually absent. stderr keeps
      // --json output (stdout) clean for machine consumption.
      console.error(`  note: env file not found: ${path} — falling back to process.env only`);
      return {};
    }
    throw e;
  }
}

function isJwtWithRole(value, role) {
  const parts = value.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload.role === role;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Live pings
// ---------------------------------------------------------------------------

async function stripePing(key) {
  try {
    const res = await fetch('https://api.stripe.com/v1/account', {
      headers: { authorization: `Bearer ${key}` },
    });
    if (res.status === 200) {
      const json = await res.json();
      return { ok: true, detail: `account=${json.id ?? 'unknown'} mode=${key.startsWith('sk_test_') ? 'test' : 'live'}` };
    }
    return { ok: false, detail: `Stripe ${res.status} ${res.statusText}` };
  } catch (e) {
    return { ok: false, detail: `network: ${e.message}` };
  }
}

async function telnyxPing(key) {
  try {
    const res = await fetch('https://api.telnyx.com/v2/whoami', {
      headers: { authorization: `Bearer ${key}` },
    });
    if (res.status === 200) {
      const json = await res.json();
      return { ok: true, detail: `org=${json?.data?.organization_id ?? 'unknown'}` };
    }
    return { ok: false, detail: `Telnyx ${res.status} ${res.statusText}` };
  } catch (e) {
    return { ok: false, detail: `network: ${e.message}` };
  }
}

async function telnyxProfilePing(apiKey, profileId) {
  if (!apiKey) return { ok: false, detail: 'cannot ping profile without TELNYX_API_KEY' };
  try {
    const res = await fetch(`https://api.telnyx.com/v2/messaging_profiles/${profileId}`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    if (res.status === 200) {
      const json = await res.json();
      return { ok: true, detail: `profile_name=${json?.data?.name ?? 'unknown'}` };
    }
    return { ok: false, detail: `Telnyx profile ${res.status}` };
  } catch (e) {
    return { ok: false, detail: `network: ${e.message}` };
  }
}

async function openaiPing(key) {
  try {
    const res = await fetch('https://api.openai.com/v1/models', {
      headers: { authorization: `Bearer ${key}` },
    });
    if (res.status === 200) {
      const json = await res.json();
      const hasEmbeddingModel = (json.data ?? []).some((m) => m.id === 'text-embedding-3-small');
      return {
        ok: true,
        detail: `${json.data?.length ?? 0} models${hasEmbeddingModel ? ', text-embedding-3-small available' : ', text-embedding-3-small NOT in list'}`,
      };
    }
    return { ok: false, detail: `OpenAI ${res.status} ${res.statusText}` };
  } catch (e) {
    return { ok: false, detail: `network: ${e.message}` };
  }
}

/**
 * The Supabase env file is shared between Edge Functions (Docker context,
 * where `host.docker.internal` resolves to the host machine) and host-side
 * tooling (where it doesn't). Swap to localhost for host-side pings.
 */
function hostReachableUrl(url) {
  return url.replace('host.docker.internal', '127.0.0.1');
}

async function supabaseUrlPing(url) {
  const target = hostReachableUrl(url);
  try {
    const res = await fetch(`${target}/rest/v1/`, { method: 'GET' });
    // Anonymous request without apikey → 401 expected; what we want is
    // "host reachable, Kong returned a sensible response". 5xx means
    // Kong/PostgREST is unhealthy and must NOT pass — an operator
    // checking before secret rotation needs the truth.
    if (res.status >= 200 && res.status < 500) {
      const note = target !== url ? ` (rewrote ${url} → ${target} for host-side fetch)` : '';
      return { ok: true, detail: `reachable, status ${res.status}${note}` };
    }
    if (res.status >= 500) {
      return { ok: false, detail: `server error ${res.status} — Supabase/Kong may be unhealthy` };
    }
    return { ok: false, detail: `unexpected status ${res.status}` };
  } catch (e) {
    return { ok: false, detail: `network: ${e.message}` };
  }
}

async function supabaseRolePing(url, jwt, expectedRole) {
  if (!url) return { ok: false, detail: 'cannot ping without SUPABASE_URL' };
  const target = hostReachableUrl(url);
  try {
    // Probe a public table that exists in every DialTone deployment.
    // RLS will enforce role-appropriate behavior; for service_role this
    // returns rows; for anon it returns 200 with empty (RLS filtered) or 401.
    const res = await fetch(`${target}/rest/v1/restaurants?select=id&limit=1`, {
      headers: {
        apikey: jwt,
        authorization: `Bearer ${jwt}`,
      },
    });
    if (res.status === 200) {
      const json = await res.json();
      return {
        ok: true,
        detail: `${expectedRole} fetched ${Array.isArray(json) ? json.length : '?'} row(s)`,
      };
    }
    if (res.status === 401) {
      return { ok: false, detail: 'JWT rejected by Supabase Auth (401)' };
    }
    return { ok: false, detail: `Supabase ${res.status}` };
  } catch (e) {
    return { ok: false, detail: `network: ${e.message}` };
  }
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function printHumanReport(results, mockSummary, counts) {
  const STATUS_GLYPH = { ok: '✓', warn: '~', fail: '✗', skip: '·' };
  const STATUS_COLOR = {
    ok: (s) => `\x1b[32m${s}\x1b[0m`,
    warn: (s) => `\x1b[33m${s}\x1b[0m`,
    fail: (s) => `\x1b[31m${s}\x1b[0m`,
    skip: (s) => `\x1b[90m${s}\x1b[0m`,
  };

  console.log(`\nDialTone — secret check (env: ${ENV_FILE}, live: ${LIVE})\n`);
  for (const r of results) {
    const glyph = STATUS_COLOR[r.status](STATUS_GLYPH[r.status]);
    const head = `  ${glyph}  ${r.name.padEnd(34)}${STATUS_COLOR[r.status](r.status)}`;
    console.log(head);
    for (const m of r.messages) console.log(`        ${m}`);
    if (r.note && (r.status === 'fail' || r.status === 'warn' || r.status === 'skip')) {
      console.log(`        \x1b[90mnote: ${r.note}\x1b[0m`);
    }
  }

  console.log('\n  Mock mode:');
  for (const [k, v] of Object.entries(mockSummary)) {
    console.log(`    ${k.padEnd(22)} = ${v}`);
  }

  const totals = `\n  ok=${counts.ok ?? 0}  warn=${counts.warn ?? 0}  fail=${counts.fail ?? 0}  skip=${counts.skip ?? 0}`;
  console.log(totals);

  if ((counts.fail ?? 0) > 0) {
    console.log(`\n  ${STATUS_COLOR.fail('FAIL')}: one or more required checks failed.\n`);
  } else if ((counts.warn ?? 0) > 0) {
    console.log(`\n  ${STATUS_COLOR.warn('OK with warnings')}: missing keys covered by mock-mode for local dev. Set them before production.\n`);
  } else {
    console.log(`\n  ${STATUS_COLOR.ok('OK')}: all checks passed.\n`);
  }
}
