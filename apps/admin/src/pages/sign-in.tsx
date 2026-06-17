import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { supabase } from '../lib/supabase';
import { SignInSchema, type SignInValues } from '../lib/schemas';
import { canManageMenu } from '../lib/role';
import type { StaffRole } from '../lib/role';
import { Button } from '../components/ui/button';
import { Input, Label, FieldError } from '../components/ui/input';

/**
 * Public sign-in page.
 * Redirects to /menu for owners and managers, /orders for staff.
 */
export function SignInPage() {
  const navigate = useNavigate();
  const [serverError, setServerError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<SignInValues>({ resolver: zodResolver(SignInSchema) });

  const onSubmit = async ({ email, password }: SignInValues) => {
    setServerError(null);

    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error || !data.user) {
      setServerError(error?.message ?? 'Sign-in failed. Please try again.');
      return;
    }

    // Resolve role to pick the landing page.
    const { data: staffRow } = await supabase
      .from('staff')
      .select('role')
      .eq('user_id', data.user.id)
      .eq('is_active', true)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    const role = (staffRow?.role ?? 'staff') as StaffRole;
    navigate(canManageMenu(role) ? '/menu' : '/orders', { replace: true });
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-stone-50 px-4 dark:bg-stone-950">
      <div className="w-full max-w-sm space-y-8">
        {/* Header */}
        <div className="space-y-1">
          <p className="text-xs uppercase tracking-widest text-emerald-600 dark:text-emerald-400">DialTone</p>
          <h1 className="text-2xl font-semibold text-stone-900 dark:text-stone-100">Admin sign in</h1>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              placeholder="you@restaurant.com"
              {...register('email')}
            />
            <FieldError message={errors.email?.message} />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              placeholder="••••••••"
              {...register('password')}
            />
            <FieldError message={errors.password?.message} />
          </div>

          {serverError && (
            <p className="rounded-lg bg-red-100 px-3 py-2 text-sm text-red-700 dark:bg-red-500/10 dark:text-red-400">
              {serverError}
            </p>
          )}

          <Button type="submit" className="w-full" loading={isSubmitting}>
            Sign in
          </Button>
        </form>
      </div>
    </div>
  );
}
