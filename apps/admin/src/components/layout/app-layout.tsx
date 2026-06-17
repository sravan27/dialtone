import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';

/**
 * Track whether we're below the `md` Tailwind breakpoint (768px).
 * Used by AppLayout to gate the `inert` attribute on the off-canvas
 * sidebar: when the drawer is closed on mobile, the entire <aside>
 * is off-screen via `-translate-x-full` but CSS transforms do NOT
 * remove the subtree from the tab order — keyboard users would Tab
 * through invisible nav links and could activate routes they
 * cannot see. `inert` removes the subtree from focus + pointer +
 * AT entirely; gating on `isMobile` avoids accidentally inerting
 * the always-visible desktop sidebar.
 *
 * Greptile P1 on PR #267.
 */
function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const handler = (e: MediaQueryListEvent): void => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return (): void => mq.removeEventListener('change', handler);
  }, []);
  return isMobile;
}
import { cn } from '@dialtone/shared';
import { useAuth } from '../../lib/auth-context';
import { useTheme } from '../../lib/theme-context';
import { canManageHours, canManageMenu } from '../../lib/role';
import { FALLBACK_PRIMARY, googleFontHref, hexToRgba, safeFontFamily, safeLogoUrl } from '../../lib/branding';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';

interface NavItem {
  to: string;
  label: string;
}

interface NavSection {
  heading?: string;
  /**
   * #137 — when set, the section heading renders as a NavLink to
   * this route (matches active-state styling with the rest of the
   * sidebar). When omitted, the heading is non-clickable plain text.
   */
  headingTo?: string;
  items: NavItem[];
}

/**
 * Root shell for authenticated admin pages.
 *
 * Layout:
 *   - **Desktop (≥ md):** fixed left sidebar (`w-56`) + main content,
 *     identical to the original pre-#266 shell.
 *   - **Mobile (< md):** sidebar hidden by default. Top app-bar shows
 *     the restaurant logo + display name + hamburger button. Hamburger
 *     slides the same sidebar in as an off-canvas drawer with a
 *     dismissible backdrop.
 *
 * Drawer dismissal triggers: backdrop click, ESC key, route change
 * (via `useLocation` effect — closes after every nav so the user
 * doesn't have to tap twice).
 */
export function AppLayout() {
  const {
    restaurant,
    restaurantMemberships,
    setActiveRestaurant,
    staffRole,
    signOut,
    loading,
  } = useAuth();
  const { theme, toggle: toggleTheme } = useTheme();
  const navigate = useNavigate();
  const location = useLocation();
  const isMobile = useIsMobile();
  const [navOpen, setNavOpen] = useState(false);

  const primary = restaurant?.primary_color ?? FALLBACK_PRIMARY;
  const secondary = restaurant?.secondary_color ?? null;
  const displayName = restaurant?.display_name ?? restaurant?.name ?? 'DialTone';
  const tagline = restaurant?.tagline ?? null;
  const fontFamily = safeFontFamily(restaurant?.font);
  const googleHref = googleFontHref(restaurant?.font);
  const logoSrc = safeLogoUrl(restaurant?.logo_url);
  const showRestaurantSwitcher = restaurantMemberships.length > 1 && restaurant !== null;

  // Apply restaurant font to document body
  useEffect(() => {
    const prev = document.body.style.fontFamily;
    document.body.style.fontFamily = fontFamily;
    return () => { document.body.style.fontFamily = prev; };
  }, [fontFamily]);

  // Inject Google Fonts stylesheet when a custom font is set
  useEffect(() => {
    if (!googleHref) return;
    const existing = document.getElementById('brand-font');
    if (existing) existing.remove();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = googleHref;
    link.id = 'brand-font';
    document.head.appendChild(link);
    return () => { document.getElementById('brand-font')?.remove(); };
  }, [googleHref]);

  // Close the mobile drawer on every route change.
  useEffect(() => { setNavOpen(false); }, [location.pathname]);

  // ESC closes the drawer.
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setNavOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navOpen]);

  // Lock body scroll while the mobile drawer is open. Without this,
  // two-finger scroll on mobile Safari (and trackpad scroll on any
  // browser narrow enough to be in mobile layout) reaches through
  // the translucent backdrop and scrolls the underlying content —
  // jarring during use, and causes a layout jump when the drawer
  // closes. Gated on isMobile so we never touch body overflow on
  // desktop where the sidebar is always visible. Captures the prior
  // overflow value so we restore exactly what was there (defends
  // against another component setting it). Greptile P2 on PR #267.
  useEffect(() => {
    if (!isMobile || !navOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return (): void => { document.body.style.overflow = prev; };
  }, [isMobile, navOpen]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-50 dark:bg-stone-950">
        <Spinner size="lg" />
      </div>
    );
  }

  const canManage = staffRole ? canManageMenu(staffRole) : false;
  const canHours = staffRole ? canManageHours(staffRole) : false;

  const navSections: NavSection[] = [
    {
      items: [
        { to: '/orders', label: 'Orders' },
        { to: '/reservations', label: 'Reservations' },
        { to: '/calls', label: 'Calls' },
        ...(canManage ? [{ to: '/menu', label: 'Menu' }] : []),
        ...(canHours ? [{ to: '/hours', label: 'Hours' }] : []),
      ],
    },
    ...(canManage
      ? [
          {
            heading: 'Settings',
            headingTo: '/settings',
            items: [
              { to: '/settings/payments', label: 'Payments' },
              { to: '/settings/tables', label: 'Tables' },
              { to: '/settings/reservations', label: 'Reservation rules' },
              { to: '/settings/knowledge', label: 'Knowledge base' },
              { to: '/settings/alcohol', label: 'Alcohol' },
            ],
          },
        ]
      : []),
  ];

  const handleSignOut = async () => {
    await signOut();
    navigate('/sign-in', { replace: true });
  };

  // Tint variants for brand-derived accents (selection bars, hover
  // states, ring colors, etc.). Exposing them as CSS vars at the root
  // means pages can use `var(--brand-primary-tint-15)` etc. without
  // recomputing `hexToRgba(primary, 0.15)` per render. Mirrors the
  // tint pattern in apps/kitchen/src/app.tsx.
  //
  // Light theme needs higher alpha than dark to stay visible on a
  // near-white surface — `tint-10` on stone-50 reads weaker than the
  // same on stone-950. The light values are tuned ~1.5× the dark
  // values; tracked in #278 and refined as surfaces land.
  const isDark = theme === 'dark';
  const tint10 = hexToRgba(primary, isDark ? 0.1 : 0.12);
  const tint15 = hexToRgba(primary, isDark ? 0.15 : 0.18);
  const tint20 = hexToRgba(primary, isDark ? 0.2 : 0.25);
  const tint30 = hexToRgba(primary, isDark ? 0.3 : 0.4);
  return (
    <div
      className="flex min-h-screen bg-stone-50 text-stone-900 dark:bg-stone-950 dark:text-stone-100"
      style={{
        '--brand-primary': primary,
        '--brand-secondary': secondary ?? primary,
        '--brand-primary-tint-10': tint10,
        '--brand-primary-tint-15': tint15,
        '--brand-primary-tint-20': tint20,
        '--brand-primary-tint-30': tint30,
      } as React.CSSProperties}
    >
      {/* Mobile-only top app-bar */}
      <header className="fixed inset-x-0 top-0 z-30 flex h-14 items-center gap-3 border-b border-stone-200 bg-stone-50/95 px-3 backdrop-blur md:hidden dark:border-white/10 dark:bg-stone-900/95">
        <button
          type="button"
          onClick={() => setNavOpen(true)}
          aria-label="Open navigation"
          aria-expanded={navOpen}
          aria-controls="admin-sidebar"
          className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-300 dark:hover:bg-white/5 dark:hover:text-stone-100"
        >
          {/* Hamburger icon (3 lines) */}
          <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <line x1="3" y1="6" x2="21" y2="6" />
            <line x1="3" y1="12" x2="21" y2="12" />
            <line x1="3" y1="18" x2="21" y2="18" />
          </svg>
        </button>
        {logoSrc && (
          <img
            src={logoSrc}
            alt=""
            aria-hidden="true"
            className="h-8 w-8 flex-shrink-0 rounded-sm object-cover"
          />
        )}
        <p className="min-w-0 truncate text-sm font-semibold text-stone-900 dark:text-stone-100">
          {displayName}
        </p>
        {showRestaurantSwitcher && (
          <>
            <label htmlFor="admin-mobile-restaurant-switcher" className="sr-only">Restaurant</label>
            <select
              id="admin-mobile-restaurant-switcher"
              value={restaurant.id}
              onChange={(event) => setActiveRestaurant(event.target.value)}
              className="ml-auto min-w-0 max-w-[42vw] rounded-md border border-stone-300 bg-white px-2 py-1.5 text-xs font-medium text-stone-900 shadow-sm dark:border-white/15 dark:bg-stone-950 dark:text-stone-100"
            >
              {restaurantMemberships.map((membership) => (
                <option key={membership.restaurant.id} value={membership.restaurant.id}>
                  {membership.restaurant.display_name ?? membership.restaurant.name}
                </option>
              ))}
            </select>
          </>
        )}
      </header>

      {/* Backdrop (mobile only, only when drawer open) */}
      {navOpen && (
        <button
          type="button"
          aria-label="Close navigation"
          onClick={() => setNavOpen(false)}
          className="fixed inset-0 z-40 bg-stone-900/40 md:hidden dark:bg-black/50"
        />
      )}

      {/* Sidebar — drawer on mobile, fixed on desktop.
          `inert` when off-screen on mobile keeps keyboard users from
          tabbing through invisible nav links (Greptile P1 on PR #267).
          Gated on isMobile so the always-visible desktop sidebar is
          NEVER inerted. */}
      <aside
        id="admin-sidebar"
        inert={isMobile && !navOpen}
        aria-hidden={isMobile && !navOpen}
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex w-60 flex-col border-r border-stone-200 bg-white transition-transform duration-200 ease-out md:relative md:w-60 md:translate-x-0 dark:border-white/10 dark:bg-stone-900',
          navOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        {/* Brand block — bigger logo on top, wordmark in serif (matches the
            customer-facing post-payment page), tagline as italic subtitle.
            Lifted from the original tight inline row per #278 acceptance. */}
        <div className="flex flex-col items-center gap-2 border-b border-stone-200 px-4 py-5 text-center dark:border-white/10">
          {logoSrc ? (
            <img
              src={logoSrc}
              alt=""
              aria-hidden="true"
              className="h-12 w-12 flex-shrink-0 rounded-md object-cover"
            />
          ) : (
            <div
              aria-hidden="true"
              className="h-12 w-12 flex-shrink-0 rounded-md"
              style={{ backgroundColor: 'var(--brand-primary)' }}
            />
          )}
          <div className="min-w-0 w-full">
            <p
              className="truncate text-base font-semibold text-stone-900 dark:text-stone-100"
              style={{ fontFamily }}
            >
              {displayName}
            </p>
            {tagline && (
              <p className="mt-0.5 truncate text-[11px] italic text-stone-500 dark:text-stone-400">
                {tagline}
              </p>
            )}
            {showRestaurantSwitcher && (
              <div className="mt-3">
                <label htmlFor="admin-restaurant-switcher" className="sr-only">Restaurant</label>
                <select
                  id="admin-restaurant-switcher"
                  value={restaurant.id}
                  onChange={(event) => setActiveRestaurant(event.target.value)}
                  className="w-full rounded-md border border-stone-300 bg-white px-2.5 py-2 text-sm font-medium text-stone-900 shadow-sm transition focus:border-[var(--brand-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--brand-primary-tint-20)] dark:border-white/15 dark:bg-stone-950 dark:text-stone-100"
                >
                  {restaurantMemberships.map((membership) => (
                    <option key={membership.restaurant.id} value={membership.restaurant.id}>
                      {membership.restaurant.display_name ?? membership.restaurant.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          {/* Mobile-only close button inside the drawer for accessibility */}
          <button
            type="button"
            onClick={() => setNavOpen(false)}
            aria-label="Close navigation"
            className="absolute right-2 top-2 inline-flex h-8 w-8 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 md:hidden dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100"
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="6" y1="6" x2="18" y2="18" />
              <line x1="18" y1="6" x2="6" y2="18" />
            </svg>
          </button>
        </div>

        {/* Nav links */}
        <nav className="flex-1 space-y-3 overflow-y-auto px-2 py-3">
          {navSections.map((section, idx) => (
            <div key={section.heading ?? idx} className="space-y-0.5">
              {section.heading && section.headingTo ? (
                // #137 — heading routes to a real index page. Same
                // active-state styling as the sub-link NavLinks below.
                <NavLink
                  key={section.headingTo}
                  to={section.headingTo}
                  className={({ isActive }) =>
                    cn(
                      'flex items-center rounded-lg px-3 py-2.5 text-sm font-medium transition-colors',
                      !isActive && 'text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100',
                    )
                  }
                  style={({ isActive }) =>
                    isActive
                      ? { backgroundColor: tint15, color: primary }
                      : undefined
                  }
                >
                  {section.heading}
                </NavLink>
              ) : section.heading ? (
                <p className="flex items-center rounded-lg px-3 py-2.5 text-sm font-medium text-stone-600 dark:text-stone-400">
                  {section.heading}
                </p>
              ) : null}
              {section.items.map(({ to, label }) => (
                <NavLink
                  key={to}
                  to={to}
                  className={({ isActive }) =>
                    cn(
                      // py-2.5 (~44px tap target with text-sm + icon-less row) — meets the
                      // iOS 44px guideline on mobile while staying tight on desktop.
                      'flex items-center rounded-lg px-3 py-2.5 text-sm font-medium transition-colors',
                      !isActive && 'text-stone-600 hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100',
                    )
                  }
                  style={({ isActive }) =>
                    isActive
                      ? { backgroundColor: tint15, color: primary }
                      : undefined
                  }
                >
                  {label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        {/* Sign out + theme toggle */}
        <div className="flex items-center gap-2 border-t border-stone-200 p-3 dark:border-white/10">
          <Button
            variant="ghost"
            size="sm"
            className="flex-1 justify-start"
            onClick={handleSignOut}
          >
            Sign out
          </Button>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-stone-600 transition-colors hover:bg-stone-100 hover:text-stone-900 dark:text-stone-400 dark:hover:bg-white/5 dark:hover:text-stone-100"
          >
            {theme === 'dark' ? (
              /* Sun icon — currently dark, click to go light */
              <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
              </svg>
            ) : (
              /* Moon icon — currently light, click to go dark */
              <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              </svg>
            )}
          </button>
        </div>
      </aside>

      {/* Main content — `pt-14` on mobile reserves space for the fixed top app-bar */}
      <main className="flex-1 overflow-auto pt-14 md:pt-0">
        <Outlet />
      </main>
    </div>
  );
}
