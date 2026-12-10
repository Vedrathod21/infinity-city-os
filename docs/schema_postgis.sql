-- DESIGN ONLY (not executed in the build environment). Target: PostgreSQL 15+ with PostGIS 3.
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE TABLE problem (
  id            text PRIMARY KEY,
  category      text NOT NULL,
  geom          geography(Point,4326) NOT NULL,
  status        text NOT NULL CHECK (status IN ('OPEN','ASSIGNED','REPAIR_CLAIMED','VERIFIED_COMPLETE','REOPENED')),
  severity_score real, priority real, priority_detail jsonb,
  trust text NOT NULL DEFAULT 'UNVERIFIED', trust_basis text,
  first_seen timestamptz, last_seen timestamptz, assigned_to text,
  verified_at timestamptz, verified_by text, verification_basis text,
  reopened_count int NOT NULL DEFAULT 0
);
CREATE INDEX problem_geom_gix ON problem USING gist (geom);
CREATE TABLE report (
  id text PRIMARY KEY, problem_id text REFERENCES problem(id), reporter text NOT NULL,
  geom geography(Point,4326) NOT NULL, accuracy_m real, captured_at timestamptz, received_at timestamptz,
  image_sha256 text UNIQUE, image_uri text, dhash bit(64),
  ai_label text, ai_conf real, ai_severity_score real, ai_model text, decision text NOT NULL, reasons jsonb
);
CREATE INDEX report_geom_gix ON report USING gist (geom);
CREATE TABLE audit_event (
  seq bigint PRIMARY KEY, ts timestamptz NOT NULL, actor text, type text, subject text,
  payload jsonb, prev_hash char(64) NOT NULL, hash char(64) NOT NULL
);
-- duplicate candidate query (replaces the in-memory loop):
-- SELECT id FROM problem WHERE status <> 'VERIFIED_COMPLETE'
--   AND ST_DWithin(geom, ST_SetSRID(ST_MakePoint(:lon,:lat),4326)::geography, :radius_m);
