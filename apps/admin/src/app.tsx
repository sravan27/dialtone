import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './lib/auth-context';
import { ThemeProvider } from './lib/theme-context';
import { canManageMenu, isOwner } from './lib/role';
import { AppLayout } from './components/layout/app-layout';
import { Spinner } from './components/ui/spinner';
import { SignInPage } from './pages/sign-in';
import { AcceptInvitePage } from './pages/accept-invite';
import { StaffSettingsPage } from './pages/settings/staff-page';
import { MenuPage } from './pages/menu/menu-page';
import { HoursPage } from './pages/hours/hours-page';
import { OrdersPage } from './pages/orders/orders-page';
import { NewOrderPage } from './pages/orders/new-order-page';
import { OrderResultPage } from './pages/orders/order-result-page';
import { PaymentPage } from './pages/payment/payment-page';
import { PaymentsSettingsPage } from './pages/settings/payments-page';
import { OperationsSettingsPage } from './pages/settings/operations-page';
import { BrandingSettingsPage } from './pages/settings/branding-page';
import { SettingsIndexPage } from './pages/settings/index-page';
import { TablesPage } from './pages/settings/tables-page';
import { ReservationRulesPage } from './pages/settings/reservation-rules-page';
import { KnowledgePage } from './pages/settings/knowledge-page';
import { AlcoholSettingsPage } from './pages/settings/alcohol-page';
import { DemoSettingsPage } from './pages/settings/demo-page';
import { ReservationsPage } from './pages/reservations/reservations-page';
import { NewReservationPage } from './pages/reservations/new-reservation-page';
import { CallsPage } from './pages/calls/calls-page';

/**
 * Redirects unauthenticated users to /sign-in.
 * Shows a full-screen spinner while the session is resolving.
 */
function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-stone-50 dark:bg-stone-950">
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
      <div className="flex min-h-screen items-center justify-center bg-stone-50 dark:bg-stone-950">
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

function OwnerRoute({ children }: { children: React.ReactNode }) {
  const { staffRole } = useAuth();
  if (!staffRole || !isOwner(staffRole)) return <Navigate to="/orders" replace />;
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
      {/*
        Customer-facing Stripe Checkout landing pages. Public — the
        customer paying via SMS link has no admin session. Branding is
        loaded via the get_restaurant_branding RPC keyed by order_id.
        Both routes ride above the ProtectedRoute wrapper so they don't
        bounce to /sign-in.
      */}
      <Route path="/orders/:id/paid" element={<OrderResultPage kind="paid" />} />
      <Route path="/orders/:id/cancel" element={<OrderResultPage kind="cancel" />} />
      {/*
        Customer-facing tip-selection page. Public — reached via the
        SMS payment link (admin.dialtone.menu/p/<short_code>) sent
        after voice / admin manual-card finalize. Loads the order via
        the get_order_for_payment SECURITY DEFINER RPC scoped by
        short_code, then transitions to the embedded checkout (#93)
        once the customer picks a tip and Stripe returns a client_secret.
      */}
      <Route path="/p/:short_code" element={<PaymentPage />} />
      {/*
        Staff invite acceptance. Public — the recipient arrives from the
        Supabase invite email with an invite session (detectSessionInUrl)
        but no password yet, and has no business landing on /sign-in.
      */}
      <Route path="/accept-invite" element={<AcceptInvitePage />} />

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
        <Route path="/reservations" element={<ReservationsPage />} />
        <Route path="/reservations/new" element={<NewReservationPage />} />
        <Route path="/calls" element={<CallsPage />} />
        <Route
          path="/settings"
          element={
            <ManagerRoute>
              <SettingsIndexPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/payments"
          element={
            <ManagerRoute>
              <PaymentsSettingsPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/operations"
          element={
            <ManagerRoute>
              <OperationsSettingsPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/branding"
          element={
            <ManagerRoute>
              <BrandingSettingsPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/staff"
          element={
            <ManagerRoute>
              <StaffSettingsPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/tables"
          element={
            <ManagerRoute>
              <TablesPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/reservations"
          element={
            <ManagerRoute>
              <ReservationRulesPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/knowledge"
          element={
            <ManagerRoute>
              <KnowledgePage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/alcohol"
          element={
            <ManagerRoute>
              <AlcoholSettingsPage />
            </ManagerRoute>
          }
        />
        <Route
          path="/settings/demo"
          element={
            <OwnerRoute>
              <DemoSettingsPage />
            </OwnerRoute>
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
    <ThemeProvider>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </ThemeProvider>
  );
}

