-- 004: a basket hold remembers which shop and service it's for, so checkout
-- knows what to book. Plain columns (checked in code at checkout); holds are
-- short-lived and empty before this step.
ALTER TABLE holds ADD COLUMN IF NOT EXISTS shop_id INT;
ALTER TABLE holds ADD COLUMN IF NOT EXISTS service_id INT;
