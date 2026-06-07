import { describe, expect, it } from 'vitest';
import {
  ALLOWED_FONTS,
  BRAND_FALLBACKS,
  FALLBACK_PRIMARY,
  FALLBACK_SECONDARY,
  SYSTEM_FONT_STACK,
  googleFontHref,
  hexToRgba,
  isAllowedFont,
  isHexColor,
  safeFontFamily,
  safeLogoUrl,
} from '../../src/branding/branding';

describe('branding fallback constants', () => {
  it('exposes a hex DialTone primary fallback', () => {
    expect(FALLBACK_PRIMARY).toMatch(/^#[0-9a-fA-F]{6}$/);
  });

  it('exposes a hex DialTone secondary fallback', () => {
    expect(FALLBACK_SECONDARY).toMatch(/^#[0-9a-fA-F]{6}$/);
  });

  it('exposes a system font stack as a string', () => {
    expect(typeof SYSTEM_FONT_STACK).toBe('string');
    expect(SYSTEM_FONT_STACK.length).toBeGreaterThan(0);
  });

  it('exposes BRAND_FALLBACKS bundle with primary, secondary, and font_stack', () => {
    expect(BRAND_FALLBACKS.primary).toBe(FALLBACK_PRIMARY);
    expect(BRAND_FALLBACKS.secondary).toBe(FALLBACK_SECONDARY);
    expect(BRAND_FALLBACKS.font_stack).toBe(SYSTEM_FONT_STACK);
  });
});

describe('safeFontFamily', () => {
  it('returns the system stack for null', () => {
    expect(safeFontFamily(null)).toBe(SYSTEM_FONT_STACK);
  });

  it('returns the system stack for undefined', () => {
    expect(safeFontFamily(undefined)).toBe(SYSTEM_FONT_STACK);
  });

  it('returns the system stack for empty string', () => {
    expect(safeFontFamily('')).toBe(SYSTEM_FONT_STACK);
  });

  it('returns the system stack for whitespace-only input', () => {
    expect(safeFontFamily('   ')).toBe(SYSTEM_FONT_STACK);
  });

  it('wraps a clean font name in quotes and appends the system stack', () => {
    expect(safeFontFamily('Inter')).toBe(`"Inter", ${SYSTEM_FONT_STACK}`);
  });

  it('preserves multi-word font names', () => {
    expect(safeFontFamily('Playfair Display')).toBe(
      `"Playfair Display", ${SYSTEM_FONT_STACK}`,
    );
  });

  it('preserves hyphenated font names', () => {
    expect(safeFontFamily('IBM-Plex')).toBe(`"IBM-Plex", ${SYSTEM_FONT_STACK}`);
  });

  it('strips characters that could escape the CSS context', () => {
    // Attempt to inject a property: `Inter; background: url(evil)`.
    // The semicolon, colon, parens, and slash all get stripped.
    const result = safeFontFamily('Inter; background: url(evil)');
    expect(result).not.toContain(';');
    expect(result).not.toContain(':');
    expect(result).not.toContain('(');
    expect(result).not.toContain(')');
    expect(result).not.toContain('/');
  });

  it('strips the dangerous chars but keeps the safe prefix', () => {
    expect(safeFontFamily('Inter</style><script>alert(1)</script>')).toBe(
      `"Interstylescriptalert1script", ${SYSTEM_FONT_STACK}`,
    );
  });

  it('returns the system stack if input becomes empty after sanitizing', () => {
    expect(safeFontFamily('!!@#$%^&*()')).toBe(SYSTEM_FONT_STACK);
  });
});

describe('googleFontHref', () => {
  it('returns null for null', () => {
    expect(googleFontHref(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(googleFontHref(undefined)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(googleFontHref('')).toBeNull();
  });

  it('returns null for whitespace-only input', () => {
    expect(googleFontHref('   ')).toBeNull();
  });

  it('returns null when sanitizing strips everything', () => {
    expect(googleFontHref('!!@#$%^&*()')).toBeNull();
  });

  it('builds a Google Fonts URL for a single-word family', () => {
    expect(googleFontHref('Inter')).toBe(
      'https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap',
    );
  });

  it('encodes spaces as plus signs (Google Fonts URL convention)', () => {
    expect(googleFontHref('Playfair Display')).toBe(
      'https://fonts.googleapis.com/css2?family=Playfair+Display:wght@400;600;700&display=swap',
    );
  });

  it('preserves hyphens in family names', () => {
    expect(googleFontHref('IBM-Plex')).toBe(
      'https://fonts.googleapis.com/css2?family=IBM-Plex:wght@400;600;700&display=swap',
    );
  });

  it('strips dangerous characters from the family segment of the URL', () => {
    // Confirm that user input can't pivot into adding new query params
    // or breaking out of an HTML attribute when this URL is rendered
    // into a <link href="..."> tag.
    const url = googleFontHref('Inter" onload="alert(1)');
    expect(url).not.toBeNull();
    // The full URL legitimately contains `=` (query separator) and `:`
    // (the `:wght@...` weight spec). Restrict the assertion to the
    // family segment — the only part influenced by user input.
    const familySegment = url!.split('?family=')[1].split(':wght')[0];
    expect(familySegment).not.toContain('"');
    expect(familySegment).not.toContain('=');
    expect(familySegment).not.toContain('&');
    expect(familySegment).not.toContain('(');
    expect(familySegment).not.toContain(')');
  });
});

describe('hexToRgba', () => {
  it('converts a 6-digit hex to an rgba() string', () => {
    expect(hexToRgba('#F5C14A', 0.1)).toBe('rgba(245, 193, 74, 0.1)');
  });

  it('handles uppercase hex digits', () => {
    expect(hexToRgba('#FFFFFF', 1)).toBe('rgba(255, 255, 255, 1)');
  });

  it('handles lowercase hex digits', () => {
    expect(hexToRgba('#000000', 0)).toBe('rgba(0, 0, 0, 0)');
  });

  it('handles mixed-case hex digits', () => {
    expect(hexToRgba('#aB1cD2', 0.5)).toBe('rgba(171, 28, 210, 0.5)');
  });

  it('clamps alpha above 1 to 1', () => {
    expect(hexToRgba('#06234B', 2)).toBe('rgba(6, 35, 75, 1)');
  });

  it('clamps alpha below 0 to 0', () => {
    expect(hexToRgba('#06234B', -0.5)).toBe('rgba(6, 35, 75, 0)');
  });

  it('returns the input unchanged for #RGB shorthand', () => {
    // #FFC + '1A' would have produced '#FFC1A' (5-digit invalid CSS).
    // The new helper opts to render a less-subtle opaque tint rather
    // than emit broken CSS.
    expect(hexToRgba('#FFC', 0.1)).toBe('#FFC');
  });

  it('returns the input unchanged for #RRGGBBAA (already has alpha)', () => {
    expect(hexToRgba('#06234B80', 0.5)).toBe('#06234B80');
  });

  it('returns the input unchanged for rgb() values', () => {
    expect(hexToRgba('rgb(245, 193, 74)', 0.5)).toBe('rgb(245, 193, 74)');
  });

  it('returns the input unchanged for malformed input', () => {
    expect(hexToRgba('not a color', 0.5)).toBe('not a color');
    expect(hexToRgba('#GGHHII', 0.5)).toBe('#GGHHII');
    expect(hexToRgba('', 0.5)).toBe('');
  });
});

describe('safeLogoUrl', () => {
  it('returns null for null', () => {
    expect(safeLogoUrl(null)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(safeLogoUrl(undefined)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(safeLogoUrl('')).toBeNull();
  });

  it('returns the URL unchanged for an https:// scheme', () => {
    expect(safeLogoUrl('https://cdn.example.com/logo.png')).toBe(
      'https://cdn.example.com/logo.png',
    );
  });

  it('returns the URL unchanged for an http:// scheme', () => {
    expect(safeLogoUrl('http://example.com/logo.png')).toBe(
      'http://example.com/logo.png',
    );
  });

  it('accepts uppercase HTTPS:// scheme', () => {
    expect(safeLogoUrl('HTTPS://cdn.example.com/logo.png')).toBe(
      'HTTPS://cdn.example.com/logo.png',
    );
  });

  it('rejects data: URLs (memory pressure / arbitrary content vector)', () => {
    expect(safeLogoUrl('data:image/svg+xml;base64,PHN2Zw==')).toBeNull();
  });

  it('rejects javascript: URLs even though img src does not execute them', () => {
    expect(safeLogoUrl('javascript:alert(1)')).toBeNull();
  });

  it('rejects mailto: URLs', () => {
    expect(safeLogoUrl('mailto:foo@example.com')).toBeNull();
  });

  it('rejects scheme-relative URLs', () => {
    // `//cdn.example.com/logo.png` — relies on the page scheme. Reject so
    // the helper produces deterministic, fully-qualified URLs.
    expect(safeLogoUrl('//cdn.example.com/logo.png')).toBeNull();
  });

  it('rejects relative paths', () => {
    expect(safeLogoUrl('/logos/foo.png')).toBeNull();
    expect(safeLogoUrl('logo.png')).toBeNull();
  });

  it('rejects malformed input', () => {
    expect(safeLogoUrl('not a url')).toBeNull();
  });
});

describe('isAllowedFont', () => {
  it('accepts null/empty (means use the system default)', () => {
    expect(isAllowedFont(null)).toBe(true);
    expect(isAllowedFont(undefined)).toBe(true);
    expect(isAllowedFont('')).toBe(true);
    expect(isAllowedFont('   ')).toBe(true);
  });

  it('accepts every curated font', () => {
    for (const font of ALLOWED_FONTS) {
      expect(isAllowedFont(font)).toBe(true);
    }
  });

  it('rejects off-list fonts (case-sensitive exact match)', () => {
    expect(isAllowedFont('Comic Sans MS')).toBe(false);
    expect(isAllowedFont('inter')).toBe(false); // wrong case
    expect(isAllowedFont('Inter; }')).toBe(false); // injection attempt
  });
});

describe('isHexColor', () => {
  it('accepts #RRGGBB in either case', () => {
    expect(isHexColor('#1F4068')).toBe(true);
    expect(isHexColor('#abcdef')).toBe(true);
  });

  it('rejects shorthand, missing hash, wrong length, and null', () => {
    expect(isHexColor('#FFF')).toBe(false);
    expect(isHexColor('1F4068')).toBe(false);
    expect(isHexColor('#1F40688')).toBe(false);
    expect(isHexColor('rgb(0,0,0)')).toBe(false);
    expect(isHexColor(null)).toBe(false);
    expect(isHexColor(undefined)).toBe(false);
  });
});
