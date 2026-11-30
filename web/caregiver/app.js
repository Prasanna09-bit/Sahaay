const query = new URLSearchParams(location.search);
const pair = document.querySelector("#pair");
const form = document.querySelector("#pair-form");
const dashboard = document.querySelector("#dashboard");
const signOut = document.querySelector("#sign-out");
const accountActions = document.querySelector("#account-actions");
const language = document.querySelector("#language");
const languageButtons = document.querySelectorAll("[data-language]");
const nightMode = document.querySelector("#night-mode");
const nightModeState = document.querySelector("#night-mode-state");
const translations = {};
const copyValues = new WeakMap();
const enableNotifications = document.querySelector("#enable-notifications");
const notificationStatus = document.querySelector("#notification-status");
const fallbackButton = document.querySelector("#fallback");
const fallbackStatus = document.querySelector("#fallback-status");
const alertCard = document.querySelector("#alert");
const status = document.querySelector("#status");
const ack = document.querySelector("#ack");
const hint = document.querySelector("#hold-hint");
const call = document.querySelector("#call");
const holdDuration = 800;
const token = query.get("token");
let current;
let hold;
let fallback;
let refreshTimer;
let refreshing = false;
let dashboardSnapshot = "";
let dashboardGeneration = 0;

function translate(key, values = {}) {
  const copy = translations[document.documentElement.lang] || translations.en;
  return (copy?.caregiver?.[key] ?? copy?.[key])?.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? "");
}

function setCopy(node, key, values) {
  node.dataset.copy = key;
  copyValues.set(node, values);
  const text = translate(key, values);
  if (text !== undefined && node.textContent !== text) node.textContent = text;
}

function showStatus(key = "") {
  if (key) setCopy(status, key);
  else {
    delete status.dataset.copy;
    status.textContent = "";
  }
}

function formatTime(time) {
  time.textContent = new Date(time.dateTime).toLocaleString(document.documentElement.lang);
}

function setNightMode(enabled) {
  document.documentElement.dataset.theme = enabled ? "night" : "day";
  nightMode.setAttribute("aria-pressed", String(enabled));
  setCopy(nightModeState, enabled ? "nightModeOn" : "nightModeOff");
}

function setupNightMode() {
  let saved;
  try { saved = localStorage.getItem("sahaay.display-theme"); } catch {}
  setNightMode(saved === "night" || (saved !== "day" && matchMedia("(prefers-color-scheme: dark)").matches));
  nightMode.addEventListener("click", () => {
    const enabled = nightMode.getAttribute("aria-pressed") !== "true";
    setNightMode(enabled);
    try { localStorage.setItem("sahaay.display-theme", enabled ? "night" : "day"); } catch {}
  });
}

async function changeLanguage() {
  const selected = language.value;
  try {
    if (!translations[selected]) {
      const response = await fetch(`/i18n/${selected}.json`);
      if (!response.ok) throw new Error("Unable to load translations");
      translations[selected] = await response.json();
    }
  } catch {
    if (language.value === selected) {
      language.value = document.documentElement.lang;
      showStatus("requestFailed");
    }
    return;
  }
  if (language.value !== selected) return;
  document.documentElement.lang = selected;
  document.title = translate("pageTitle");
  for (const button of languageButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.language === selected));
  }
  for (const node of document.querySelectorAll("[data-copy]")) {
    setCopy(node, node.dataset.copy, copyValues.get(node));
  }
  for (const time of document.querySelectorAll("time")) formatTime(time);
  try { localStorage.setItem("sahaay.caregiver-language", selected); } catch {}
}

async function api(path, body, method = body ? "POST" : "GET") {
  const response = await fetch(path, {
    cache: "no-store", method,
    ...(body && { headers: { "Content-Type": "application/json" },
                 body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const error = new Error("Request failed");
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function credentials() {
  return Object.fromEntries(new FormData(form));
}

function pairingFromUrl() {
  for (const key of ["caregiver_id", "name", "pairing_code"]) {
    if (query.has(key)) form.elements[key].value = query.get(key);
  }
  if (query.has("pairing_code")) history.replaceState(null, "", location.pathname);
}

function applicationKey(value) {
  const padded = value.padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));
}

function showSignIn() {
  dashboardGeneration++;
  clearInterval(refreshTimer);
  refreshTimer = undefined;
  fallback?.close();
  fallback = undefined;
  fallbackButton.disabled = false;
  fallbackStatus.hidden = true;
  dashboardSnapshot = "";
  const returning = !dashboard.hidden;
  dashboard.hidden = accountActions.hidden = true;
  pair.hidden = false;
  if (returning) form.elements.caregiver_id.focus();
}

function alertLink(deliveryToken) {
  const link = new URL("/caregiver/", location.origin);
  link.searchParams.set("token", deliveryToken);
  return link.href;
}

function alertMessage(alert) {
  const box = document.createElement("dl");
  box.className = "message-box";
  const label = document.createElement("dt");
  setCopy(label, "elderMessage");
  const message = document.createElement("dd");
  message.textContent = alert.intent;
  message.lang = alert.lang;
  message.dir = "auto";
  box.append(label, message);
  return box;
}

function renderAlerts(kind, alerts) {
  const container = document.querySelector(`#${kind}-alerts`);
  const focusedLink = container.contains(document.activeElement) ? document.activeElement.href : null;
  const cards = alerts.map(alert => {
    const card = document.createElement("li");
    const name = document.createElement("h3");
    const metadata = document.createElement("p");
    const open = document.createElement("a");
    name.textContent = alert.elder_name;
    metadata.className = "alert-meta";
    const state = document.createElement("span");
    setCopy(state, alert.state);
    const time = document.createElement("time");
    time.dateTime = alert.created_at;
    formatTime(time);
    metadata.append(state, " · ", time);
    open.href = alertLink(alert.token);
    open.className = "button secondary";
    setCopy(open, kind === "active" ? "openAlert" : "viewAlert");
    card.append(name, alertMessage(alert), metadata, open);
    return card;
  });
  container.replaceChildren(...cards);
  if (focusedLink) Array.from(container.querySelectorAll("a")).find(link => link.href === focusedLink)?.focus();
  document.querySelector(`#${kind}-empty`).hidden = cards.length > 0;
}

function pushSupported() {
  return window.isSecureContext && "serviceWorker" in navigator &&
    "PushManager" in window && "Notification" in window;
}

async function refreshDashboard() {
  if (refreshing) return;
  refreshing = true;
  const generation = dashboardGeneration;
  try {
    const data = await api("/api/caregiver/dashboard");
    if (generation !== dashboardGeneration) return;
    const opening = dashboard.hidden;
    pair.hidden = true;
    dashboard.hidden = accountActions.hidden = false;
    if (opening) dashboard.querySelector("h1").focus();
    document.querySelector("#caregiver-name").textContent = `${data.caregiver.name} · ${data.caregiver.id}`;
    const supported = pushSupported();
    const permission = supported ? Notification.permission : "unavailable";
    const registration = permission === "granted" ? await navigator.serviceWorker.getRegistration() : null;
    const subscribed = registration && await registration.pushManager.getSubscription();
    if (generation !== dashboardGeneration) return;
    const ready = data.notifications_enabled && subscribed?.endpoint === data.notification_endpoint;
    const notificationCopy = ready ? "notificationsOn" : ({
      unavailable: "notificationsUnavailable",
      denied: "notificationsDenied",
      granted: "notificationsGranted",
      default: "notificationsOff",
    })[permission];
    setCopy(notificationStatus, notificationCopy);
    enableNotifications.hidden = ready || !supported || permission === "denied";
    const snapshot = JSON.stringify([data.active, data.recent]);
    if (snapshot !== dashboardSnapshot) {
      renderAlerts("active", data.active);
      renderAlerts("recent", data.recent);
      dashboardSnapshot = snapshot;
    }
    if (!refreshTimer) refreshTimer = setInterval(() => {
      if (!document.hidden) void refreshDashboard();
    }, 10000);
  } catch (error) {
    if (generation !== dashboardGeneration) return;
    if (error.status === 401 || dashboard.hidden) showSignIn();
    showStatus(error.status === 401 ? "" : "requestFailed");
  } finally {
    refreshing = false;
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    await api("/api/caregiver/session", credentials());
    form.elements.pairing_code.value = "";
    showStatus();
    await refreshDashboard();
  } catch (error) {
    showStatus(error.status === 401 ? "invalidCredentials" : "requestFailed");
  } finally {
    button.disabled = false;
  }
});

signOut.addEventListener("click", async () => {
  signOut.disabled = true;
  try {
    await api("/api/caregiver/session", undefined, "DELETE");
    showSignIn();
    form.reset();
    form.elements.caregiver_id.focus();
    showStatus("signedOut");
  } catch {
    showStatus("requestFailed");
  } finally {
    signOut.disabled = false;
  }
});

enableNotifications.addEventListener("click", async () => {
  enableNotifications.disabled = true;
  try {
    if (await Notification.requestPermission() !== "granted") {
      await refreshDashboard();
      return;
    }
    await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    const registration = await navigator.serviceWorker.ready;
    const { public_key } = await api("/api/push/vapid");
    const subscription = await registration.pushManager.getSubscription() ||
      await registration.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: applicationKey(public_key),
      });
    await api("/api/push/subscribe", subscription.toJSON());
    showStatus();
    await refreshDashboard();
  } catch (error) {
    if (error.status === 401) showSignIn();
    showStatus("requestFailed");
  } finally {
    enableNotifications.disabled = false;
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !dashboard.hidden) void refreshDashboard();
});
window.addEventListener("focus", () => {
  if (!dashboard.hidden) void refreshDashboard();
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

fallbackButton.addEventListener("click", async () => {
  const generation = dashboardGeneration;
  fallbackButton.disabled = true;
  fallbackStatus.hidden = false;
  let audio;
  try {
    audio = new AudioContext();
    await audio.resume();
  } catch (error) {
    setCopy(fallbackStatus, "audioUnavailable");
    fallbackButton.disabled = false;
    if (audio) void audio.close().catch(() => {});
    return;
  }
  if (generation !== dashboardGeneration) {
    void audio.close().catch(() => {});
    return;
  }
  const url = new URL("/ws/caregiver?session=1", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  fallback = socket;
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.type === "ready") {
      setCopy(fallbackStatus, "audioReady");
      return;
    }
    playSiren(audio);
    const open = document.createElement("a");
    open.href = alertLink(message.token);
    setCopy(open, "openIncoming");
    delete fallbackStatus.dataset.copy;
    fallbackStatus.replaceChildren(open);
    void refreshDashboard();
  };
  socket.onclose = event => {
    void audio.close().catch(() => {});
    if (fallback !== socket) return;
    fallback = undefined;
    fallbackButton.disabled = false;
    setCopy(fallbackStatus, event.code === 1008 ? "audioSignIn" : "audioDisconnected");
    if (event.code === 1008) void refreshDashboard();
  };
});

async function action(kind) {
  await api(`/api/alerts/${current.alert_id}/actions`, { token, action: kind });
  await showAlert();
}

async function showAlert() {
  current = await api(`/api/caregiver/alert?token=${encodeURIComponent(token)}`);
  document.querySelector("#elder").textContent = current.elder_name;
  const message = document.querySelector("#intent");
  message.textContent = current.intent;
  message.lang = current.lang;
  const active = ["SENT", "PUSHED", "SEEN", "ESCALATED"].includes(current.state);
  ack.hidden = hint.hidden = !active;
  call.hidden = !current.elder_phone;
  if (current.elder_phone) {
    call.href = `tel:${current.elder_phone}`;
    setCopy(call, "call", { phone: current.elder_phone });
  }
  alertCard.hidden = false;
  pair.hidden = true;
  const completed = ["ACK", "CANCELLED", "UNREACHABLE", "RESOLVED"].includes(current.state);
  showStatus(completed ? `detail${current.state}` : "");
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
    action("ack").catch(() => showStatus("requestFailed"))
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

async function start() {
  setupNightMode();
  let saved;
  try { saved = localStorage.getItem("sahaay.caregiver-language"); } catch {}
  if (Array.from(language.options).some(option => option.value === saved)) language.value = saved;
  language.addEventListener("change", changeLanguage);
  for (const button of languageButtons) {
    button.addEventListener("click", () => {
      language.value = button.dataset.language;
      void changeLanguage();
    });
  }
  await changeLanguage();
  if (!translations[document.documentElement.lang]) await changeLanguage();
  if (token) {
    try {
      await showAlert();
      if (query.get("src") !== "display") await action(query.get("src") === "ack" ? "ack" : "seen");
    } catch {
      showStatus("alertUnavailable");
    }
  } else {
    pairingFromUrl();
    void refreshDashboard();
  }
}

void start();
