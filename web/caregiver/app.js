const query = new URLSearchParams(location.search);
const pair = document.querySelector("#pair");
const form = document.querySelector("#pair-form");
const alertCard = document.querySelector("#alert");
const status = document.querySelector("#status");
const ack = document.querySelector("#ack");
const hint = document.querySelector("#hold-hint");
const call = document.querySelector("#call");
const holdDuration = 800;
let token = query.get("token");
let current;
let hold;
let fallback;

async function api(path, body) {
  const response = await fetch(path, {
    cache: "no-store",
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" },
                 body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw new Error(typeof problem.detail === "string" ? problem.detail : "Request failed. Try again.");
  }
  return response.json();
}

function credentials() {
  return Object.fromEntries(new FormData(form));
}

function pairingFromUrl() {
  for (const key of ["caregiver_id", "pairing_code"]) {
    if (query.has(key)) form.elements[key].value = query.get(key);
  }
  if (query.has("pairing_code")) history.replaceState(null, "", location.pathname);
}

function applicationKey(value) {
  const padded = value.padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    if (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window)) {
      throw new Error("Open this page in a browser with Web Push support over HTTPS.");
    }
    if (await Notification.requestPermission() !== "granted") {
      throw new Error("Allow notifications in your browser settings and try again.");
    }
    await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    const registration = await navigator.serviceWorker.ready;
    const { public_key } = await api("/api/push/vapid");
    const subscription = await registration.pushManager.getSubscription() ||
      await registration.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: applicationKey(public_key),
      });
    await api("/api/push/subscribe", { ...credentials(), ...subscription.toJSON() });
    status.textContent = "Caregiver notifications enabled.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

function playSiren(audio) {
  const tone = audio.createOscillator();
  const volume = audio.createGain();
  volume.gain.value = 0.15;
  tone.connect(volume).connect(audio.destination);
  for (let step = 0; step < 6; step++) {
    tone.frequency.setValueAtTime(step % 2 ? 680 : 900, audio.currentTime + step * 0.5);
  }
  tone.start();
  tone.stop(audio.currentTime + 3);
}

document.querySelector("#fallback").addEventListener("click", async () => {
  if (!form.reportValidity()) return;
  if (fallback) {
    fallback.close();
    fallback = null;
  }
  const audio = new AudioContext();
  try {
    await audio.resume();
  } catch (error) {
    status.textContent = error.message;
    return;
  }
  const url = new URL("/ws/caregiver", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  fallback = socket;
  socket.onopen = () => socket.send(JSON.stringify(credentials()));
  socket.onmessage = async event => {
    const message = JSON.parse(event.data);
    if (message.type === "ready") {
      status.textContent = "Keep this page open to hear incoming alerts.";
      return;
    }
    playSiren(audio);
    token = message.token;
    const link = new URL(location.pathname, location.origin);
    link.searchParams.set("token", token);
    status.textContent = "";
    const open = document.createElement("a");
    open.href = link;
    open.textContent = "Open incoming alert";
    status.append(open);
  };
  socket.onclose = event => {
    audio.close().catch(() => {});
    if (fallback === socket) {
      fallback = null;
      status.textContent = event.code === 1008
        ? "Check the caregiver ID and pairing code."
        : "Live alerts disconnected. Enable them again to reconnect.";
    }
  };
});

async function action(kind) {
  await api(`/api/alerts/${current.alert_id}/actions`, { token, action: kind });
  await showAlert();
}

async function showAlert() {
  current = await api(`/api/caregiver/alert?token=${encodeURIComponent(token)}`);
  document.querySelector("#elder").textContent = current.elder_name;
  document.querySelector("#intent").textContent = current.intent;
  const active = ["SENT", "PUSHED", "SEEN", "ESCALATED"].includes(current.state);
  ack.hidden = hint.hidden = !active;
  call.hidden = !current.elder_phone;
  if (current.elder_phone) {
    call.href = `tel:${current.elder_phone}`;
    call.textContent = `Call ${current.elder_phone}`;
  }
  alertCard.hidden = false;
  pair.hidden = true;
  status.textContent = ({
    ACK: "Acknowledged. The elder has been notified.",
    CANCELLED: "The elder cancelled this alert.",
    UNREACHABLE: "The response window has ended.",
    RESOLVED: "This alert has been resolved.",
  })[current.state] || "";
}

function stopHold() {
  if (!hold) return;
  cancelAnimationFrame(hold.frame);
  hold = undefined;
  ack.style.removeProperty("--hold");
}

function startHold(input, x, y) {
  if (hold || ack.disabled) return;
  const start = performance.now();
  hold = { input, x, y };
  function update(now) {
    const progress = (now - start) / holdDuration;
    ack.style.setProperty("--hold", `${Math.min(progress, 1) * 100}%`);
    if (progress < 1) {
      hold.frame = requestAnimationFrame(update);
      return;
    }
    stopHold();
    ack.disabled = true;
    action("ack").catch(error => { status.textContent = error.message; })
      .finally(() => { ack.disabled = false; });
  }
  hold.frame = requestAnimationFrame(update);
}

ack.addEventListener("pointerdown", event => {
  if (!event.isPrimary || event.button !== 0) return;
  ack.setPointerCapture(event.pointerId);
  startHold(event.pointerId, event.clientX, event.clientY);
});
ack.addEventListener("pointermove", event => {
  if (hold?.input === event.pointerId && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 10) {
    stopHold();
  }
});
for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
  ack.addEventListener(name, event => { if (hold?.input === event.pointerId) stopHold(); });
}
ack.addEventListener("keydown", event => {
  if (event.key !== " " && event.key !== "Enter") return;
  event.preventDefault();
  if (!event.repeat) startHold(event.key);
});
ack.addEventListener("keyup", event => {
  if (hold?.input === event.key) stopHold();
});
ack.addEventListener("blur", stopHold);
window.addEventListener("blur", stopHold);

if (token) {
  showAlert()
    .then(() => {
      if (query.get("src") !== "display") return action(query.get("src") === "ack" ? "ack" : "seen");
    })
    .catch(error => { status.textContent = error.message; });
} else {
  pairingFromUrl();
  pair.hidden = false;
}
