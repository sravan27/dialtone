import { describe, expect, it } from 'vitest';

import {
  ALLOWED_LOGO_MIME,
  MAX_LOGO_BYTES,
  cacheBustedLogoUrl,
  extForMime,
  logoObjectPath,
  validateLogoFile,
} from '../src/lib/branding-editor';

describe('extForMime', () => {
  it('maps each allowed MIME to an extension', () => {
    expect(extForMime('image/png')).toBe('png');
    expect(extForMime('image/jpeg')).toBe('jpg');
    expect(extForMime('image/svg+xml')).toBe('svg');
    expect(extForMime('image/webp')).toBe('webp');
  });

  it('returns null for unsupported types', () => {
    expect(extForMime('image/gif')).toBeNull();
    expect(extForMime('application/pdf')).toBeNull();
    expect(extForMime('')).toBeNull();
  });

  it('ALLOWED_LOGO_MIME lists exactly the mapped types', () => {
    expect(new Set(ALLOWED_LOGO_MIME)).toEqual(
      new Set(['image/png', 'image/jpeg', 'image/svg+xml', 'image/webp']),
    );
  });
});

describe('validateLogoFile', () => {
  it('accepts a valid file and returns its extension', () => {
    expect(validateLogoFile({ type: 'image/png', size: 5000 })).toEqual({ ok: true, ext: 'png' });
  });

  it('rejects an unsupported type', () => {
    const result = validateLogoFile({ type: 'image/gif', size: 5000 });
    expect(result.ok).toBe(false);
  });

  it('rejects a file over the size cap', () => {
    const result = validateLogoFile({ type: 'image/png', size: MAX_LOGO_BYTES + 1 });
    expect(result).toEqual({ ok: false, error: 'Logo is too large. Max size is 1 MB.' });
  });

  it('accepts a file exactly at the cap', () => {
    expect(validateLogoFile({ type: 'image/png', size: MAX_LOGO_BYTES })).toEqual({
      ok: true,
      ext: 'png',
    });
  });

  it('rejects an empty file', () => {
    expect(validateLogoFile({ type: 'image/png', size: 0 })).toEqual({
      ok: false,
      error: 'That file is empty.',
    });
  });
});

describe('logoObjectPath', () => {
  it('keys the object by restaurant id', () => {
    expect(logoObjectPath('11111111-1111-1111-1111-111111111111', 'png')).toBe(
      '11111111-1111-1111-1111-111111111111/logo.png',
    );
  });
});

describe('cacheBustedLogoUrl', () => {
  it('appends a version param when none exists', () => {
    expect(cacheBustedLogoUrl('https://x/logo.png', 42)).toBe('https://x/logo.png?v=42');
  });

  it('uses & when the URL already has a query string', () => {
    expect(cacheBustedLogoUrl('https://x/logo.png?token=1', 42)).toBe(
      'https://x/logo.png?token=1&v=42',
    );
  });
});
