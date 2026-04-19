import { createBrowserSupabaseClient } from '@dialtone/shared';

export const supabase = createBrowserSupabaseClient({
  anonKey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
  url: import.meta.env.VITE_SUPABASE_URL as string,
});