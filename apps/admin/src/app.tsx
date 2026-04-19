import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './lib/auth-context';
import { canManageMenu } from './lib/role';
import { AppLayout } from './components/layout/app-layout';
import { Spinner } from './components/ui/spinner';
import { SignInPage } from './pages/sign-in';
import { MenuPage } from './pages/menu/menu-page';
import { HoursPage } from './pages/hours/hours-page';
import { OrdersPage } from './pages/orders/orders-page';
import { NewOrderPage } from './pages/orders/new-order-page';
import { PaymentsSettingsPage } from './pages/settings/payments-page';

/**
 * Redirects unauthenticated users to /sign-in.
 * Shows a full-screen spinner while the session is resolving.
 */
function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-950">
        <Spinner size="lg" />
      </div>
    );
  }
  return user ? <>{children}</> : <Navigate to="/sign-in" replace />;
}

/**
 * Redirects authenticated users away from /sign-in.
 */
function PublicRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-950">
        <Spinner size="lg" />
      </div>
    );
  }
  return !user ? <>{children}</> : <Navigate to="/orders" replace />;
}

/**
 * Root index redirect — owners/managers land on /menu, staff on /orders.
 */
function RootRedirect() {
  const { staffRole } = useAuth();
  if (!staffRole) return <Navigate to="/sign-in" replace />;
  return <Navigate to={canManageMenu(staffRole) ? '/menu' : '/orders'} replace />;
}

/**
 * Route guard for menu/hours pages — redirects staff to /orders.
 */
function ManagerRoute({ children }: { children: React.ReactNode }) {
  const { staffRole } = useAuth();
  if (!staffRole || !canManageMenu(staffRole)) return <Navigate to="/orders" replace />;
  return <>{children}</>;
}

function AppRoutes() {
  return (
    <Routes>
      {/* Public */}
      <Route
        path="/sign-in"
        element={
          <PublicRoute>
            <SignInPage />
          </PublicRoute>
        }
      />

      {/* Protected */}
      <Route
        element={
          <ProtectedRoute>
            <AppLayout />
          </ProtectedRoute>
        }
      >
        <Route index element={<RootRedirect />} />
        <Route
          path="/menu"
          element={
            <ManagerRoute>
              <MenuPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/hours"
          element={
            <ManagerRoute>
              <HoursPage />
            </ManagerRoute>
          }
        />
        <Route path="/orders" element={<OrdersPage />} />
        <Route path="/orders/new" element={<NewOrderPage />} />
        <Route
          path="/settings/payments"
          element={
            <ManagerRoute>
              <PaymentsSettingsPage />
            </ManagerRoute>
          }
        />
        <Route path="*" element={<Navigate to="/orders" replace />} />
      </Route>
    </Routes>
  );
}

/**
 * Application root — wraps everything in AuthProvider.
 * BrowserRouter is provided by main.tsx.
 */
export function App() {
  return (
    <AuthProvider>
      <AppRoutes />
    </AuthProvider>
  );
}

