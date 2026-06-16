/**
 * Settings > Knowledge base — owner-curated RAG sources.
 *
 * Each source is a short, topic-focused document (FAQ entry, dietary
 * policy, parking notes, etc). The voice agent retrieves matching
 * chunks via the `lookup_knowledge` tool when the caller asks a
 * general question.
 *
 * CRUD pattern mirrors the tables-page: list view, modal form, soft
 * delete via `is_active`. Save flow:
 *   1. Insert/update the source row.
 *   2. POST to knowledge_reindex Edge Function (fire-and-poll).
 *   3. UI shows the row's index_status badge live; polls every 2s
 *      until ready/error.
 *
 * The Q&A preview panel below the list calls knowledge_preview, which
 * runs the same retrieval path the voice agent does (same threshold
 * mechanics, same category-aware filtering) — useful for tuning copy.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { formatDateTime } from '../../lib/format';
import {
  KnowledgeSourceSchema,
  KNOWLEDGE_CATEGORIES,
  type KnowledgeSourceValues,
} from '../../lib/schemas';
import {
  KNOWLEDGE_THRESHOLD_CONFIGS,
  parseThresholdInput,
  thresholdInputValue,
  thresholdPlaceholder,
  type KnowledgeThresholdColumn,
} from '../../lib/knowledge-thresholds';
import { Button } from '../../components/ui/button';
import { FieldError, Input, Label, Textarea } from '../../components/ui/input';
import { Modal } from '../../components/ui/modal';
import { Spinner } from '../../components/ui/spinner';

type KnowledgeSource = Database['public']['Tables']['knowledge_sources']['Row'];
type Restaurant = Database['public']['Tables']['restaurants']['Row'];

/** Minimal menu-item shape for the menu_detail link selector (#294). */
interface MenuItemOption {
  id: string;
  name: string;
}
type KnowledgeIndexStatus = Database['public']['Enums']['knowledge_index_status'];

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

const STATUS_TONE: Record<KnowledgeIndexStatus, string> = {
  pending: 'bg-stone-500/20 text-stone-300',
  indexing: 'bg-sky-500/20 text-sky-300',
  ready: 'bg-emerald-500/20 text-emerald-300',
  error: 'bg-red-500/20 text-red-300',
};

const CATEGORY_LABEL: Record<(typeof KNOWLEDGE_CATEGORIES)[number], string> = {
  faq: 'FAQ',
  dietary: 'Dietary',
  catering: 'Catering',
  parking: 'Parking',
  location: 'Location',
  menu_detail: 'Menu detail',
  about: 'About',
  other: 'Other',
};

interface SourceWithCount extends KnowledgeSource {
  chunk_count: number;
}

export function KnowledgePage() {
  const { restaurant, refreshRestaurant } = useAuth();
  const [rows, setRows] = useState<SourceWithCount[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [editing, setEditing] = useState<KnowledgeSource | null>(null);
  const [creating, setCreating] = useState(false);
  const [menuItems, setMenuItems] = useState<MenuItemOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const pollTimers = useRef<Record<string, ReturnType<typeof setInterval>>>({});

  const fetchRows = useCallback(async () => {
    if (!restaurant) return;
    setLoading(true);
    const { data: sources } = await supabase
      .from('knowledge_sources')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .order('updated_at', { ascending: false });

    const ids = (sources ?? []).map((s) => s.id);
    let counts: Record<string, number> = {};
    if (ids.length > 0) {
      const { data: chunks } = await supabase
        .from('knowledge_chunks')
        .select('source_id')
        .in('source_id', ids);
      counts = (chunks ?? []).reduce<Record<string, number>>((acc, c) => {
        acc[c.source_id] = (acc[c.source_id] ?? 0) + 1;
        return acc;
      }, {});
    }

    setRows(
      (sources ?? []).map((s) => ({
        ...s,
        chunk_count: counts[s.id] ?? 0,
      })),
    );
    setLoading(false);
  }, [restaurant]);

  useEffect(() => { void fetchRows(); }, [fetchRows]);

  // Active menu items for the menu_detail link selector (#294).
  useEffect(() => {
    if (!restaurant) return;
    let cancelled = false;
    void (async () => {
      const { data } = await supabase
        .from('menu_items')
        .select('id, name')
        .eq('restaurant_id', restaurant.id)
        .eq('is_active', true)
        .order('name');
      if (!cancelled) setMenuItems((data ?? []) as MenuItemOption[]);
    })();
    return () => { cancelled = true; };
  }, [restaurant]);

  // Cleanup any in-flight pollers on unmount.
  useEffect(() => {
    const timers = pollTimers.current;
    return () => {
      for (const t of Object.values(timers)) clearInterval(t);
    };
  }, []);

  const visible = useMemo(
    () => (showInactive ? rows : rows.filter((s) => s.is_active)),
    [rows, showInactive],
  );

  const reindex = async (sourceId: string) => {
    setError(null);
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (!token) {
      setError('Not signed in.');
      return;
    }
    // Optimistically flip to indexing locally.
    setRows((prev) =>
      prev.map((s) => (s.id === sourceId ? { ...s, index_status: 'indexing', index_error: null } : s)),
    );

    try {
      const res = await fetch(`${FUNCTIONS_URL}/knowledge_reindex`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ source_id: sourceId }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { message?: string };
        setError(payload.message ?? `Reindex failed (${res.status})`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }

    // Poll until status leaves 'indexing'. Cap at 60s.
    if (pollTimers.current[sourceId]) clearInterval(pollTimers.current[sourceId]);
    let elapsed = 0;
    pollTimers.current[sourceId] = setInterval(() => {
      elapsed += 2;
      void (async () => {
        const { data } = await supabase
          .from('knowledge_sources')
          .select('id, index_status, index_error, indexed_at')
          .eq('id', sourceId)
          .maybeSingle();
        if (!data) return;
        if (data.index_status !== 'indexing' || elapsed >= 60) {
          clearInterval(pollTimers.current[sourceId]);
          delete pollTimers.current[sourceId];
          await fetchRows();
        }
      })();
    }, 2000);
  };

  const toggleActive = async (s: KnowledgeSource) => {
    await supabase
      .from('knowledge_sources')
      .update({ is_active: !s.is_active })
      .eq('id', s.id);
    await fetchRows();
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Knowledge base</h1>
          <p className="text-sm text-stone-600 dark:text-stone-400">
            Owner-curated content the voice agent retrieves when callers ask general questions
            (dietary, parking, catering, FAQ, etc).
          </p>
        </div>
        <Button onClick={() => setCreating(true)}>+ New source</Button>
      </header>

      <label className="flex items-center gap-2 text-xs text-stone-600 dark:text-stone-400">
        <input
          type="checkbox"
          checked={showInactive}
          onChange={(e) => setShowInactive(e.target.checked)}
          className="accent-[var(--brand-primary)]"
        />
        Show inactive
      </label>

      {error && (
        <div className="rounded-lg border border-red-200 dark:border-red-500/30 bg-red-50 dark:bg-red-500/10 px-4 py-2 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {visible.length === 0 ? (
        <div className="rounded-xl border border-dashed border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 px-6 py-12 text-center text-sm text-stone-600 dark:text-stone-400">
          No knowledge sources yet. Add a dietary policy, parking notes, or FAQ entry to enable the
          voice agent's knowledge lookup tool.
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
            <thead className="bg-stone-50 dark:bg-stone-950/60 text-left text-xs uppercase tracking-wide text-stone-500">
              <tr>
                <th className="px-5 py-3">Title</th>
                <th className="px-5 py-3">Category</th>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3">Chunks</th>
                <th className="px-5 py-3">Indexed</th>
                <th className="px-5 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-200 dark:divide-white/5">
              {visible.map((s) => (
                <tr key={s.id} className={s.is_active ? '' : 'opacity-50'}>
                  <td className="px-5 py-3 font-medium text-stone-900 dark:text-stone-100">{s.title}</td>
                  <td className="px-5 py-3 text-stone-700 dark:text-stone-300">
                    {CATEGORY_LABEL[s.category as keyof typeof CATEGORY_LABEL]}
                  </td>
                  <td className="px-5 py-3">
                    <span className={`rounded-full px-2 py-0.5 text-xs ${STATUS_TONE[s.index_status]}`}>
                      {s.index_status}
                    </span>
                    {s.index_status === 'error' && s.index_error && (
                      <span className="ml-2 text-xs text-red-700 dark:text-red-300">{s.index_error}</span>
                    )}
                  </td>
                  <td className="px-5 py-3 text-stone-700 dark:text-stone-300">{s.chunk_count}</td>
                  <td className="px-5 py-3 text-xs text-stone-500">
                    {s.indexed_at ? formatDateTime(s.indexed_at) : '—'}
                  </td>
                  <td className="px-5 py-3 text-right">
                    <div className="flex justify-end gap-1.5">
                      <Button size="sm" variant="ghost" onClick={() => setEditing(s)}>Edit</Button>
                      <Button size="sm" variant="ghost" onClick={() => void reindex(s.id)}>
                        Reindex
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void toggleActive(s)}>
                        {s.is_active ? 'Deactivate' : 'Restore'}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
            </table>
          </div>
        </div>
      )}

      {restaurant && (
        <ThresholdSettingsPanel
          restaurant={restaurant}
          onSaved={refreshRestaurant}
        />
      )}

      <PreviewPanel restaurantId={restaurant?.id ?? ''} menuItems={menuItems} />

      {(creating || editing) && restaurant && (
        <SourceModal
          restaurantId={restaurant.id}
          editing={editing}
          menuItems={menuItems}
          onClose={() => { setCreating(false); setEditing(null); }}
          onSaved={async (id) => {
            await fetchRows();
            // Auto-reindex after save so chunks reflect the new body.
            await reindex(id);
          }}
        />
      )}
    </div>
  );
}

function ThresholdSettingsPanel({
  restaurant,
  onSaved,
}: {
  restaurant: Restaurant;
  onSaved: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<KnowledgeThresholdColumn, string>>(() =>
    initialThresholdValues(restaurant),
  );
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setValues(initialThresholdValues(restaurant));
  }, [restaurant]);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    setError(null);

    const payload: Partial<Record<KnowledgeThresholdColumn, number | null>> = {};
    for (const config of KNOWLEDGE_THRESHOLD_CONFIGS) {
      const parsed = parseThresholdInput(values[config.column] ?? '', config);
      if (parsed.error) {
        setError(parsed.error);
        setSaving(false);
        return;
      }
      payload[config.column] = parsed.value;
    }

    const { error: saveErr } = await supabase
      .from('restaurants')
      .update(payload)
      .eq('id', restaurant.id);
    if (saveErr) {
      setError(saveErr.message);
      setSaving(false);
      return;
    }

    await onSaved();
    setMessage('Retrieval thresholds saved.');
    setSaving(false);
  };

  return (
    <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left"
      >
        <span>
          <span className="block text-sm font-semibold text-stone-800 dark:text-stone-200">
            Retrieval thresholds
          </span>
          <span className="block text-xs text-stone-600 dark:text-stone-400">
            Advanced controls for how strict knowledge lookup should be by category
          </span>
        </span>
        <span className="text-xs font-medium text-stone-500">{open ? 'Hide' : 'Show'}</span>
      </button>

      {open && (
        <div className="space-y-4 border-t border-stone-200 dark:border-white/10 px-5 py-4">
          <p className="text-xs text-stone-600 dark:text-stone-400">
            Higher values return fewer, more exact matches. Lower values increase recall but can
            surface weaker matches. Keep dietary strict; allergen answers should only pass when
            the retrieved content is closely aligned.
          </p>

          <div className="grid gap-3 md:grid-cols-2">
            {KNOWLEDGE_THRESHOLD_CONFIGS.map((config) => (
              <div
                key={config.category}
                className="rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950/60 p-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <Label htmlFor={`threshold-${config.category}`}>{config.label}</Label>
                    <p className="text-xs text-stone-500">
                      Default {thresholdPlaceholder(config)}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    onClick={() =>
                      setValues((prev) => ({ ...prev, [config.column]: '' }))
                    }
                  >
                    Reset
                  </Button>
                </div>
                <Input
                  id={`threshold-${config.category}`}
                  type="number"
                  min={config.min}
                  max={config.max}
                  step="0.05"
                  value={values[config.column] ?? ''}
                  placeholder={thresholdPlaceholder(config)}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, [config.column]: e.target.value }))
                  }
                  className="mt-2"
                />
              </div>
            ))}
          </div>

          {error && <FieldError message={error} />}
          {message && <p className="text-xs text-emerald-700 dark:text-emerald-300">{message}</p>}
          <div className="flex justify-end">
            <Button onClick={() => void save()} loading={saving}>Save thresholds</Button>
          </div>
        </div>
      )}
    </section>
  );
}

function initialThresholdValues(restaurant: Restaurant): Record<KnowledgeThresholdColumn, string> {
  return KNOWLEDGE_THRESHOLD_CONFIGS.reduce<Record<KnowledgeThresholdColumn, string>>(
    (acc, config) => {
      acc[config.column] = thresholdInputValue(restaurant[config.column]);
      return acc;
    },
    {} as Record<KnowledgeThresholdColumn, string>,
  );
}

interface SourceModalProps {
  restaurantId: string;
  editing: KnowledgeSource | null;
  menuItems: MenuItemOption[];
  onClose: () => void;
  onSaved: (sourceId: string) => Promise<void>;
}

function SourceModal({ restaurantId, editing, menuItems, onClose, onSaved }: SourceModalProps) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<KnowledgeSourceValues>({
    resolver: zodResolver(KnowledgeSourceSchema),
    defaultValues: editing
      ? {
          title: editing.title,
          category: editing.category as KnowledgeSourceValues['category'],
          body: editing.body,
          is_active: editing.is_active,
          menu_item_id: editing.menu_item_id,
        }
      : { title: '', category: 'faq', body: '', is_active: true, menu_item_id: null },
  });

  // The menu-item link only applies to menu_detail sources.
  const category = watch('category');
  const isMenuDetail = category === 'menu_detail';

  const onSubmit = async (values: KnowledgeSourceValues) => {
    setSubmitError(null);
    // Clear the item link for any non-menu_detail category so a category
    // change doesn't leave a stale link behind.
    const linked = values.category === 'menu_detail' ? values.menu_item_id : null;
    const payload = {
      ...values,
      menu_item_id: linked ? linked : null, // '' / undefined / null -> null
    };
    if (editing) {
      const { error } = await supabase
        .from('knowledge_sources')
        .update(payload)
        .eq('id', editing.id);
      if (error) { setSubmitError(error.message); return; }
      await onSaved(editing.id);
    } else {
      const { data, error } = await supabase
        .from('knowledge_sources')
        .insert({ ...payload, restaurant_id: restaurantId })
        .select('id')
        .single();
      if (error || !data) { setSubmitError(error?.message ?? 'Insert failed'); return; }
      await onSaved(data.id);
    }
    onClose();
  };

  return (
    <Modal
      open
      title={editing ? 'Edit source' : 'New knowledge source'}
      onClose={onClose}
      maxWidth="max-w-2xl"
    >
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="kb-title">Title</Label>
          <Input id="kb-title" {...register('title')} placeholder='e.g. "Allergens & dietary"' />
          <FieldError message={errors.title?.message} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="kb-cat">Category</Label>
          <select
            id="kb-cat"
            {...register('category')}
            className="w-full rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950 px-3 py-2 text-sm text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
          >
            {KNOWLEDGE_CATEGORIES.map((c) => (
              <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>
            ))}
          </select>
          <FieldError message={errors.category?.message} />
        </div>
        {isMenuDetail && (
          <div className="space-y-1.5">
            <Label htmlFor="kb-item">Linked menu item (optional)</Label>
            <select
              id="kb-item"
              {...register('menu_item_id')}
              className="w-full rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950 px-3 py-2 text-sm text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
            >
              <option value="">— No specific item (general menu detail) —</option>
              {menuItems.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
            <p className="text-xs text-stone-500">
              Link this source to a specific item so item-questions (allergens, prep,
              substitutions) retrieve it ahead of general content.
            </p>
            <FieldError message={errors.menu_item_id?.message} />
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="kb-body">Body</Label>
          <Textarea
            id="kb-body"
            rows={10}
            {...register('body')}
            placeholder="Write a focused answer the voice agent can read out. One topic per source works best — long, multi-topic blobs score lower in retrieval."
          />
          <FieldError message={errors.body?.message} />
        </div>
        <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
          <input type="checkbox" {...register('is_active')} className="accent-[var(--brand-primary)]" />
          Active
        </label>
        {submitError && <FieldError message={submitError} />}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={isSubmitting}>Save & reindex</Button>
        </div>
      </form>
    </Modal>
  );
}

interface PreviewResult {
  status: string;
  results: { source_title: string; source_category: string; content: string; similarity: number }[];
  top_similarity: number;
  debug: { threshold: number; category_used: string; embedding_mode: string };
}

function PreviewPanel({
  restaurantId,
  menuItems,
}: {
  restaurantId: string;
  menuItems: MenuItemOption[];
}) {
  const [question, setQuestion] = useState('');
  const [categoryHint, setCategoryHint] = useState<string>('');
  const [itemId, setItemId] = useState<string>('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (!restaurantId || !question.trim()) return;
    setRunning(true);
    setError(null);
    setResult(null);
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (!token) { setError('Not signed in.'); setRunning(false); return; }
    try {
      const res = await fetch(`${FUNCTIONS_URL}/knowledge_preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({
          restaurant_id: restaurantId,
          question,
          category_hint: categoryHint || undefined,
          menu_item_id: itemId || undefined,
        }),
      });
      if (!res.ok) {
        setError(`Preview failed (${res.status})`);
      } else {
        setResult(await res.json() as PreviewResult);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setRunning(false);
  };

  return (
    <section className="space-y-3 rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-5">
      <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Test a question</h2>
      <p className="text-xs text-stone-600 dark:text-stone-400">
        Runs the same retrieval the voice agent uses. Type how a caller might phrase it.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex-1 min-w-[220px] space-y-1.5">
          <Label htmlFor="kb-q">Question</Label>
          <Input
            id="kb-q"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder='e.g. "is the salmon gluten free"'
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="kb-hint">Category hint (optional)</Label>
          <select
            id="kb-hint"
            value={categoryHint}
            onChange={(e) => setCategoryHint(e.target.value)}
            className="rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950 px-3 py-2 text-sm text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
          >
            <option value="">— Any —</option>
            {KNOWLEDGE_CATEGORIES.map((c) => (
              <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="kb-item-scope">Item scope (optional)</Label>
          <select
            id="kb-item-scope"
            value={itemId}
            onChange={(e) => setItemId(e.target.value)}
            className="rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950 px-3 py-2 text-sm text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
          >
            <option value="">— No item —</option>
            {menuItems.map((m) => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
        </div>
        <Button onClick={() => void run()} loading={running} disabled={!question.trim()}>
          Run lookup
        </Button>
      </div>

      {error && (
        <div className="rounded-md bg-red-50 dark:bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300">{error}</div>
      )}
      {result && (
        <div className="space-y-2">
          <div className="text-xs text-stone-500">
            top_similarity={result.top_similarity.toFixed(3)} · threshold={result.debug.threshold.toFixed(2)} ·
            category={result.debug.category_used} · mode={result.debug.embedding_mode}
          </div>
          {result.results.length === 0 ? (
            <div className="rounded-md bg-stone-200 dark:bg-stone-500/10 px-3 py-2 text-xs text-stone-700 dark:text-stone-300">
              No chunks cleared the threshold — the agent will say it doesn't have that information.
            </div>
          ) : (
            <ul className="space-y-2">
              {result.results.map((r, i) => (
                <li key={i} className="rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950/60 p-3 text-sm">
                  <div className="flex items-center justify-between gap-2 text-xs text-stone-600 dark:text-stone-400">
                    <span className="font-medium text-stone-800 dark:text-stone-200">{r.source_title}</span>
                    <span>{r.source_category} · {r.similarity.toFixed(3)}</span>
                  </div>
                  <p className="mt-1 text-stone-700 dark:text-stone-300">{r.content}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
