-- =====================================================================
-- 0031 — menu_items.special_price_cents
-- =====================================================================
-- Per-item pricing override for daily specials (#245). Replaces the
-- duplicate-row pattern (item in 'Today's Specials' at $X, same item
-- in original category at $Y) that's fragile under inventory toggles
-- and forces the voice agent to disambiguate same-name items.
--
-- When `special_price_cents` is set, that's the effective price the
-- agent sees and the cart records. When null, regular base pricing.
-- The check constraint enforces strict-cheaper-than-base — promotional
-- bundles where marketing price exceeds real cost are handled by
-- raising BOTH base_price_cents and special_price_cents together
-- ("regularly $X, on sale for $Y", same pattern supermarkets use).
--
-- The "Today's Specials" CATEGORY convention from #184 stops driving
-- the specials announcement after this lands; formatSpecialsSummary
-- now scans menu_items for rows with special_price_cents set. The
-- category itself can stay in operator menus as a no-op until they
-- migrate manually.

alter table menu_items
  add column special_price_cents integer
    check (
      special_price_cents is null
      or (special_price_cents > 0 and special_price_cents < base_price_cents)
    );

comment on column menu_items.special_price_cents is
  'Optional discounted price override for daily specials. When set, must be > 0 and strictly less than base_price_cents (enforced by check constraint). When null, the item uses base_price_cents.';
