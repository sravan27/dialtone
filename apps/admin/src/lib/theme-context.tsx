import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';

type Theme = 'light' | 'dark';

interface ThemeContextValue {
  theme: Theme;
  setTheme: (next: Theme) => void;
  toggle: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const STORAGE_KEY = 'dialtone.admin.theme';
// Default is `'light'` — the customer-facing post-payment pages are
// light-themed and admin now matches, addressing pre-launch customer
// pushback on the dark-only operator surface (#278). Operators who
// prefer the original dark theme toggle via the sun/moon button in
// the sidebar.
const DEFAULT_THEME: Theme = 'light';

function readStored(): Theme {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === 'dark' ? 'dark' : value === 'light' ? 'light' : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

function applyToDom(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'dark') root.classList.add('dark');
  else root.classList.remove('dark');
}

/**
 * Per-user theme provider for admin. Reads `localStorage.dialtone.admin.theme`
 * on boot, defaults to `'light'` per #278 (matches the customer-facing
 * post-payment pages and addresses pre-launch customer pushback on dark-only).
 * Operators who prefer the original dark theme toggle via the sun/moon button
 * in the sidebar. Cross-device sync is deferred — localStorage only in v1.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => {
    const initial = readStored();
    if (typeof document !== 'undefined') applyToDom(initial);
    return initial;
  });

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // localStorage may be disabled — swallow; state still flips for the session.
    }
    applyToDom(next);
  }, []);

  const toggle = useCallback(() => {
    setTheme(theme === 'light' ? 'dark' : 'light');
  }, [theme, setTheme]);

  // Re-apply on every theme change so the class stays in sync even after
  // hot reload / Strict-Mode double-render scenarios.
  useEffect(() => {
    applyToDom(theme);
  }, [theme]);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, toggle }}>
      {children}
    </ThemeContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- useTheme hook is intentionally co-located with ThemeProvider; splitting would risk circular imports
export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used inside a ThemeProvider');
  }
  return ctx;
}
