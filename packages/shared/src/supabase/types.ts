export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

// Replace this scaffold with `supabase gen types typescript` output in M2 once the dev project exists.
export type Database = {
  public: {
    Tables: Record<string, never>;
    Views: Record<string, never>;
    Functions: Record<string, never>;
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};