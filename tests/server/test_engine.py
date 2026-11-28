import hashlib
import json
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from py_vapid import Vapid
from pywebpush import WebPushException

from scripts.seed import main as seed
from server import db, push, scheduler


class EngineTests(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(db, "DATA", Path(temp)))
        self.enterContext(patch.object(push, "KEY", Path(temp) / "vapid.json"))
        self.now = db.utcnow()
        seed()
        with db.connect(write=True) as con:
            created = db.stamp(self.now)
            con.execute("INSERT INTO alerts VALUES (?,?,?,?,?,?,?,?,?,?)", (
                "test", "elder-1", "SENT", "Test", "en", created, db.deadline(created, 20),
                1, "test-elder-token", "https://example.test",
            ))
            db.append_receipt(con, "test", "SENT", "elder-1")
            db.enqueue(con, "test", 1)

    def advance(self, seconds):
        now = self.now + timedelta(seconds=seconds)
        with patch.object(db, "utcnow", return_value=now):
            scheduler.advance()

    def test_ladder_recovers_indeterminate_send_and_preserves_chain(self):
        self.assertEqual(push.claim()["caregiver_id"], "caregiver-1")
        push.recover()
        self.assertIsNone(push.claim())
        for seconds, caregiver in [(20, "caregiver-2"), (40, "caregiver-3")]:
            self.advance(seconds)
            self.advance(seconds)
            job = push.claim()
            self.assertEqual(job["caregiver_id"], caregiver)
            push.deliver(job, {})
            self.assertIsNone(push.claim())
        self.advance(60)
        self.advance(61)
        with db.connect() as con:
            alert = con.execute("SELECT state, level, due_at FROM alerts WHERE id='test'").fetchone()
            ledger = con.execute("SELECT * FROM receipts WHERE alert_id='test' ORDER BY seq").fetchall()
            delivery = con.execute("SELECT status FROM deliveries WHERE level=1 AND alert_id='test'").fetchone()
        self.assertEqual(tuple(alert), ("UNREACHABLE", 4, None))
        self.assertEqual(delivery["status"], "indeterminate")
        self.assertEqual([row["state"] for row in ledger], ["SENT", "ESCALATED", "ESCALATED", "UNREACHABLE"])
        previous = "0" * 64
        for seq, row in enumerate(ledger, 1):
            self.assertEqual(row["seq"], seq)
            self.assertEqual(row["prev_hash"], previous)
            fields = ("alert_id", "seq", "state", "actor", "ts", "prev_hash")
            previous = hashlib.sha256("|".join(str(row[key]) for key in fields).encode()).hexdigest()
            self.assertEqual(row["hash"], previous)

    def test_dead_subscription_is_pruned_and_next_caregiver_is_eligible(self):
        with db.connect(write=True) as con:
            con.execute("INSERT INTO subs VALUES (?,?,?,?,?,0)", (
                "dead", "caregiver-1", "https://fcm.googleapis.com/push/test", "test", "test",
            ))
        response = SimpleNamespace(status_code=410, text="Gone")
        with patch.object(push, "webpush", side_effect=WebPushException("Gone", response=response)) as send:
            push.deliver(push.claim(), {"private": "test"})
        payload = json.loads(send.call_args.kwargs["data"])
        self.assertTrue(payload["renotify"])
        self.assertEqual(payload["tag"], "sahaay-test")
        self.assertIn("/caregiver/?token=", payload["url"])
        self.assertLess(len(send.call_args.kwargs["data"].encode()), 3500)
        with db.connect() as con:
            self.assertIsNone(con.execute("SELECT id FROM subs WHERE id='dead'").fetchone())
            self.assertEqual(con.execute("SELECT result FROM deliveries WHERE level=1").fetchone()[0], "410")
        self.advance(20)
        self.assertEqual(push.claim()["caregiver_id"], "caregiver-2")

    def test_reset_reseeds_without_regenerating_vapid(self):
        keys = push.load_keys()
        Vapid.from_string(keys["private"])
        db.reset()
        self.assertEqual(push.load_keys(), keys)
        with db.connect() as con:
            for name, count in [("elders", 1), ("caregivers", 3), ("alerts", 3), ("subs", 2), ("deliveries", 0)]:
                self.assertEqual(con.execute(f"SELECT count(*) FROM {name}").fetchone()[0], count)
