/**
 * Modifier-selection validation for `add_item_to_order`.
 *
 * The Vapi agent passes a list of chosen modifier_option_ids for an item.
 * The Edge Function must reject selections that violate the item's
 * modifier_group rules (required groups missing, min/max bounds, options
 * that don't belong to the item) so the agent can recover with a
 * clarification question. The LLM never gets to "guess" valid modifiers —
 * this is the server-side guardrail referenced in core rule #1 of the
 * prompt.
 */

import type { MenuItem, MenuModifierOption } from './types.ts';

export interface ValidatedSelection {
  modifier_group_id: string;
  modifier_option_id: string;
  group_name: string;
  option_name: string;
  price_delta_cents: number;
}

export type ValidationError =
  | {
      // Subsumes the previous `missing_required_modifier_group` variant —
      // a missing required group is just `selected: 0, min_selections: 1`,
      // so one error code now covers both "you didn't pick one" and "you
      // picked too few." Closes the divergence between `is_required` and
      // `min_selections` that left `is_required=false, min_selections>=1`
      // groups silently un-validated.
      status: 'validation_error';
      error: 'too_few_selections_in_group';
      group_id: string;
      group_name: string;
      min_selections: number;
      selected: number;
      message: string;
    }
  | {
      status: 'validation_error';
      error: 'too_many_selections_in_group';
      group_id: string;
      group_name: string;
      max_selections: number;
      selected: number;
      message: string;
    }
  | {
      status: 'validation_error';
      error: 'unknown_modifier_option';
      option_id: string;
      message: string;
    };

export type ValidationResult =
  | { status: 'ok'; selections: ValidatedSelection[] }
  | ValidationError;

export function validateModifierSelection(
  item: MenuItem,
  selectedOptionIds: readonly string[],
): ValidationResult {
  const optionIndex = new Map<string, { group: typeof item.modifier_groups[number]; option: MenuModifierOption }>();
  for (const group of item.modifier_groups) {
    for (const option of group.options) {
      optionIndex.set(option.id, { group, option });
    }
  }

  const selectedByGroup = new Map<string, MenuModifierOption[]>();
  const selections: ValidatedSelection[] = [];

  for (const id of selectedOptionIds) {
    const hit = optionIndex.get(id);
    if (!hit) {
      return {
        status: 'validation_error',
        error: 'unknown_modifier_option',
        option_id: id,
        message: "One of the options you picked isn't on this item — let's try again.",
      };
    }
    const list = selectedByGroup.get(hit.group.id) ?? [];
    list.push(hit.option);
    selectedByGroup.set(hit.group.id, list);
    selections.push({
      modifier_group_id: hit.group.id,
      modifier_option_id: hit.option.id,
      group_name: hit.group.name,
      option_name: hit.option.name,
      price_delta_cents: hit.option.price_delta_cents,
    });
  }

  for (const group of item.modifier_groups) {
    const picked = selectedByGroup.get(group.id) ?? [];
    const count = picked.length;

    if (count < group.min_selections) {
      return {
        status: 'validation_error',
        error: 'too_few_selections_in_group',
        group_id: group.id,
        group_name: group.name,
        min_selections: group.min_selections,
        selected: count,
        message:
          group.min_selections === 1
            ? `You need to pick a ${group.name.toLowerCase()} for this item.`
            : `You need at least ${group.min_selections} ${group.name.toLowerCase()} selections.`,
      };
    }
    if (count > group.max_selections) {
      return {
        status: 'validation_error',
        error: 'too_many_selections_in_group',
        group_id: group.id,
        group_name: group.name,
        max_selections: group.max_selections,
        selected: count,
        message: `You can pick at most ${group.max_selections} ${group.name.toLowerCase()} selections.`,
      };
    }
  }

  return { status: 'ok', selections };
}
