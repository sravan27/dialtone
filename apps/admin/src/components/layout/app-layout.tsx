import { useEffect } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { cn } from '@dialtone/shared';
import { useAuth } from '../../lib/auth-context';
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
  items: NavItem[];
}

/**
 * Root shell for authenticated admin pages.
 * Renders a fixed left sidebar with role-aware navigation and a main content area.
 */
export function AppLayout() {
  const { restaurant, staffRole, signOut, loading } = useAuth();
  const navigate = useNavigate();

  const primary = restaurant?.primary_color ?? FALLBACK_PRIMARY;
  const displayName = restaurant?.display_name ?? restaurant?.name ?? 'DialTone';
  const fontFamily = safeFontFamily(restaurant?.font);
  const googleHref = googleFontHref(restaurant?.font);
  const logoSrc = safeLogoUrl(restaurant?.logo_url);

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

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-950">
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
        ...(canManage ? [{ to: '/menu', label: 'Menu' }] : []),
        ...(canHours ? [{ to: '/hours', label: 'Hours' }] : []),
      ],
    },
    ...(canManage
      ? [
          {
            heading: 'Settings',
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

  return (
    <div
      className="flex min-h-screen bg-stone-950 text-stone-100"
      style={{ '--brand-primary': primary } as React.CSSProperties}
    >
      {/* Sidebar */}
      <aside className="flex w-56 flex-col border-r border-white/10 bg-stone-900">
        {/* Logo / restaurant name */}
        <div className="flex items-center gap-3 border-b border-white/10 px-5 py-5">
          {logoSrc && (
            <img
              src={logoSrc}
              alt=""
              aria-hidden="true"
              className="h-9 w-9 flex-shrink-0 rounded-sm object-cover"
            />
          )}
          <div className="min-w-0">
            <p className="text-xs uppercase tracking-widest" style={{ color: primary }}>
              {displayName}
            </p>
            <p className="mt-0.5 truncate text-sm font-semibold text-stone-100">
              {displayName}
            </p>
          </div>
        </div>

        {/* Nav links */}
        <nav className="flex-1 space-y-3 px-2 py-3">
          {navSections.map((section, idx) => (
            <div key={section.heading ?? idx} className="space-y-0.5">
              {section.heading && (
                // Visual-only nav entry until #137 wires a real index page.
                // Mirrors the inactive NavLink styling below so it looks like
                // a sibling link rather than a chip/section caption — needed
                // for marketing screenshots. Drop this and restore a chip
                // style if #137 lands a real /settings route as a NavLink.
                <p className="flex items-center rounded-lg px-3 py-2 text-sm font-medium text-stone-400">
                  {section.heading}
                </p>
              )}
              {section.items.map(({ to, label }) => (
                <NavLink
                  key={to}
                  to={to}
                  className={({ isActive }) =>
                    cn(
                      'flex items-center rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                      !isActive && 'text-stone-400 hover:bg-white/5 hover:text-stone-100',
                    )
                  }
                  style={({ isActive }) =>
                    isActive
                      ? { backgroundColor: hexToRgba(primary, 0.15), color: primary }
                      : undefined
                  }
                >
                  {label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        {/* Sign out */}
        <div className="border-t border-white/10 p-3">
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start"
            onClick={handleSignOut}
          >
            Sign out
          </Button>
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 overflow-auto">
        <Outlet />
      </main>
    </div>
  );
}
