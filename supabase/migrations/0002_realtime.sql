-- =====================================================================
-- DialTone — Realtime publications
-- =====================================================================
-- Enable realtime for the kitchen display (orders) and reservations
-- host view. These tables emit Postgres change events so the kitchen
-- tablet and the host stand receive sub-second updates without polling.
-- =====================================================================

alter publication supabase_realtime add table orders;
alter publication supabase_realtime add table order_items;
alter publication supabase_realtime add table order_item_modifiers;
alter publication supabase_realtime add table reservations;
