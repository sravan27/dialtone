# Knowledge Tuning

DialTone's Knowledge Base retrieval path uses category-specific cosine similarity thresholds. A chunk is only returned to the voice agent or admin preview when its own category clears its configured threshold.

## Defaults

Live OpenAI embeddings default to:

| Category | Threshold |
|---|---:|
| Dietary | 0.55 |
| Parking | 0.45 |
| Location | 0.45 |
| Catering | 0.45 |
| FAQ | 0.40 |
| Menu detail | 0.40 |
| About | 0.40 |
| Other | 0.40 |

Local mock embeddings use lower defaults because the deterministic mock vectorizer has lower absolute cosine values. The ordering stays the same: dietary is strictest, parking/location/catering are middle, FAQ-style categories are broadest.

## Per-Restaurant Overrides

Migration `0059_knowledge_threshold_overrides.sql` adds nullable override columns to `restaurants`:

- `knowledge_threshold_faq`
- `knowledge_threshold_dietary`
- `knowledge_threshold_catering`
- `knowledge_threshold_parking`
- `knowledge_threshold_location`
- `knowledge_threshold_menu_detail`
- `knowledge_threshold_about`
- `knowledge_threshold_other`

`NULL` means "use the platform default." Set a value only when the admin Q&A preview or production query evidence shows a specific restaurant needs tuning.

The admin UI exposes these in Settings -> Knowledge Base -> Retrieval thresholds. Each category accepts a value from `0.00` to `1.00` in `0.05` increments, except dietary, whose minimum is the platform default `0.55` — a dietary override can only make retrieval stricter, never looser than the safety baseline. Reset to default writes `NULL`.

## Safety Guidance

Lower thresholds increase recall but also make unrelated chunks more likely to be spoken with confidence. Raising thresholds increases precision but can make the agent say it does not have an answer when the KB actually contains one.

Dietary answers carry a higher safety risk than ordinary FAQ answers. Dietary cannot be set below `0.55` (the platform default); the database constraint enforces that floor, so overrides can only tighten dietary, never weaken it. When a dietary question is missing, prefer adding clearer source text and testing in preview over loosening other categories.

## Retrieval Path

Both voice calls and admin preview share the same threshold logic:

- `vapi_lookup_knowledge` loads the restaurant override columns from `restaurants`, then passes them to `applyThresholds()`.
- `knowledge_preview` does the same after staff authorization.
- `packages/shared/src/voice/knowledge.ts` owns defaults, override merging, and per-candidate filtering.

Use the admin preview first when tuning. A good adjustment should make intended questions clear the threshold while keeping unrelated or safety-sensitive questions empty.
