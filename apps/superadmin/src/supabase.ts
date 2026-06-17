import { createBrowserSupabaseClient } from '@dialtone/shared';

export const supabase = createBrowserSupabaseClient({
  url: import.meta.env.VITE_SUPABASE_URL as string,
  anonKey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
});

export const functionsBase = `${(import.meta.env.VITE_SUPABASE_URL as string).replace(/\/$/, '')}/functions/v1`;
