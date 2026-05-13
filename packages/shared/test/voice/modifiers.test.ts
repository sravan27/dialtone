import { describe, expect, it } from 'vitest';

import { validateModifierSelection } from '../../src/voice/modifiers';
import type { MenuItem } from '../../src/voice/types';

function buildItem(): MenuItem {
  return {
    id: 'roll',
    name: 'California Roll',
    description: null,
    base_price_cents: 999,
    sort_order: 0,
    is_available: true,
    is_alcohol: false,
    modifier_groups: [
      {
        id: 'rice',
        name: 'Rice preference',
        description: null,
        is_required: true,
        min_selections: 1,
        max_selections: 1,
        sort_order: 0,
        options: [
          {
            id: 'white',
            name: 'White rice',
            price_delta_cents: 0,
            is_default: true,
            is_available: true,
            sort_order: 0,
          },
          {
            id: 'brown',
            name: 'Brown rice',
            price_delta_cents: 50,
            is_default: false,
            is_available: true,
            sort_order: 1,
          },
        ],
      },
      {
        id: 'sauce',
        name: 'Sauce drizzle',
        description: null,
        is_required: false,
        min_selections: 0,
        max_selections: 1,
        sort_order: 1,
        options: [
          {
            id: 'none',
            name: 'None',
            price_delta_cents: 0,
            is_default: true,
            is_available: true,
            sort_order: 0,
          },
          {
            id: 'eel',
            name: 'Eel sauce',
            price_delta_cents: 0,
            is_default: false,
            is_available: true,
            sort_order: 1,
          },
        ],
      },
    ],
  };
}

describe('validateModifierSelection', () => {
  it('accepts a valid single selection satisfying the required group', () => {
    const r = validateModifierSelection(buildItem(), ['white']);
    expect(r.status).toBe('ok');
    if (r.status === 'ok') {
      expect(r.selections.map((s) => s.option_name)).toEqual(['White rice']);
    }
  });

  it('rejects when a required group has no selection', () => {
    // Same scenario the old `missing_required_modifier_group` covered —
    // collapsed into `too_few_selections_in_group` with selected=0.
    const r = validateModifierSelection(buildItem(), []);
    expect(r).toMatchObject({
      status: 'validation_error',
      error: 'too_few_selections_in_group',
      group_name: 'Rice preference',
      min_selections: 1,
      selected: 0,
    });
    if (r.status === 'validation_error' && r.error === 'too_few_selections_in_group') {
      // Spoken copy still reads naturally for the min=1 case.
      expect(r.message).toBe('You need to pick a rice preference for this item.');
    }
  });

  it('rejects a min_selections>=1 group even when is_required=false (divergent case)', () => {
    // Closes the silent gap: the DB schema allows
    // `is_required=false, min_selections>=1`; the old validator only
    // gated empty groups on `is_required`, so this combo would finalize
    // an order with no selection. The collapsed condition catches it.
    const item = buildItem();
    const sauce = item.modifier_groups[1]!;
    sauce.is_required = false;
    sauce.min_selections = 2;
    sauce.max_selections = 2;
    const r = validateModifierSelection(item, ['white']);
    expect(r).toMatchObject({
      status: 'validation_error',
      error: 'too_few_selections_in_group',
      group_name: 'Sauce drizzle',
      min_selections: 2,
      selected: 0,
    });
    if (r.status === 'validation_error' && r.error === 'too_few_selections_in_group') {
      expect(r.message).toBe('You need at least 2 sauce drizzle selections.');
    }
  });

  it('rejects unknown modifier_option_ids', () => {
    const r = validateModifierSelection(buildItem(), ['white', 'not-a-real-id']);
    expect(r).toMatchObject({
      status: 'validation_error',
      error: 'unknown_modifier_option',
      option_id: 'not-a-real-id',
    });
  });

  it('rejects too many selections in a max=1 group', () => {
    const r = validateModifierSelection(buildItem(), ['white', 'brown']);
    expect(r).toMatchObject({
      status: 'validation_error',
      error: 'too_many_selections_in_group',
      group_name: 'Rice preference',
    });
  });

  it('accepts a valid required + optional combo', () => {
    const r = validateModifierSelection(buildItem(), ['brown', 'eel']);
    expect(r.status).toBe('ok');
    if (r.status === 'ok') {
      expect(r.selections).toHaveLength(2);
      expect(r.selections[1]?.option_name).toBe('Eel sauce');
    }
  });
});
