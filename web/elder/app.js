import { watchReceipts } from "/js/receipt.js";
import { createVoice } from "/js/voice.js";

const main = document.querySelector("main");
const voiceToggle = document.querySelector("#voice-toggle");
const voiceStatus = document.querySelector("#voice-status");
const language = document.querySelector("#language");
const offline = document.querySelector("#offline");
const form = document.querySelector("#help");
const message = document.querySelector("#message");
const emergency = document.querySelector("#emergency");
const send = document.querySelector("#send");
const cancel = document.querySelector("#cancel");
const countdown = document.querySelector("#countdown");
const ring = countdown.querySelector(".countdown-ring");
const seconds = countdown.lastElementChild;
const status = document.querySelector("#status");
const history = document.querySelector("#history");
const copy = {};
const labels = new Map();
const elderId = new URLSearchParams(location.search).get("elder_id") || "elder-1";
let active;
let interval;
let busy = false;
let voiceState = "OFF";

const voice = createVoice({
  language: () => language.value,
  translate,
  submit: createAlert,
  update(state, key, values) {
    voiceState = state;
    label(voiceToggle, state === "OFF" ? "voiceArm" : "voiceDisarm");
    label(voiceStatus, key, values);
    renderControls();
  },
});

function translate(key, values = {}) {
  return copy[language.value][key]?.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? "");
}

function label(node, key, values) {
  labels.set(node, { key, values });
  node.textContent = translate(key, values);
}

function updateLanguage() {
  document.documentElement.lang = language.value;
  for (const node of main.querySelectorAll("[data-copy]")) {
    node.textContent = translate(node.dataset.copy);
  }
  for (const [node, { key, values }] of labels) label(node, key, values);
  for (const time of history.querySelectorAll("time")) formatTime(time);
  renderControls();
}

function formatTime(time) {
  time.textContent = new Date(time.dateTime).toLocaleTimeString(language.value);
}

function remaining() {
  return active?.deadline ? Math.max(0, (active.deadline - performance.now()) / 1000) : 0;
}

function renderControls() {
  const left = remaining();
  const unavailable = busy || navigator.onLine === false;
  offline.hidden = navigator.onLine !== false;
  emergency.disabled = send.disabled = unavailable || left > 0;
  cancel.disabled = unavailable || left <= 0;
  voiceToggle.disabled = voiceState === "OFF" && (unavailable || left > 0);
  countdown.hidden = left <= 0;
  if (left > 0) {
    ring.style.setProperty("--remaining", (left / 5 * 100) + "%");
    const copy = translate("seconds", { n: Math.ceil(left) });
    seconds.textContent = copy;
  } else {
    clearInterval(interval);
  }
}

function showAlert(alert) {
  const article = document.createElement("article");
  const heading = document.createElement("h3");
  heading.textContent = alert.intent;
  heading.lang = alert.lang;
  const list = document.createElement("ol");
  const interrupted = document.createElement("p");
  interrupted.hidden = true;
  label(interrupted, "reconnecting");
  const dial = document.createElement("a");
  dial.className = "dial";
  dial.hidden = true;
  label(dial, "dial");
  article.append(heading, interrupted, list, dial);
  history.append(article);

  watchReceipts(alert.id, elderId, {
    receipt(row) {
      interrupted.hidden = true;
      const text = translate(row.state);
      if (!text) return;
      const entry = document.createElement("li");
      const description = document.createElement("span");
      const time = document.createElement("time");
      label(description, row.state);
      time.dateTime = row.ts;
      formatTime(time);
      entry.append(description, " · ", time);
      list.append(entry);
      if (row.state === "ACK") voice.announce(copy[alert.lang].ACK, alert.lang);
      if (active?.id === alert.id && ["CANCELLED", "RESOLVED", "ACK", "UNREACHABLE"].includes(row.state)) {
        active.deadline = 0;
        renderControls();
      }
      if (row.state === "CANCELLED" || row.state === "RESOLVED") dial.hidden = true;
    },
    handoff(url) {
      interrupted.hidden = true;
      dial.href = url;
      dial.hidden = false;
    },
    connection(connected) {
      interrupted.hidden = connected || !dial.hidden;
    },
  });
}

async function createAlert(intent) {
  if (!intent || busy || remaining() > 0 || navigator.onLine === false) return;
  if (voiceState !== "OFF") voice.stop();
  busy = true;
  const lang = language.value;
  label(status, "sending");
  renderControls();
  try {
    const response = await fetch("/api/alerts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ elder_id: elderId, intent, lang }),
    });
    if (!response.ok) {
      label(status, "sendRejected");
      return;
    }
    const alert = await response.json();
    active = { id: alert.id, token: alert.token, deadline: performance.now() + 5000 };
    showAlert(alert);
    if (message.value.trim() === intent) message.value = "";
    interval = setInterval(renderControls, 100);
    label(status, "received");
  } catch {
    label(status, "sendUnknown");
  } finally {
    busy = false;
    renderControls();
  }
}

async function cancelAlert() {
  if (busy || remaining() <= 0 || navigator.onLine === false) return;
  const alert = active;
  busy = true;
  label(status, "cancelling");
  renderControls();
  try {
    const response = await fetch("/api/alerts/" + encodeURIComponent(alert.id) + "/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel", token: alert.token }),
    });
    if (!response.ok) throw new Error("Cancel request rejected");
    const result = await response.json();
    alert.deadline = 0;
    label(status, result.state === "CANCELLED" ? "cancelReceived" : "cancelUnavailable");
  } catch {
    label(status, "cancelUnknown");
  } finally {
    busy = false;
    renderControls();
  }
}

try {
  await Promise.all(["en", "hi", "kn"].map(async (lang) => {
    const response = await fetch("/i18n/" + lang + ".json");
    if (!response.ok) throw new Error("Unable to load translations");
    copy[lang] = await response.json();
  }));
  language.addEventListener("change", () => {
    voice.stop();
    updateLanguage();
  });
  voiceToggle.addEventListener("click", () => {
    if (voiceState === "OFF") void voice.start();
    else voice.stop();
  });
  emergency.addEventListener("click", () => createAlert(translate("emergencyIntent")));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (message.value.trim()) createAlert(message.value.trim());
    else {
      label(status, "messageRequired");
      message.focus();
    }
  });
  cancel.addEventListener("click", cancelAlert);
  window.addEventListener("offline", () => voice.stop());
  window.addEventListener("online", renderControls);
  document.addEventListener("visibilitychange", renderControls);
  voice.stop();
  updateLanguage();
  main.hidden = false;
} catch {
  document.querySelector("#boot-error").hidden = false;
}
