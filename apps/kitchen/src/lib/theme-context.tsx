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

const STORAGE_KEY = 'dialtone.kitchen.theme';
// Default is `'dark'` — kitchens are typically lower-light environments,
// dark high-contrast displays read better under heat-lamp glow. Light
// is opt-in for daytime / counter / dine-in setups where bright is fine.
// Admin's default is `'light'` per #278; this is the deliberate split.
const DEFAULT_THEME: Theme = 'dark';

function readStored(): Theme {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === 'light' ? 'light' : value === 'dark' ? 'dark' : DEFAULT_THEME;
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
 * Per-user theme provider for kitchen. Defaults to `'dark'` (see
 * `DEFAULT_THEME`) so an unbranded kitchen tablet shows the pre-#279
 * visual identity on first load. The inline script in `index.html`
 * applies `.dark` before paint to avoid a light → dark FOUC for
 * first-time users.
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
