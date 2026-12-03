-- 005: what the sender needs. attempts counts tries (failed after 3);
-- claimed_at marks a message being sent so two senders never send it twice;
-- checkout_id lets one confirmation list every booking made together;
-- recipient and message record exactly what was sent, and to whom.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS checkout_id TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS message TEXT;
CREATE INDEX IF NOT EXISTS notifications_booking_idx ON notifications (booking_id);
