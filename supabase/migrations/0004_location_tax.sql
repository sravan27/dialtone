-- Add per-location sales tax rate in basis points (1 bp = 0.01%).
-- Sales tax applies at the pickup/delivery origin, so the rate lives on
-- `locations` rather than at the restaurant or order level. Integer bps
-- keeps tax arithmetic compatible with the "no floats for money" rule:
-- tax_cents = round(subtotal_cents * tax_rate_bps / 10000).

alter table locations
  add column tax_rate_bps integer not null default 0
    check (tax_rate_bps >= 0 and tax_rate_bps <= 10000);

comment on column locations.tax_rate_bps is
  'Sales tax rate in basis points (875 = 8.75%). Editable via admin UI (planned M11).';
