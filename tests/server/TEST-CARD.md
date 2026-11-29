# Server test card

| Case | Evidence to capture |
| --- | --- |
| Clean clone and health within 60 s | CI log showing the Compose start and health poll passing. |
| Boot without keys or .env | Clean-volume startup and a stable VAPID public key after restart. |
| Locked Android push within 3 s | Pair a real phone over HTTPS. Lock it and measure from the alert response to notification visibility. |
| Notification ACK bypasses SEEN | Choose **On my way** from the notification actions. The receipt timeline shows ACK with no preceding SEEN. The direct API action is covered in the automated suite. |
| Two alerts share a phone without a tag collision | Create two alerts for the same caregiver and confirm both are visible on the locked device. |
| Restart during escalation | Automated process-kill and receipt tests check catch-up. On Compose, kill and restart the service during a live ladder and check for duplicate receipts or repeat notifications. |
| Dead subscription returns 410 | Mocked provider response verifies removal and eligibility of the next caregiver in the automated suite. |
| Clean 20-alert soak | Save two consecutive soak outputs. Each run checks final states and the sequence and hash chain of every alert. |
| Receipt filter | Automated HTTP test checks that only sequences newer than the cursor are returned. |
| WebSocket replay | Automated HTTP and WebSocket test checks replay from a cursor and receipt delivery after connection. |
| Demo reset | Automated API and database tests check reset, reseed, and key retention. |
| CI failure and recovery | Use an agreed test branch to break health, capture the red run, revert, and capture the green run. |

## Local verification

- A clean source copy with an empty named volume and no `.env` or key files reached green health after one second of polling under Podman Compose. All five server tests passed in the container. The VAPID key persisted after restarting the service.
- Two consecutive 20-alert soaks passed. Each run verified five ACKs, five cancellations, five seen alerts that escalated, and five unanswered alerts that escalated.
- With all clients closed, the scheduler wrote the two escalation receipts at 20.73 s and 40.76 s and the unreachable receipt at 60.79 s. A subsequent WebSocket connection replayed the unreachable receipt and its telephone handoff.
- Headless Chromium verified the caregiver fallback link, seen action, hold cancellation on pointer movement, successful 800 ms ACK, and telephone link. A mocked service-worker check verified distinct tags and the direct notification ACK request.
- Physical Android notification action buttons, a clean GitHub clone with Docker Compose, and the hosted CI red/revert/green run still require integration verification.

## Locked Android push trial

On 29 November 2026 (IST), the tester confirmed that all three numbered notifications arrived while the Android phone running Chrome was locked. The test used the caregiver page over HTTPS and triggered alerts through the API.

| Trial | Provider acceptance after `SENT` | Locked-phone arrival |
| --- | --- | --- |
| 1 | 0.38 s | Confirmed |
| 2 | 1.03 s | Confirmed |
| 3 | 0.57 s | Confirmed |

Provider acceptance is measured from the server receipts. On-device arrival latency and vibration were not recorded, so the three-second on-device target remains unverified.

## Three-language phone test

On 29 November 2026 (IST), the team confirmed the voice flow worked on their phones in English, Hindi, and Kannada after the Kannada read-back fix. These are tester-reported results. Per-language accuracy, delivery latency, and exact phrases were not recorded.
