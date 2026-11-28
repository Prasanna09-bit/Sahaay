"""Create 20 demo alerts and verify each receipt chain end to end."""

import argparse
import asyncio
import hashlib
import json
from urllib.request import Request, urlopen

import websockets


def request(base, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = Request(base + path, data=data, headers={"Content-Type": "application/json"})
    with urlopen(req, timeout=5) as response:
        return json.load(response)


async def verify(base, alert, outcome):
    alert_id = alert["id"]
    path = f"/api/alerts/{alert_id}/receipt"
    expected = "UNREACHABLE" if outcome in {"ignored", "unanswered"} else outcome.upper()
    async with asyncio.timeout(70):
        while True:
            rows = await asyncio.to_thread(request, base, path)
            if rows[-1]["state"] == expected:
                break
            await asyncio.sleep(0.5)
    states = [row["state"] for row in rows]
    assert states[0] == "SENT", states
    assert states.count(expected) == 1, states
    if expected == "UNREACHABLE":
        assert states.count("ESCALATED") == 2, states
        assert ("SEEN" in states) == (outcome == "ignored"), states
    previous = "0" * 64
    for seq, row in enumerate(rows, 1):
        assert row["seq"] == seq and row["prev_hash"] == previous, row
        fields = ("alert_id", "seq", "state", "actor", "ts", "prev_hash")
        previous = hashlib.sha256("|".join(str(row[key]) for key in fields).encode()).hexdigest()
        assert row["hash"] == previous, row
    print(f"{outcome:10} {alert_id} {' → '.join(states)}", flush=True)


async def main(base):
    pairings = await asyncio.to_thread(request, base, "/demo/pairings")
    primary = pairings[0]
    ws = ("wss://" if base.startswith("https://") else "ws://") + base.split("://", 1)[1]
    async with websockets.connect(ws + "/ws/caregiver") as socket, asyncio.TaskGroup() as checks:
        await socket.send(json.dumps({"caregiver_id": primary["id"], "pairing_code": primary["pairing_code"]}))
        assert json.loads(await socket.recv())["type"] == "ready"
        for index in range(20):
            outcome = ("ack", "ignored", "cancelled", "unanswered")[index % 4]
            alert = await asyncio.to_thread(request, base, "/api/alerts", {
                "elder_id": "elder-1", "intent": f"Soak alert {index + 1}", "lang": "en",
            })
            async with asyncio.timeout(5):
                while True:
                    token = json.loads(await socket.recv())["token"]
                    view = await asyncio.to_thread(request, base, f"/api/caregiver/alert?token={token}")
                    if view["alert_id"] == alert["id"]:
                        break
            path = f"/api/alerts/{alert['id']}/actions"
            if outcome == "cancelled":
                await asyncio.to_thread(request, base, path, {"token": alert["token"], "action": "cancel"})
            if outcome in {"ack", "ignored"}:
                await asyncio.to_thread(request, base, path, {
                    "token": token, "action": "ack" if outcome == "ack" else "seen",
                })
            checks.create_task(verify(base, alert, outcome))
            await asyncio.sleep(2)
    print("20 alerts verified", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    asyncio.run(main(parser.parse_args().base.rstrip("/")))
