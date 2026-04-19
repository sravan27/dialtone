import { createBrowserSupabaseClient } from '@dialtone/shared';

/**
 * Singleton Supabase browser client for the admin app.
 * Initialised once from Vite env vars; imported wherever DB access is needed.
 */
export const supabase = createBrowserSupabaseClient({
  url: import.meta.env.VITE_SUPABASE_URL as string,
  anonKey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
});
