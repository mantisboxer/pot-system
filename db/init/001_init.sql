-- enable uuid generation (pgcrypto)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS pot_events (
  event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  event_type TEXT NOT NULL CHECK (
    event_type IN ('REGISTER', 'LOCATION_SET')
  ),

  lpn TEXT NOT NULL,
  location TEXT,

  mo TEXT,
  part TEXT,

  event_time TIMESTAMPTZ NOT NULL,
  ingest_time TIMESTAMPTZ NOT NULL DEFAULT now(),

  device_type TEXT NOT NULL,
  reported_by TEXT,

  idempotency_key TEXT NOT NULL UNIQUE,

  -- flexible payload (store quantity here, and anything else later)
  event_payload JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_pot_events_lpn_time
ON pot_events (lpn, event_time DESC);