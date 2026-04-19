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

  it('rejects when the required group is missing', () => {
    const r = validateModifierSelection(buildItem(), []);
    expect(r).toMatchObject({
      status: 'validation_error',
      error: 'missing_required_modifier_group',
      group_name: 'Rice preference',
    });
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
