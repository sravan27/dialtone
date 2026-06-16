export type KnowledgeThresholdCategory =
  | 'faq'
  | 'dietary'
  | 'catering'
  | 'parking'
  | 'location'
  | 'menu_detail'
  | 'about'
  | 'other';

export type KnowledgeThresholdColumn =
  `knowledge_threshold_${KnowledgeThresholdCategory}`;

export interface KnowledgeThresholdConfig {
  category: KnowledgeThresholdCategory;
  column: KnowledgeThresholdColumn;
  label: string;
  defaultValue: number;
  min: number;
  max: number;
}

export const KNOWLEDGE_THRESHOLD_CONFIGS: KnowledgeThresholdConfig[] = [
  { category: 'dietary', column: 'knowledge_threshold_dietary', label: 'Dietary', defaultValue: 0.55, min: 0.55, max: 1 },
  { category: 'parking', column: 'knowledge_threshold_parking', label: 'Parking', defaultValue: 0.45, min: 0, max: 1 },
  { category: 'location', column: 'knowledge_threshold_location', label: 'Location', defaultValue: 0.45, min: 0, max: 1 },
  { category: 'catering', column: 'knowledge_threshold_catering', label: 'Catering', defaultValue: 0.45, min: 0, max: 1 },
  { category: 'faq', column: 'knowledge_threshold_faq', label: 'FAQ', defaultValue: 0.40, min: 0, max: 1 },
  { category: 'menu_detail', column: 'knowledge_threshold_menu_detail', label: 'Menu detail', defaultValue: 0.40, min: 0, max: 1 },
  { category: 'about', column: 'knowledge_threshold_about', label: 'About', defaultValue: 0.40, min: 0, max: 1 },
  { category: 'other', column: 'knowledge_threshold_other', label: 'Other', defaultValue: 0.40, min: 0, max: 1 },
];

export function thresholdPlaceholder(config: KnowledgeThresholdConfig): string {
  return config.defaultValue.toFixed(2);
}

export function thresholdInputValue(value: number | null | undefined): string {
  return typeof value === 'number' ? value.toFixed(2) : '';
}

export function parseThresholdInput(
  raw: string,
  config: KnowledgeThresholdConfig,
): { value: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: null };

  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    return { value: null, error: `${config.label} must be a number.` };
  }
  if (value < config.min || value > config.max) {
    return {
      value: null,
      error: `${config.label} must be between ${config.min.toFixed(2)} and ${config.max.toFixed(2)}.`,
    };
  }

  return { value: Math.round(value * 100) / 100, error: null };
}
