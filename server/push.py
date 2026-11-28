import base64
import json
import logging
import os
from pathlib import Path
from urllib.parse import urlencode

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pywebpush import WebPushException, webpush
from requests import Session

from server.db import DATA, append_receipt, connect

LOG = logging.getLogger(__name__)
KEY = DATA / "vapid.json"
VIBRATION = [200, 100, 200, 100, 200]


class PushSession(Session):
    def post(self, url, **kwargs):
        return super().post(url, allow_redirects=False, **kwargs)


def load_keys():
    if not KEY.exists():
        private = ec.generate_private_key(ec.SECP256R1())
        public = private.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        der = private.private_bytes(
            serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        temp = Path(KEY).with_suffix(".tmp")
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as file:
            json.dump({"public": b64(public), "private": b64(der)}, file)
        temp.replace(KEY)
    return json.loads(KEY.read_text())


def b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def recover():
    with connect(write=True) as con:
        recovered = con.execute(
            """UPDATE deliveries SET status='indeterminate', result='indeterminate'
               WHERE status='sending' RETURNING alert_id, caregiver_id"""
        ).fetchall()
    for job in recovered:
        LOG.warning("Push outcome unknown after restart alert=%s caregiver=%s",
                    job["alert_id"], job["caregiver_id"])


def claim():
    with connect(write=True) as con:
        con.execute(
            """UPDATE deliveries SET status='skipped' WHERE status='pending'
               AND NOT EXISTS (
                   SELECT 1 FROM alerts WHERE id=deliveries.alert_id AND level=deliveries.level
                   AND state IN ('SENT','PUSHED','SEEN','ESCALATED')
               )"""
        )
        job = con.execute(
            """SELECT d.*, a.intent, a.lang, a.origin, e.name AS elder_name,
                      s.endpoint, s.p256dh, s.auth
               FROM deliveries d JOIN alerts a ON a.id=d.alert_id
               JOIN elders e ON a.elder_id=e.id
               LEFT JOIN subs s ON s.id=(
                   SELECT id FROM subs WHERE caregiver_id=d.caregiver_id AND fixture=0
                   ORDER BY rowid DESC LIMIT 1)
               WHERE d.status='pending' ORDER BY a.created_at, d.level LIMIT 1"""
        ).fetchone()
        if job:
            con.execute(
                "UPDATE deliveries SET status='sending' WHERE alert_id=? AND caregiver_id=?",
                (job["alert_id"], job["caregiver_id"]),
            )
        return job


def deliver(job, keys):
    alert_id = job["alert_id"]
    caregiver = job["caregiver_id"]
    status = "no_subscription"
    if job["endpoint"]:
        copy = {
            "alert_id": alert_id, "elder_name": job["elder_name"], "intent": job["intent"],
            "lang": job["lang"], "url": job["origin"] + "/caregiver/?" + urlencode({"token": job["token"]}),
            "tag": f"sahaay-{alert_id}", "requireInteraction": True, "renotify": True,
            "vibrate": VIBRATION, "actions": ["seen", "ack"],
        }
        data = json.dumps(copy, ensure_ascii=False, separators=(",", ":"))
        if len(data.encode()) >= 3500:
            status = "payload_too_large"
        else:
            try:
                with PushSession() as session:
                    response = webpush(
                        subscription_info={
                            "endpoint": job["endpoint"],
                            "keys": {"p256dh": job["p256dh"], "auth": job["auth"]},
                        },
                        data=data, vapid_private_key=keys["private"],
                        vapid_claims={"sub": os.getenv("SAHAAY_VAPID_SUBJECT", "mailto:team@sahaay.org")},
                        ttl=60, headers={"Urgency": "high"}, timeout=5, requests_session=session,
                    )
                status = str(response.status_code)
            except WebPushException as exc:
                status = str(exc.response.status_code) if exc.response is not None else "indeterminate"
            except Exception as exc:
                LOG.warning("Push failed for %s with %s", alert_id, type(exc).__name__)
                status = "indeterminate"
    LOG.info("Push result alert=%s caregiver=%s result=%s", alert_id, caregiver, status)
    with connect(write=True) as con:
        if status == "410":
            con.execute("DELETE FROM subs WHERE endpoint=? AND caregiver_id=? AND p256dh=? AND auth=?",
                        (job["endpoint"], caregiver, job["p256dh"], job["auth"]))
        updated = con.execute(
            """UPDATE deliveries SET status=?, result=? WHERE alert_id=? AND caregiver_id=?
               AND token=? AND status='sending'""",
            ("indeterminate" if status == "indeterminate" else "finished", status,
             alert_id, caregiver, job["token"]),
        )
        if updated.rowcount and status in {"200", "201", "202"}:
            updated = con.execute(
                "UPDATE alerts SET state='PUSHED' WHERE id=? AND level=? AND state='SENT'",
                (alert_id, job["level"]),
            )
            row = con.execute("SELECT state, level FROM alerts WHERE id=?", (alert_id,)).fetchone()
            if (updated.rowcount or row["state"] in {"ESCALATED", "SEEN"}) and row["level"] == job["level"]:
                append_receipt(con, alert_id, "PUSHED", caregiver)
