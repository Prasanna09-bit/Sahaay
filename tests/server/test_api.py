import asyncio
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from http.cookiejar import CookieJar
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, Request, build_opener, urlopen

import websockets

from scripts.soak import request


class LiveApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        self.base = f"http://127.0.0.1:{port}"
        self.ws = f"ws://127.0.0.1:{port}"
        env = {**os.environ, "SAHAAY_DATA": directory, "SAHAAY_DEMO": "1"}
        self.launch = [sys.executable, "-m", "uvicorn", "server.app:app", "--host", "127.0.0.1",
                       "--port", str(port), "--no-access-log"]
        self.environment = env
        self.log = self.enterContext(open(Path(directory) / "server.log", "w+"))
        await self.start()

    async def start(self):
        self.process = subprocess.Popen(self.launch, env=self.environment, stdout=self.log, stderr=self.log)
        self.addCleanup(self.stop, self.process)
        for _ in range(80):
            try:
                self.assertEqual(await self.get("/health"), {"ok": True, "push": True, "db": True})
                return
            except OSError:
                await asyncio.sleep(0.1)
        self.log.seek(0)
        self.fail(self.log.read())

    @staticmethod
    def stop(process, *, kill=False):
        if process.poll() is None:
            process.kill() if kill else process.terminate()
        process.wait(timeout=8)

    async def get(self, path, body=None):
        return await asyncio.to_thread(request, self.base, path, body)

    async def create(self):
        return await self.get("/api/alerts", {"elder_id": "elder-1", "intent": "Help", "lang": "en"})

    async def test_browser_assets_require_revalidation(self):
        def cache_control(path):
            with urlopen(self.base + path, timeout=5) as response:
                return response.headers.get("Cache-Control")

        for path in ("/elder/", "/js/voice.js", "/i18n/en.json", "/caregiver/app.js"):
            with self.subTest(path=path):
                self.assertEqual(await asyncio.to_thread(cache_control, path), "no-cache")

    async def test_caregiver_dashboard_and_session_lifecycle(self):
        jar = CookieJar()
        clients = [build_opener(HTTPCookieProcessor(cookies)) for cookies in (jar, CookieJar())]

        async def call(client, path, *, body=None, method=None):
            def send():
                data = json.dumps(body).encode() if body is not None else None
                req = Request(self.base + path, data=data, method=method,
                              headers={"Content-Type": "application/json"})
                try:
                    with clients[client].open(req, timeout=5) as response:
                        return response.status, json.load(response), response.headers
                except HTTPError as error:
                    with error:
                        return error.code, json.load(error), error.headers
            return await asyncio.to_thread(send)

        session_path = "/api/caregiver/session"
        dashboard = "/api/caregiver/dashboard"
        self.assertEqual((await call(0, dashboard))[0], 401)
        pairings = await self.get("/demo/pairings")
        for client, person in enumerate(pairings[:2]):
            credentials = {"caregiver_id": person["id"], "name": person["name"],
                           "pairing_code": person["pairing_code"]}
            self.assertEqual((await call(client, session_path, body={**credentials, "name": "Wrong"}))[0], 401)
            self.assertEqual((await call(client, session_path, body={**credentials, "pairing_code": "Wrong"}))[0], 401)
            code, _, headers = await call(client, session_path, body={
                **credentials, "name": person["name"].upper().replace(" ", "   "),
            })
            self.assertEqual(code, 200)
            self.assertIn("HttpOnly", headers["Set-Cookie"])
            self.assertIn("Max-Age=604800", headers["Set-Cookie"])

        cookie = next(iter(jar))
        endpoint = self.ws + "/ws/caregiver?session=1"
        ws_headers = {"Cookie": f"{cookie.name}={cookie.value}"}
        async with websockets.connect(endpoint, additional_headers=ws_headers) as stream:
            self.assertEqual(json.loads(await stream.recv())["type"], "ready")
            alert = await self.create()
            _, primary, headers = await call(0, dashboard)
            self.assertEqual(headers["Cache-Control"], "no-store")
            delivery = primary["active"][0]
            self.assertEqual((delivery["alert_id"], delivery["intent"]), (alert["id"], "Help"))
            self.assertEqual((await call(1, dashboard))[1]["active"], [])
            rows = await self.get(f"/api/alerts/{alert['id']}/receipt")
            self.assertEqual([row["state"] for row in rows], ["SENT"])
            frame = json.loads(await asyncio.wait_for(stream.recv(), 3))
            self.assertEqual(frame, {"type": "alert", "token": delivery["token"]})
            await self.get(f"/api/alerts/{alert['id']}/actions", {"action": "ack", "token": delivery["token"]})
            _, updated, _ = await call(0, dashboard)
            self.assertEqual(updated["active"], [])
            self.assertEqual(updated["recent"][0]["state"], "ACK")
            self.assertEqual((await call(1, dashboard))[1]["recent"], [])

            for client in (0, 1):
                self.assertEqual((await call(client, "/api/push/subscribe", body={
                    "endpoint": f"https://fcm.googleapis.com/fcm/send/test-{client}",
                    "keys": {"p256dh": "a" * 87, "auth": "b" * 22},
                }))[0], 200)
                self.assertTrue((await call(client, dashboard))[1]["notifications_enabled"])
            self.assertEqual((await call(0, session_path, method="DELETE"))[0], 200)
            with self.assertRaises(websockets.exceptions.ConnectionClosedError):
                await asyncio.wait_for(stream.recv(), 3)

        self.assertEqual((await call(0, dashboard))[0], 401)
        self.assertTrue((await call(1, dashboard))[1]["notifications_enabled"])
        with closing(sqlite3.connect(Path(self.environment["SAHAAY_DATA"]) / "sahaay.db")) as con:
            endpoints = con.execute("SELECT endpoint FROM subs WHERE fixture=0").fetchall()
        self.assertEqual(endpoints, [("https://fcm.googleapis.com/fcm/send/test-1",)])

    async def test_direct_ack_and_receipt_replay(self):
        primary = (await self.get("/demo/pairings"))[0]
        async with websockets.connect(self.ws + "/ws/caregiver") as caregiver:
            await caregiver.send(json.dumps({"caregiver_id": primary["id"], "pairing_code": primary["pairing_code"]}))
            self.assertEqual(json.loads(await caregiver.recv())["type"], "ready")
            alert = await self.create()
            token = json.loads(await asyncio.wait_for(caregiver.recv(), 3))["token"]
        alert_id = alert["id"]
        path = f"/api/alerts/{alert_id}"
        action = {"action": "ack", "token": token}
        for _ in range(2):
            self.assertEqual((await self.get(path + "/actions", action))["state"], "ACK")
        rows = await self.get(path + "/receipt")
        self.assertEqual([row["state"] for row in rows], ["SENT", "ACK"])
        self.assertEqual(await self.get(path + "/receipt?since=1"), rows[1:])
        endpoint = f"{self.ws}/ws/elder/elder-1?alert_id={alert_id}&since=1"
        async with websockets.connect(endpoint) as elder:
            self.assertEqual(json.loads(await asyncio.wait_for(elder.recv(), 3)), {"type": "receipt", **rows[1]})
            await self.get(path + "/actions", {"action": "resolve", "token": alert["token"]})
            frame = json.loads(await asyncio.wait_for(elder.recv(), 3))
            self.assertEqual((frame["seq"], frame["state"]), (3, "RESOLVED"))

    async def test_killed_process_keeps_deadline_and_recovers_ladder(self):
        from datetime import datetime, timedelta

        alert = await self.create()
        original_key = await self.get("/api/push/vapid")
        alert_id = alert["id"]
        self.stop(self.process, kill=True)
        created = datetime.fromisoformat(alert["created_at"]) - timedelta(seconds=41)
        with closing(sqlite3.connect(Path(self.environment["SAHAAY_DATA"]) / "sahaay.db")) as con, con:
            con.execute("UPDATE alerts SET created_at=?, due_at=? WHERE id=?", (
                created.isoformat(timespec="milliseconds"),
                (created + timedelta(seconds=20)).isoformat(timespec="milliseconds"),
                alert_id,
            ))
        await self.start()
        async with asyncio.timeout(5):
            while True:
                rows = await self.get(f"/api/alerts/{alert_id}/receipt")
                if len(rows) == 3:
                    break
                await asyncio.sleep(0.1)
        self.assertEqual([row["state"] for row in rows], ["SENT", "ESCALATED", "ESCALATED"])
        self.assertEqual(await self.get("/api/push/vapid"), original_key)
        self.assertEqual(await self.get("/demo/reset", {}), {"ok": True})
        with self.assertRaises(HTTPError) as error:
            await self.get(f"/api/alerts/{alert_id}/receipt")
        with error.exception as response:
            self.assertEqual(response.code, 404)
