-- 002: tables for online and front-desk bookings.
-- Only adds to the database: the till keeps working whether the booking code is
-- deployed or not. The two UPDATEs below are the only changes to existing rows.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Shops: give the two default shops their real names. Shops the owners have
-- already renamed are left alone.
UPDATE shops SET name = 'Bramhall' WHERE id = 1 AND name = 'Shop 1'; -- allowed: rename default shop names
UPDATE shops SET name = 'Hale' WHERE id = 2 AND name = 'Shop 2'; -- allowed: rename default shop names

-- Services: how long each takes, the clean-up gap after it, and whether clients
-- can book it online.
ALTER TABLE services ADD COLUMN IF NOT EXISTS duration_mins INT NOT NULL DEFAULT 30 CHECK (duration_mins > 0 AND duration_mins <= 480); -- allowed: check on the new column only; the default 30 satisfies it for every till row
ALTER TABLE services ADD COLUMN IF NOT EXISTS buffer_mins INT NOT NULL DEFAULT 0 CHECK (buffer_mins >= 0 AND buffer_mins <= 120); -- allowed: check on the new column only; the default 0 satisfies it for every till row
ALTER TABLE services ADD COLUMN IF NOT EXISTS bookable_online BOOLEAN NOT NULL DEFAULT TRUE;
UPDATE services SET bookable_online = FALSE WHERE lower(name) = 'hair wax'; -- allowed: Hair Wax is not bookable

-- Which shops each barber works at (a barber can work at either).
CREATE TABLE barber_shops (
  barber_id INT NOT NULL REFERENCES barbers(id),
  shop_id INT NOT NULL REFERENCES shops(id),
  PRIMARY KEY (barber_id, shop_id)
);
INSERT INTO barber_shops (barber_id, shop_id) SELECT id, shop_id FROM barbers ON CONFLICT DO NOTHING;

-- Weekly hours per barber per shop. weekday: 0 = Sunday ... 6 = Saturday (as in
-- JavaScript getDay and Postgres EXTRACT(DOW)). Minutes from midnight, UK time.
-- valid_from / valid_to (inclusive, both optional) let a rota change on a date.
CREATE TABLE working_hours (
  id SERIAL PRIMARY KEY,
  barber_id INT NOT NULL REFERENCES barbers(id),
  shop_id INT NOT NULL REFERENCES shops(id),
  weekday INT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_min INT NOT NULL CHECK (start_min >= 0 AND start_min < 1440),
  end_min INT NOT NULL CHECK (end_min > 0 AND end_min <= 1440),
  valid_from DATE,
  valid_to DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_min > start_min),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
CREATE INDEX working_hours_barber_idx ON working_hours (barber_id, shop_id, weekday);

-- Holidays and blocks.
CREATE TABLE time_off (
  id SERIAL PRIMARY KEY,
  barber_id INT NOT NULL REFERENCES barbers(id),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX time_off_barber_idx ON time_off (barber_id, starts_at);

-- Clients. Mobiles are stored as +44 followed by the number without its leading 0.
CREATE TABLE clients (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  mobile TEXT UNIQUE CHECK (mobile ~ '^\+44[0-9]{9,10}$'),
  email TEXT,
  notes TEXT,
  marketing_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  source TEXT NOT NULL DEFAULT 'online',
  no_show_count INT NOT NULL DEFAULT 0 CHECK (no_show_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX clients_name_idx ON clients (lower(name));

-- Bookings. ends_at is start + service duration (the buffer is handled when
-- working out free times). manage_token is the secret in each booking's link;
-- checkout_id groups the bookings made together so one link can show them all.
CREATE TABLE bookings (
  id SERIAL PRIMARY KEY,
  shop_id INT NOT NULL REFERENCES shops(id),
  barber_id INT NOT NULL REFERENCES barbers(id),
  client_id INT REFERENCES clients(id),
  service_id INT NOT NULL REFERENCES services(id),
  for_name TEXT,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  price_pence INT NOT NULL CHECK (price_pence >= 0),
  status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'arrived', 'completed', 'cancelled', 'noshow')),
  channel TEXT NOT NULL CHECK (channel IN ('online', 'phone', 'walkin')),
  notes TEXT,
  manage_token TEXT NOT NULL UNIQUE,
  checkout_id TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  -- The same barber can't have two bookings that overlap, unless one is
  -- cancelled or a no-show. '[)' means a booking ending at 10:30 doesn't clash
  -- with one starting at 10:30.
  CONSTRAINT bookings_no_overlap EXCLUDE USING gist (
    barber_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&
  ) WHERE (status NOT IN ('cancelled', 'noshow'))
);
CREATE INDEX bookings_shop_day_idx ON bookings (shop_id, starts_at);
CREATE INDEX bookings_client_idx ON bookings (client_id);
CREATE INDEX bookings_checkout_idx ON bookings (checkout_id);

-- Basket items held for 10 minutes while a client finishes booking. The overlap
-- rule against bookings and other holds is checked in code (lib/bookings.js),
-- under the same per-barber lock as bookings.
CREATE TABLE holds (
  id SERIAL PRIMARY KEY,
  barber_id INT NOT NULL REFERENCES barbers(id),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  basket_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX holds_barber_idx ON holds (barber_id, starts_at);
CREATE INDEX holds_basket_idx ON holds (basket_id);
CREATE INDEX holds_expires_idx ON holds (expires_at);

-- Every change to a booking: who (actor: online, desk, admin, system...), what and when.
CREATE TABLE booking_events (
  id SERIAL PRIMARY KEY,
  booking_id INT NOT NULL REFERENCES bookings(id),
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX booking_events_booking_idx ON booking_events (booking_id, at);

-- Texts and emails to send (filled by Step 7).
CREATE TABLE notifications (
  id SERIAL PRIMARY KEY,
  booking_id INT REFERENCES bookings(id),
  kind TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('sms', 'email')),
  send_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notifications_due_idx ON notifications (send_at) WHERE status = 'pending';

-- Till entries can point at the booking they came from (Step 9). Empty for walk-ins.
ALTER TABLE till_entries ADD COLUMN IF NOT EXISTS booking_id INT REFERENCES bookings(id); -- allowed: empty for every till entry until Step 9 links one
CREATE INDEX till_entries_booking_idx ON till_entries (booking_id) WHERE booking_id IS NOT NULL;
