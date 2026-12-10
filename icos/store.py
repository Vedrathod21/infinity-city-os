"""SQLite persistence + tamper-evident (hash-chained) audit log.

SQLite keeps the prototype dependency-free and testable. The production target
is PostgreSQL + PostGIS (docs/schema_postgis.sql, designed but not executed here).
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS counters(name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reports(
  id TEXT PRIMARY KEY, problem_id TEXT, reporter TEXT NOT NULL, device TEXT,
  lat REAL, lon REAL, acc_m REAL, captured_at REAL, received_at REAL,
  image_sha256 TEXT, image_path TEXT, dhash TEXT, category TEXT,
  ai_label TEXT, ai_conf REAL, ai_severity TEXT, ai_sev_score REAL, ai_model TEXT,
  quality_json TEXT, decision TEXT NOT NULL, reasons TEXT);
CREATE INDEX IF NOT EXISTS ix_reports_problem ON reports(problem_id);
CREATE INDEX IF NOT EXISTS ix_reports_sha ON reports(image_sha256);
CREATE TABLE IF NOT EXISTS problems(
  id TEXT PRIMARY KEY, category TEXT, lat REAL, lon REAL, status TEXT NOT NULL,
  severity_score REAL, severity TEXT, priority REAL, priority_json TEXT,
  n_reports INTEGER, n_reporters INTEGER, mean_conf REAL,
  first_seen REAL, last_seen REAL, assigned_to TEXT, assigned_at REAL,
  trust TEXT, trust_basis TEXT, repair_claimed_by TEXT, repair_claimed_at REAL,
  verified_at REAL, verified_by TEXT, verification_basis TEXT,
  reopened_count INTEGER DEFAULT 0, road_name TEXT);
CREATE INDEX IF NOT EXISTS ix_problems_status ON problems(status);
CREATE TABLE IF NOT EXISTS repairs(
  id TEXT PRIMARY KEY, problem_id TEXT, crew TEXT, lat REAL, lon REAL,
  image_sha256 TEXT, image_path TEXT, after_label TEXT, after_conf REAL,
  scene_similarity REAL, distance_m REAL, system_check_pass INTEGER,
  check_json TEXT, notes TEXT, created_at REAL);
CREATE TABLE IF NOT EXISTS feedback(
  problem_id TEXT, user TEXT, kind TEXT, created_at REAL,
  PRIMARY KEY(problem_id, user, kind));
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY, ts REAL, actor TEXT, type TEXT, subject TEXT,
  payload TEXT, prev_hash TEXT, hash TEXT);
CREATE TABLE IF NOT EXISTS peer_problems(
  node_id TEXT, problem_id TEXT, payload TEXT, issued_at REAL, imported_at REAL,
  PRIMARY KEY(node_id, problem_id));
CREATE TABLE IF NOT EXISTS peer_state(node_id TEXT PRIMARY KEY, last_issued_at REAL);
"""

GENESIS = "0" * 64


def _event_hash(seq, ts, actor, typ, subject, payload, prev):
    raw = f"{seq}|{ts!r}|{actor}|{typ}|{subject}|{payload}|{prev}"
    return hashlib.sha256(raw.encode()).hexdigest()


class Store:
    def __init__(self, data_dir: str | Path):
        self.dir = Path(data_dir)
        (self.dir / "images").mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(self.dir / "icos.sqlite"), check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.db.commit()
        self.lock = threading.RLock()

    # --- basic helpers -------------------------------------------------
    def exec(self, sql, params=()):
        with self.lock:
            cur = self.db.execute(sql, params)
            self.db.commit()
            return cur

    def all(self, sql, params=()):
        with self.lock:
            return [dict(r) for r in self.db.execute(sql, params).fetchall()]

    def one(self, sql, params=()):
        with self.lock:
            r = self.db.execute(sql, params).fetchone()
            return dict(r) if r else None

    def next_id(self, prefix: str, width: int = 6) -> str:
        with self.lock:
            self.db.execute("INSERT OR IGNORE INTO counters(name, value) VALUES(?, 0)", (prefix,))
            self.db.execute("UPDATE counters SET value = value + 1 WHERE name = ?", (prefix,))
            v = self.db.execute("SELECT value FROM counters WHERE name = ?", (prefix,)).fetchone()[0]
            self.db.commit()
            return f"{prefix}-{v:0{width}d}"

    def save_image(self, jpeg: bytes) -> str:
        h = hashlib.sha256(jpeg).hexdigest()
        rel = f"images/{h}.jpg"
        path = self.dir / rel
        if not path.exists():
            path.write_bytes(jpeg)
        return rel

    def load_image_bytes(self, rel: str) -> bytes:
        return (self.dir / rel).read_bytes()

    # --- audit chain ---------------------------------------------------
    def append_event(self, ts: float, actor: str, typ: str, subject: str, payload: dict) -> str:
        with self.lock:
            last = self.db.execute("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").fetchone()
            seq = (last["seq"] + 1) if last else 1
            prev = last["hash"] if last else GENESIS
            body = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
            h = _event_hash(seq, ts, actor, typ, subject, body, prev)
            self.db.execute("INSERT INTO events VALUES(?,?,?,?,?,?,?,?)",
                            (seq, ts, actor, typ, subject, body, prev, h))
            self.db.commit()
            return h

    def verify_chain(self) -> dict:
        prev, n = GENESIS, 0
        for r in self.all("SELECT * FROM events ORDER BY seq"):
            expect = _event_hash(r["seq"], r["ts"], r["actor"], r["type"], r["subject"], r["payload"], prev)
            if r["prev_hash"] != prev or r["hash"] != expect or r["seq"] != n + 1:
                return {"ok": False, "length": n, "head": prev, "broken_at": r["seq"]}
            prev, n = r["hash"], n + 1
        return {"ok": True, "length": n, "head": prev, "broken_at": None}

    def events_for(self, subject: str):
        return self.all("SELECT seq, ts, actor, type, payload FROM events WHERE subject=? ORDER BY seq", (subject,))
