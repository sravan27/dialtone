import { KitchenBoard } from './components/KitchenBoard';

// Restaurant ID injected via env var or URL param
// In production this comes from the auth session
const restaurantId =
  new URLSearchParams(window.location.search).get('restaurant_id') ??
  import.meta.env.VITE_RESTAURANT_ID ??
  '';

export default function App() {
  if (!restaurantId) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        background: '#0F0F0F',
        color: '#EF4444',
        fontFamily: 'monospace',
        fontSize: '13px',
        letterSpacing: '0.1em',
      }}>
        MISSING RESTAURANT ID — add ?restaurant_id=uuid to URL
      </div>
    );
  }

  return <KitchenBoard restaurantId={restaurantId} />;
}
