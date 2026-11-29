import asyncio
import logging
import os
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from secrets import compare_digest, token_urlsafe
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from scripts.seed import main as seed_on_boot
from server import push
from server.db import alert_json, append_receipt, connect, deadline, enqueue, reset, stamp
from server.scheduler import advance

WEB = Path(__file__).resolve().parents[1] / "web"
DEMO = os.getenv("SAHAAY_DEMO") == "1"
ACTIVE = {"SENT", "PUSHED", "SEEN", "ESCALATED"}
LOG = logging.getLogger(__name__)


async def schedule():
    while True:
        try:
            await asyncio.to_thread(advance)
        except Exception:
            LOG.exception("Scheduler tick failed")
        await asyncio.sleep(1)


async def dispatch(keys):
    while True:
        try:
            job = await asyncio.to_thread(push.claim)
            if job:
                await asyncio.to_thread(push.deliver, job, keys)
                continue
        except Exception:
            LOG.exception("Push worker failed")
        await asyncio.sleep(0.2)


@asynccontextmanager
async def lifespan(app):
    seed_on_boot()
    app.state.keys = push.load_keys()
    push.recover()
    tasks = [asyncio.create_task(schedule()), asyncio.create_task(dispatch(app.state.keys))]
    try:
        yield
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


app = FastAPI(lifespan=lifespan)


class RevalidatingStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


class CreateAlert(BaseModel):
    elder_id: str = Field(min_length=1, max_length=80)
    intent: str = Field(min_length=1, max_length=240)
    lang: Literal["en", "kn", "hi"]


class Action(BaseModel):
    token: str = Field(min_length=1, max_length=128)
    action: Literal["seen", "ack", "cancel", "resolve"]


class Keys(BaseModel):
    p256dh: str = Field(pattern=r"^[A-Za-z0-9_-]{87}={0,2}$")
    auth: str = Field(pattern=r"^[A-Za-z0-9_-]{22}={0,2}$")


class Subscription(BaseModel):
    caregiver_id: str
    pairing_code: str
    endpoint: str = Field(max_length=2048)
    keys: Keys


def alert_or_404(con, alert_id):
    row = con.execute("SELECT * FROM alerts WHERE id=?", (alert_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Alert not found")
    return row


def by_token(con, token):
    return con.execute(
        """SELECT d.alert_id, d.caregiver_id, a.state, a.intent, a.lang,
                  e.name AS elder_name, e.phone AS elder_phone
           FROM deliveries d JOIN alerts a ON a.id=d.alert_id
           JOIN elders e ON e.id=a.elder_id WHERE d.token=?""",
        (token,),
    ).fetchone()


@app.get("/health")
def health():
    with connect() as con:
        con.execute("SELECT 1 FROM alerts LIMIT 1")
    return {"ok": True, "push": bool(app.state.keys), "db": True}


@app.post("/demo/reset")
def demo_reset():
    if not DEMO:
        raise HTTPException(404)
    reset()
    return {"ok": True}


@app.get("/demo/pairings")
def pairings():
    if not DEMO:
        raise HTTPException(404)
    with connect() as con:
        rows = con.execute('SELECT id, name, pairing_code FROM caregivers ORDER BY "order"')
        return [dict(row) for row in rows]


@app.post("/api/alerts", status_code=201)
def create_alert(body: CreateAlert, request: Request):
    origin = os.getenv("SAHAAY_PUBLIC_ORIGIN") or str(request.base_url)
    origin = origin.rstrip("/")
    if len(origin) > 300:
        raise HTTPException(400, "Invalid public origin")
    now = stamp()
    alert_id = uuid4().hex
    with connect(write=True) as con:
        if not con.execute("SELECT 1 FROM elders WHERE id=?", (body.elder_id,)).fetchone():
            raise HTTPException(404, "Elder not found")
        con.execute("INSERT INTO alerts VALUES (?,?,?,?,?,?,?,?,?,?)", (
            alert_id, body.elder_id, "SENT", body.intent, body.lang, now,
            deadline(now, 20), 1, token_urlsafe(32), origin,
        ))
        append_receipt(con, alert_id, "SENT", body.elder_id)
        enqueue(con, alert_id, 1)
        return alert_json(alert_or_404(con, alert_id))


@app.get("/api/caregiver/alert")
def caregiver_alert(token: str):
    with connect() as con:
        row = by_token(con, token)
        if not row:
            raise HTTPException(404, "Alert link not found")
        result = {key: row[key] for key in ("alert_id", "state", "intent", "lang", "elder_name")}
        if row["state"] == "ACK":
            result["elder_phone"] = row["elder_phone"]
        return result


@app.post("/api/alerts/{alert_id}/actions")
def action(alert_id: str, body: Action):
    with connect(write=True) as con:
        row = alert_or_404(con, alert_id)
        state = row["state"]
        if body.action in {"seen", "ack"}:
            delivery = by_token(con, body.token)
            if not delivery or delivery["alert_id"] != alert_id:
                raise HTTPException(403, "Invalid caregiver token")
            actor = delivery["caregiver_id"]
            target = body.action.upper()
            allowed = state in ACTIVE and state != target
        else:
            if not compare_digest(row["token"].encode(), body.token.encode()):
                raise HTTPException(403, "Invalid alert token")
            actor = row["elder_id"]
            target = "CANCELLED" if body.action == "cancel" else "RESOLVED"
            allowed = state in ACTIVE if body.action == "cancel" else state in {"ACK", "UNREACHABLE"}
        if allowed:
            due = row["due_at"] if target == "SEEN" else None
            con.execute("UPDATE alerts SET state=?, due_at=? WHERE id=?", (target, due, alert_id))
            append_receipt(con, alert_id, target, actor)
            state = target
        return {"alert_id": alert_id, "state": state}


@app.get("/api/alerts/{alert_id}/receipt")
def receipts(alert_id: str, since: int = 0):
    if not 0 <= since <= 2**63 - 1:
        raise HTTPException(400, "Invalid receipt cursor")
    with connect() as con:
        alert_or_404(con, alert_id)
        return [dict(row) for row in con.execute(
            "SELECT * FROM receipts WHERE alert_id=? AND seq>? ORDER BY seq", (alert_id, since)
        )]


@app.websocket("/ws/elder/{elder_id}")
async def elder_stream(ws: WebSocket, elder_id: str):
    alert_id = ws.query_params.get("alert_id")
    try:
        since = int(ws.query_params.get("since", "0"))
        if not 0 <= since <= 2**63 - 1 or (since and not alert_id):
            raise ValueError
    except ValueError:
        await ws.close(1008)
        return
    await ws.accept()
    cursors = {alert_id: since} if alert_id else {}
    try:
        while True:
            with connect() as con:
                alerts = con.execute(
                    "SELECT id, state, level, due_at FROM alerts WHERE elder_id=?", (elder_id,)
                ).fetchall()
                phone = con.execute('SELECT phone FROM caregivers WHERE "order"=1').fetchone()
                frames = []
                for alert in alerts:
                    key = alert["id"]
                    if alert_id and key != alert_id:
                        continue
                    for receipt in con.execute(
                        "SELECT * FROM receipts WHERE alert_id=? AND seq>? ORDER BY seq",
                        (key, cursors.get(key, 0)),
                    ):
                        frames.append({"type": "receipt", **dict(receipt)})
                        if receipt["state"] == "UNREACHABLE" and phone:
                            frames.append({"type": "state", "alert_id": key, "seq": receipt["seq"],
                                           "state": "UNREACHABLE", "tel": "tel:" + phone["phone"]})
                        cursors[key] = receipt["seq"]
            for frame in frames:
                await ws.send_json(frame)
            with suppress(asyncio.TimeoutError):
                message = await asyncio.wait_for(ws.receive(), timeout=0.25)
                if message["type"] == "websocket.disconnect":
                    return
    except (WebSocketDisconnect, OSError):
        return


def paired_caregiver(con, caregiver_id, code):
    row = con.execute("SELECT pairing_code FROM caregivers WHERE id=?", (caregiver_id,)).fetchone()
    return bool(row and compare_digest(row["pairing_code"].encode(), code.encode()))


@app.websocket("/ws/caregiver")
async def caregiver_stream(ws: WebSocket):
    await ws.accept()
    try:
        body = await asyncio.wait_for(ws.receive_json(), timeout=5)
        caregiver_id, code = body["caregiver_id"], body["pairing_code"]
        with connect() as con:
            authorized = paired_caregiver(con, caregiver_id, code)
    except (ValueError, KeyError, TypeError, AttributeError, asyncio.TimeoutError):
        await ws.close(1008)
        return
    except WebSocketDisconnect:
        return
    if not authorized:
        await ws.close(1008)
        return
    await ws.send_json({"type": "ready"})
    sent = set()
    try:
        while True:
            with connect() as con:
                if not paired_caregiver(con, caregiver_id, code):
                    await ws.close(1008)
                    return
                jobs = con.execute(
                    """SELECT d.token FROM deliveries d JOIN alerts a ON a.id=d.alert_id
                       WHERE d.caregiver_id=? AND d.level=a.level
                       AND a.state IN ('SENT','PUSHED','SEEN','ESCALATED')
                       ORDER BY a.created_at, a.id""",
                    (caregiver_id,),
                ).fetchall()
            for job in jobs:
                token = job["token"]
                if token not in sent:
                    await ws.send_json({"type": "alert", "token": token})
                    sent.add(token)
            with suppress(asyncio.TimeoutError):
                message = await asyncio.wait_for(ws.receive(), timeout=0.25)
                if message["type"] == "websocket.disconnect":
                    return
    except (WebSocketDisconnect, OSError):
        return


@app.get("/api/push/vapid")
def vapid_public():
    return {"public_key": app.state.keys["public"]}


@app.post("/api/push/subscribe")
def subscribe(body: Subscription):
    try:
        endpoint = urlsplit(body.endpoint)
        valid = (endpoint.scheme == "https" and endpoint.netloc in {
            "fcm.googleapis.com", "updates.push.services.mozilla.com",
            "web.push.apple.com", "wns2-by3p.notify.windows.com",
        } and endpoint.path.startswith("/") and not endpoint.fragment)
    except ValueError:
        valid = False
    if not valid:
        raise HTTPException(400, "Unsupported push endpoint")
    with connect(write=True) as con:
        if not paired_caregiver(con, body.caregiver_id, body.pairing_code):
            raise HTTPException(403, "Invalid pairing code")
        con.execute(
            """INSERT INTO subs VALUES (?,?,?,?,?,0)
               ON CONFLICT(endpoint) DO UPDATE SET caregiver_id=excluded.caregiver_id,
               p256dh=excluded.p256dh, auth=excluded.auth, fixture=0""",
            (uuid4().hex, body.caregiver_id, body.endpoint, body.keys.p256dh, body.keys.auth),
        )
    return {"ok": True}


@app.get("/sw.js")
def service_worker():
    return FileResponse(WEB / "sw.js", media_type="application/javascript",
                        headers={"Cache-Control": "no-cache"})


@app.get("/")
def home():
    return RedirectResponse("/elder/" if (WEB / "elder" / "index.html").exists() else "/caregiver/")


@app.get("/caregiver/")
def caregiver():
    return FileResponse(WEB / "caregiver" / "index.html",
                        headers={"Referrer-Policy": "no-referrer", "Cache-Control": "no-store"})


app.mount("/caregiver", RevalidatingStaticFiles(directory=WEB / "caregiver"))
for directory in ("elder", "js", "i18n"):
    if (WEB / directory).is_dir():
        app.mount(f"/{directory}", RevalidatingStaticFiles(directory=WEB / directory, html=True))
