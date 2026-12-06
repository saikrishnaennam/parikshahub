CREATE TABLE IF NOT EXISTS applicants (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  dob DATE NOT NULL,
  phone TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'GENERAL',
  fee_waiver_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  disability_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  requires_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  pref_district_1 TEXT NOT NULL,
  pref_district_2 TEXT NOT NULL,
  pref_district_3 TEXT NOT NULL,
  photo_object_key TEXT NOT NULL,
  photo_sha256 TEXT NOT NULL,
  fee_status TEXT NOT NULL DEFAULT 'PENDING',
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_ledger (
  id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL REFERENCES applicants(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('EXAM_FEE', 'OBJECTION_FEE')),
  purpose_ref TEXT NOT NULL,
  amount_inr INTEGER NOT NULL CHECK (amount_inr >= 0),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'CAPTURED', 'FAILED', 'REFUND_PENDING', 'REFUNDED')),
  gateway_txn_id TEXT NOT NULL UNIQUE,
  refund_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (applicant_id, purpose, purpose_ref)
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGSERIAL PRIMARY KEY,
  event_id UUID NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  schema_version TEXT NOT NULL DEFAULT 'v1',
  routing_key TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  priority INTEGER NOT NULL DEFAULT 5,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox_events (id) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_events (
  event_id UUID NOT NULL,
  consumer_group TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_group)
);
