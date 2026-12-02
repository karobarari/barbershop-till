-- 001: the till schema as it was before migrations (moved from db.js unchanged).
-- The live database already has these tables, so everything is IF NOT EXISTS and
-- safe to run on it. Never edit this file: add a new numbered migration instead.

CREATE TABLE IF NOT EXISTS shops (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  sort INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS barbers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  shop_id INT NOT NULL REFERENCES shops(id),
  commission_rate NUMERIC(4,3) NOT NULL DEFAULT 0.5,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS services (
  id SERIAL PRIMARY KEY,
  shop_id INT NOT NULL REFERENCES shops(id),
  name TEXT NOT NULL,
  price_pence INT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  sort INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS till_entries (
  id SERIAL PRIMARY KEY,
  shop_id INT NOT NULL REFERENCES shops(id),
  barber_id INT NOT NULL REFERENCES barbers(id),
  service_id INT REFERENCES services(id),
  service_name TEXT NOT NULL,
  price_pence INT NOT NULL,
  tip_pence INT NOT NULL DEFAULT 0,
  wax_qty INT NOT NULL DEFAULT 0,
  wax_pence INT NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL,
  commission_rate NUMERIC(4,3) NOT NULL DEFAULT 0.5,
  voided BOOLEAN NOT NULL DEFAULT FALSE,
  voided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Allowed payment methods (re-applied on start so older databases pick up new ones).
ALTER TABLE till_entries DROP CONSTRAINT IF EXISTS till_entries_payment_method_check; -- allowed: existing till schema
ALTER TABLE till_entries ADD CONSTRAINT till_entries_payment_method_check CHECK (payment_method IN ('card','cash','fresha')); -- allowed: existing till schema

CREATE INDEX IF NOT EXISTS till_entries_created_idx ON till_entries (created_at);
CREATE INDEX IF NOT EXISTS till_entries_shop_idx ON till_entries (shop_id, created_at);
