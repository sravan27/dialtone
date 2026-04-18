import { createClient } from '@supabase/supabase-js';
import type { Database } from './types';

type SupabaseClientConfig = {
  url: string;
  anonKey: string;
};

export function createBrowserSupabaseClient(config: SupabaseClientConfig) {
  const { url, anonKey } = config;

  if (!url || !anonKey) {
    throw new Error('Supabase environment variables are missing.');
  }

  return createClient<Database>(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
}
