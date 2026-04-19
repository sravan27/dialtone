import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { cn } from '@dialtone/shared';
import { useAuth } from '../../lib/auth-context';
import { canManageHours, canManageMenu } from '../../lib/role';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';

interface NavItem {
  to: string;
  label: string;
}

/**
 * Root shell for authenticated admin pages.
 * Renders a fixed left sidebar with role-aware navigation and a main content area.
 */
export function AppLayout() {
  const { restaurant, staffRole, signOut, loading } = useAuth();
  const navigate = useNavigate();

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-950">
        <Spinner size="lg" />
      </div>
    );
  }

  const navItems: NavItem[] = [
    { to: '/orders', label: 'Orders' },
    ...(staffRole && canManageMenu(staffRole) ? [{ to: '/menu', label: 'Menu' }] : []),
    ...(staffRole && canManageHours(staffRole) ? [{ to: '/hours', label: 'Hours' }] : []),
    ...(staffRole && canManageMenu(staffRole)
      ? [{ to: '/settings/payments', label: 'Payments' }]
      : []),
  ];

  const handleSignOut = async () => {
    await signOut();
    navigate('/sign-in', { replace: true });
  };

  return (
    <div className="flex min-h-screen bg-stone-950 text-stone-100">
      {/* Sidebar */}
      <aside className="flex w-56 flex-col border-r border-white/10 bg-stone-900">
        {/* Logo / restaurant name */}
        <div className="border-b border-white/10 px-5 py-5">
          <p className="text-xs uppercase tracking-widest text-emerald-400">DialTone</p>
          <p className="mt-0.5 truncate text-sm font-semibold text-stone-100">
            {restaurant?.name ?? '—'}
          </p>
        </div>

        {/* Nav links */}
        <nav className="flex-1 space-y-0.5 px-2 py-3">
          {navItems.map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                cn(
                  'flex items-center rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                  isActive
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'text-stone-400 hover:bg-white/5 hover:text-stone-100',
                )
              }
            >
              {label}
            </NavLink>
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
