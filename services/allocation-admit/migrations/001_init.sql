CREATE TABLE IF NOT EXISTS centres (
  id TEXT PRIMARY KEY,
  district TEXT NOT NULL,
  name TEXT NOT NULL,
  cancelled BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS centre_shifts (
  id TEXT PRIMARY KEY,
  centre_id TEXT NOT NULL REFERENCES centres(id),
  district TEXT NOT NULL,
  shift_no INTEGER NOT NULL CHECK (shift_no IN (1, 2, 3)),
  standard_capacity INTEGER NOT NULL CHECK (standard_capacity >= 0),
  ground_floor_capacity INTEGER NOT NULL CHECK (ground_floor_capacity >= 0),
  scribe_capacity INTEGER NOT NULL CHECK (scribe_capacity >= 0),
  allocated_standard INTEGER NOT NULL DEFAULT 0 CHECK (allocated_standard >= 0 AND allocated_standard <= standard_capacity),
  allocated_ground_floor INTEGER NOT NULL DEFAULT 0 CHECK (allocated_ground_floor >= 0 AND allocated_ground_floor <= ground_floor_capacity),
  allocated_scribe INTEGER NOT NULL DEFAULT 0 CHECK (allocated_scribe >= 0 AND allocated_scribe <= scribe_capacity),
  UNIQUE (centre_id, shift_no)
);

CREATE TABLE IF NOT EXISTS allocation_candidates (
  applicant_id UUID PRIMARY KEY,
  full_name TEXT NOT NULL,
  dob DATE NOT NULL,
  phone TEXT NOT NULL,
  disability_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  requires_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  pref_district_1 TEXT NOT NULL,
  pref_district_2 TEXT NOT NULL,
  pref_district_3 TEXT NOT NULL,
  photo_object_key TEXT NOT NULL,
  eligible BOOLEAN NOT NULL DEFAULT FALSE,
  applied_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS seat_allocations (
  applicant_id UUID PRIMARY KEY REFERENCES allocation_candidates(applicant_id),
  roll_no TEXT NOT NULL UNIQUE,
  centre_id TEXT NOT NULL REFERENCES centres(id),
  centre_shift_id TEXT NOT NULL REFERENCES centre_shifts(id),
  shift_no INTEGER NOT NULL,
  seat_type TEXT NOT NULL CHECK (seat_type IN ('STANDARD', 'GROUND_FLOOR', 'SCRIBE')),
  seat_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  allocated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admit_cards (
  id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  centre_id TEXT NOT NULL,
  centre_shift_id TEXT NOT NULL,
  shift_no INTEGER NOT NULL,
  photo_object_key TEXT NOT NULL,
  pdf_object_key TEXT,
  qr_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'VALID', 'REVOKED')),
  revoked_reason TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admit_cards_applicant ON admit_cards (applicant_id, version DESC);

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
