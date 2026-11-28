# Sahaay

The Person B demo provides an alert API, a server-timed escalation ladder, a receipt timeline feed, and a caregiver page with Web Push and a live audio fallback.

## Start the demo

```sh
docker compose up --build -d
curl -fsS http://localhost:8080/health
```

Expect `{"ok":true,"push":true,"db":true}`. The push field reports VAPID readiness. Open [the caregiver page](http://localhost:8080/caregiver/) on the host. Compose keeps SQLite and VAPID in the same named volume. A restart retains keys, subscriptions, receipts, and pending deadlines. Run the server with one Uvicorn worker per volume.

This configuration is for demo data on a trusted network. The Compose configuration enables pairing discovery, alert creation, receipt streaming, and reset for the demo. Put access controls in front of the service before exposing it to an untrusted network or using real information. Keep the generated VAPID file and alert links private.

## Pair an Android phone

1. Serve the app at a phone-reachable HTTPS origin trusted by the browser. For example, run Caddy on the Compose host with a DNS name and use `SAHAAY_HOST=your-demo-host caddy run --config infra/Caddyfile --adapter caddyfile`. Use the same origin for pairing and creating alerts. Set `SAHAAY_PUBLIC_ORIGIN` in the server environment if the reverse proxy cannot convey the public origin.
2. Run `curl -fsS http://localhost:8080/demo/pairings` on the host. Open `/caregiver/` on the phone, enter the caregiver ID and pairing code, and select **Enable notifications**. Use distinct browser profiles or devices to pair each contact.
3. Lock the phone and create an alert against the HTTPS origin. In the example, replace `your-demo-host` with the hostname from step 1.

```sh
curl -fsS https://your-demo-host/api/alerts \
  -H 'Content-Type: application/json' \
  -d '{"elder_id":"elder-1","intent":"Please call me","lang":"en"}'
```

A tap opens the alert and records `SEEN`. The caregiver can hold the ACK button for 800 ms or choose **On my way** in the notification to acknowledge. For the audio fallback, enter the same pairing details, select **Keep this page open for alerts** and leave the page in the foreground. It plays a three-second tone and shows an alert link.

`POST /demo/reset` replaces the demo data and pairing codes while retaining VAPID keys. Re-pair the phones afterward. Reset clears the receipt timeline, so capture any evidence first.

## Integration surface for Person A

Review this proposed surface together before copying it into the shared, signed contracts.

| Interface | Request and result |
| --- | --- |
| `POST /api/alerts` | Send `elder_id`, `intent` (up to 240 characters), and `lang` (`en`, `hi`, or `kn`). Returns the alert with the elder action token. |
| `POST /api/alerts/{id}/actions` | Send `token` and `action`. Elder token allows `cancel` and `resolve`; caregiver token allows `seen` and `ack`. Returns `alert_id` and the current `state`. Repeating an action on the same state appends no receipt. |
| `GET /api/alerts/{id}/receipt?since=n` | Returns ordered receipts with `seq > n`. Sequences start at 1 for each alert. |
| `/ws/elder/{id}?alert_id=…&since=n` | WebSocket streams receipt rows as `{"type":"receipt", ...}`. Omit both query parameters to receive all alerts for this elder. The reconnect cursor applies to a single alert. An `UNREACHABLE` receipt also produces a state frame with `alert_id`, `seq`, `state`, and `tel`. |
| `GET /api/push/vapid` | Returns `public_key`, an unpadded base64url P-256 public key. |
| `POST /api/push/subscribe` | Send `caregiver_id`, `pairing_code`, `endpoint`, and `keys` containing `p256dh` and `auth`. Returns `{"ok":true}`. |
| `GET /api/caregiver/alert?token=…` | Returns the caregiver view of the alert, including the elder's phone after ACK. |
| `/ws/caregiver` | Send `caregiver_id` and `pairing_code` as the first JSON message. After a `ready` frame, each current delivery is emitted as `{"type":"alert","token":"…"}`. |

The alert response includes `id`, `elder_id`, `state`, `intent`, `lang`, `created_at`, `due_at`, `level`, and `token`. Timestamps are UTC. `due_at` is null once escalation stops. The server starts at `SENT`; the elder page owns its pre-send states. `ESCALATED` is recorded at 20 and 40 seconds and `UNREACHABLE` at 60 seconds. A restart catches up overdue transitions and skips notifications for expired rungs. If the process dies after claiming a send, the send is logged as indeterminate on recovery and that caregiver is not retried.

To verify a receipt, hash the UTF-8 string `alert_id|seq|state|actor|ts|prev_hash` with SHA-256 and compare the lowercase hex digest to `hash`. The first receipt uses 64 zeros as its previous hash.

## Verify

```sh
docker compose exec -T sahaay python -m unittest discover -s tests/server -v
docker compose exec -T sahaay python scripts/soak.py --base http://localhost:8080
```

The soak takes about 100 seconds and creates 20 alerts. Run this against an isolated demo without real push subscriptions. See the [server test card](tests/server/TEST-CARD.md) for phone and integration checks.
