-- 003: time off is cancelled, not deleted, so the record of it stays.
ALTER TABLE time_off ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
