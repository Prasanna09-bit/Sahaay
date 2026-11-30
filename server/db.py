import hashlib
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from secrets import token_urlsafe

DATA = Path(os.getenv("SAHAAY_DATA", "/data"))
SCHEMA = """
CREATE TABLE IF NOT EXISTS elders(id TEXT PRIMARY KEY, name TEXT, phone TEXT);
CREATE TABLE IF NOT EXISTS caregivers(
    id TEXT PRIMARY KEY, name TEXT, phone TEXT, "order" INTEGER UNIQUE, pairing_code TEXT
);
CREATE TABLE IF NOT EXISTS caregiver_sessions(
    token_hash TEXT PRIMARY KEY, caregiver_id TEXT NOT NULL REFERENCES caregivers(id),
    expires_at TEXT NOT NULL, push_endpoint TEXT
);
CREATE TABLE IF NOT EXISTS alerts(
    id TEXT PRIMARY KEY, elder_id TEXT REFERENCES elders(id), state TEXT, intent TEXT,
    lang TEXT, created_at TEXT, due_at TEXT, level INTEGER, token TEXT UNIQUE, origin TEXT
);
CREATE TABLE IF NOT EXISTS receipts(
    alert_id TEXT REFERENCES alerts(id), seq INTEGER, state TEXT, actor TEXT, ts TEXT,
    prev_hash TEXT, hash TEXT, PRIMARY KEY(alert_id, seq)
);
CREATE TABLE IF NOT EXISTS subs(
    id TEXT PRIMARY KEY, caregiver_id TEXT REFERENCES caregivers(id), endpoint TEXT UNIQUE,
    p256dh TEXT, auth TEXT, fixture INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS deliveries(
    alert_id TEXT REFERENCES alerts(id), caregiver_id TEXT REFERENCES caregivers(id),
    level INTEGER, token TEXT UNIQUE, status TEXT, result TEXT,
    PRIMARY KEY(alert_id, caregiver_id)
);
CREATE INDEX IF NOT EXISTS alert_deadlines ON alerts(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS deliveries_by_caregiver ON deliveries(caregiver_id);
"""


@contextmanager
def connect(*, write=False):
    con = sqlite3.connect(DATA / "sahaay.db", timeout=5)
    con.row_factory = sqlite3.Row
    try:
        con.execute("PRAGMA foreign_keys=ON")
        if write:
            con.execute("BEGIN IMMEDIATE")
        yield con
        con.commit()
    except BaseException:
        con.rollback()
        raise
    finally:
        con.close()


def initialize():
    DATA.mkdir(parents=True, exist_ok=True)
    with connect() as con:
        con.execute("PRAGMA journal_mode=WAL")
        con.executescript(SCHEMA)


def utcnow():
    return datetime.now(timezone.utc)


def stamp(value=None):
    return (value or utcnow()).isoformat(timespec="milliseconds")


def deadline(created_at, seconds):
    return stamp(datetime.fromisoformat(created_at) + timedelta(seconds=seconds))


def append_receipt(con, alert_id, state, actor):
    previous = con.execute(
        "SELECT seq, hash FROM receipts WHERE alert_id=? ORDER BY seq DESC LIMIT 1",
        (alert_id,),
    ).fetchone()
    seq = previous["seq"] + 1 if previous else 1
    prev_hash = previous["hash"] if previous else "0" * 64
    ts = stamp()
    fields = (alert_id, seq, state, actor, ts, prev_hash)
    digest = hashlib.sha256("|".join(map(str, fields)).encode()).hexdigest()
    con.execute("INSERT INTO receipts VALUES (?,?,?,?,?,?,?)", (*fields, digest))


def enqueue(con, alert_id, level):
    con.execute(
        """INSERT INTO deliveries
           SELECT ?, id, ?, ?, 'pending', NULL FROM caregivers WHERE "order"=?""",
        (alert_id, level, token_urlsafe(32), level),
    )


def alert_json(row):
    return {key: row[key] for key in (
        "id", "elder_id", "state", "intent", "lang", "created_at", "due_at", "level", "token"
    )}


def seed(con):
    if con.execute("SELECT 1 FROM elders LIMIT 1").fetchone():
        return
    con.execute("INSERT INTO elders VALUES (?,?,?)", ("elder-1", "Demo Elder", "+12025550100"))
    for order in range(1, 4):
        con.execute("INSERT INTO caregivers VALUES (?,?,?,?,?)", (
            f"caregiver-{order}", f"Caregiver {order}", f"+1202555010{order}", order,
            token_urlsafe(24),
        ))
    for order in (1, 2):
        con.execute("INSERT INTO subs VALUES (?,?,?,?,?,1)", (
            f"fixture-{order}", f"caregiver-{order}", f"https://example.invalid/{order}", "", "",
        ))
    for order, state in enumerate(("ACK", "CANCELLED", "UNREACHABLE"), 1):
        alert_id = f"demo-alert-{order}"
        con.execute("INSERT INTO alerts VALUES (?,?,?,?,?,?,?,?,?,?)", (
            alert_id, "elder-1", state, "Demo alert", "en", stamp(), None, order,
            token_urlsafe(32), "",
        ))
        append_receipt(con, alert_id, "SENT", "elder-1")
        append_receipt(con, alert_id, state, "seed")


def reset():
    with connect(write=True) as con:
        for table in ("deliveries", "receipts", "alerts", "subs", "caregiver_sessions", "caregivers", "elders"):
            con.execute(f"DELETE FROM {table}")
        seed(con)
