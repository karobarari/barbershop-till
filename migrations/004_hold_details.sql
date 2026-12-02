-- 004: a basket hold remembers which shop and service it's for, so checkout
-- knows what to book, and which address made it, so one address can't hold
-- the whole diary. Plain columns (checked in code); holds are short-lived and
-- empty before this step.
ALTER TABLE holds ADD COLUMN IF NOT EXISTS shop_id INT;
ALTER TABLE holds ADD COLUMN IF NOT EXISTS service_id INT;
ALTER TABLE holds ADD COLUMN IF NOT EXISTS client_key TEXT;
