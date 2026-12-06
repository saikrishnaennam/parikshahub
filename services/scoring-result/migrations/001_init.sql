CREATE TABLE IF NOT EXISTS scoring_candidates (
  applicant_id UUID PRIMARY KEY,
  roll_no TEXT UNIQUE,
  full_name TEXT NOT NULL,
  dob DATE NOT NULL,
  phone TEXT NOT NULL,
  centre_id TEXT,
  shift_no INTEGER
);

CREATE TABLE IF NOT EXISTS attendance_records (
  roll_no TEXT PRIMARY KEY,
  centre_id TEXT NOT NULL,
  shift_no INTEGER NOT NULL,
  present BOOLEAN NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS omr_upload_batches (
  batch_id TEXT PRIMARY KEY,
  hub_id TEXT NOT NULL,
  batch_sha256 TEXT NOT NULL UNIQUE,
  total_chunks INTEGER NOT NULL,
  received_chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL CHECK (status IN ('UPLOADING', 'COMPLETED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS omr_sheets (
  id UUID PRIMARY KEY,
  roll_no TEXT NOT NULL UNIQUE,
  applicant_id UUID,
  shift_no INTEGER NOT NULL,
  sheet_object_key TEXT NOT NULL,
  sheet_sha256 TEXT NOT NULL,
  responses_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SCORED', 'MANUAL_REVIEW', 'CORRUPT', 'ABSENT_FLAGGED')),
  error_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS answer_keys (
  version INTEGER NOT NULL,
  shift_no INTEGER NOT NULL,
  is_final BOOLEAN NOT NULL DEFAULT FALSE,
  questions_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (version, shift_no)
);

CREATE TABLE IF NOT EXISTS objections (
  id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL,
  shift_no INTEGER NOT NULL,
  question_no INTEGER NOT NULL,
  proposed_answer TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING_PAYMENT', 'SUBMITTED', 'UPHELD', 'REJECTED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS normalisation_configs (
  version INTEGER PRIMARY KEY,
  shift_stats_json JSONB NOT NULL,
  overall_mean DOUBLE PRECISION NOT NULL,
  overall_sd DOUBLE PRECISION NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS candidate_scores (
  id UUID PRIMARY KEY,
  revision_number INTEGER NOT NULL,
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  shift_no INTEGER NOT NULL,
  sheet_object_key TEXT NOT NULL,
  sheet_sha256 TEXT NOT NULL,
  answer_key_version INTEGER NOT NULL,
  normalisation_version INTEGER NOT NULL,
  raw_marks DOUBLE PRECISION NOT NULL,
  wrong_count INTEGER NOT NULL,
  normalised_marks DOUBLE PRECISION NOT NULL,
  merit_rank INTEGER NOT NULL,
  selected_dept_id TEXT,
  delta_explanation_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (revision_number, applicant_id)
);

CREATE TABLE IF NOT EXISTS result_publications (
  revision_number INTEGER PRIMARY KEY,
  answer_key_version INTEGER NOT NULL,
  normalisation_version INTEGER NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ,
  reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS merit_event_history (
  seq BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
