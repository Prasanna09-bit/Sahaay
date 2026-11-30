import { watchReceipts } from "/js/receipt.js";
import { createVoice } from "/js/voice.js";

const main = document.querySelector("main");
const voiceToggle = document.querySelector("#voice-toggle");
const voiceLabel = document.querySelector("#voice-label");
const voiceStatus = document.querySelector("#voice-status");
const voiceRecovery = document.querySelector("#voice-recovery");
const voiceRetry = document.querySelector("#voice-retry");
const currentAlert = document.querySelector("#current-alert");
const currentStatus = document.querySelector("#current-status");
const currentDial = document.querySelector("#current-dial");
const language = document.querySelector("#language");
const languageButtons = document.querySelectorAll("[data-language]");
const nightMode = document.querySelector("#night-mode");
const nightModeState = document.querySelector("#night-mode-state");
const offline = document.querySelector("#offline");
const form = document.querySelector("#help");
const message = document.querySelector("#message");
const dictate = document.querySelector("#dictate");
const dictateLabel = document.querySelector("#dictate-label");
const dictationStatus = document.querySelector("#dictation-status");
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
const recoverableVoice = new Set(["voiceNoMatch", "voiceUnrecognized", "voicePermission", "voiceUnavailable",
  "voiceWakeFailed", "voiceConfirmExpired", "voiceRepeat", "voiceDeclined"]);

const voice = createVoice({
  language: () => language.value,
  translate,
  submit: createAlert,
  draft: appendDraft,
  update(state, key, values) {
    const wasDictating = voiceState === "DICTATING";
    voiceState = state;
    const dictation = state === "DICTATING";
    const armed = state !== "OFF" && !dictation;
    label(voiceLabel, armed ? "voiceDisarm" : "voiceArm");
    voiceToggle.dataset.active = String(armed);
    label(dictateLabel, dictation ? "dictationStop" : "dictationStart");
    if (key.startsWith("dictation")) label(dictationStatus, key);
    else if (wasDictating && !dictation) label(dictationStatus, "dictationStopped");
    if (dictation || key.startsWith("dictation")) {
      label(voiceStatus, "notArmed");
      voiceRecovery.hidden = true;
    } else {
      label(voiceStatus, key, values);
      voiceRecovery.hidden = !recoverableVoice.has(key);
    }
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
  for (const button of languageButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.language === language.value));
  }
  for (const node of main.querySelectorAll("[data-copy]")) {
    node.textContent = translate(node.dataset.copy);
  }
  for (const [node, { key, values }] of labels) label(node, key, values);
  for (const time of history.querySelectorAll("time")) formatTime(time);
  renderControls();
}

function setNightMode(enabled) {
  document.documentElement.dataset.theme = enabled ? "night" : "day";
  nightMode.setAttribute("aria-pressed", String(enabled));
  label(nightModeState, enabled ? "nightModeOn" : "nightModeOff");
}

function setupNightMode() {
  let saved;
  try { saved = localStorage.getItem("sahaay.display-theme"); } catch {}
  const systemPrefersDark = matchMedia("(prefers-color-scheme: dark)").matches;
  setNightMode(saved === "night" || (saved !== "day" && systemPrefersDark));
  nightMode.addEventListener("click", () => {
    const enabled = nightMode.getAttribute("aria-pressed") !== "true";
    setNightMode(enabled);
    try { localStorage.setItem("sahaay.display-theme", enabled ? "night" : "day"); } catch {}
  });
}

function formatTime(time) {
  time.textContent = new Date(time.dateTime).toLocaleTimeString(language.value);
}

function remaining() {
  return active?.deadline ? Math.max(0, (active.deadline - performance.now()) / 1000) : 0;
}

function appendDraft(text) {
  const existing = message.value.trimEnd();
  const draft = existing ? `${existing} ${text}` : text;
  message.value = draft.slice(0, message.maxLength).replace(/[\uD800-\uDBFF]$/u, "");
  return draft.length > message.maxLength ? "dictationFull" : "dictationReady";
}

function renderControls() {
  const left = remaining();
  const unavailable = busy || navigator.onLine === false;
  offline.hidden = navigator.onLine !== false;
  emergency.disabled = unavailable || left > 0;
  send.disabled = emergency.disabled || voiceState === "DICTATING";
  dictate.disabled = voiceState !== "DICTATING" && (emergency.disabled || message.value.length >= message.maxLength);
  cancel.disabled = unavailable || left <= 0;
  cancel.hidden = left <= 0;
  voiceToggle.disabled = voiceState === "OFF" && (unavailable || left > 0);
  voiceRetry.disabled = unavailable || left > 0;
  countdown.hidden = left <= 0;
  if (left > 0) {
    ring.style.setProperty("--remaining", (left / 5 * 100) + "%");
    const copy = translate("seconds", { n: Math.ceil(left) });
    seconds.textContent = copy;
  } else {
    clearInterval(interval);
  }
}

function showCurrentStatus(state) {
  const key = ({
    SENT: "currentWaiting",
    PUSHED: "currentWaiting",
    SEEN: "currentSeen",
    ESCALATED: "currentEscalating",
    UNREACHABLE: "currentUnreachable",
    CANCELLED: "CANCELLED",
    ACK: "ACK",
    RESOLVED: "RESOLVED",
  })[state];
  if (!key) return;
  currentAlert.hidden = false;
  currentAlert.dataset.state = state;
  if (labels.get(currentStatus)?.key !== key) label(currentStatus, key);
  if (state !== "UNREACHABLE") currentDial.hidden = true;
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
      if (active?.id === alert.id) showCurrentStatus(row.state);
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
      if (active?.id === alert.id) {
        currentDial.href = url;
        currentDial.hidden = false;
      }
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
    showCurrentStatus(alert.state ?? "SENT");
    showAlert(alert);
    if (message.value.trim() === intent) message.value = "";
    interval = setInterval(renderControls, 100);
    status.textContent = "";
    labels.delete(status);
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
  for (const button of languageButtons) {
    button.addEventListener("click", () => {
      if (language.value === button.dataset.language) return;
      language.value = button.dataset.language;
      language.dispatchEvent(new Event("change"));
    });
  }
  voiceToggle.addEventListener("click", () => {
    if (voiceState === "DICTATING") voice.stop("dictationStopped");
    if (voiceState === "OFF") void voice.start();
    else voice.stop();
  });
  voiceRetry.addEventListener("click", () => {
    voice.stop();
    voiceToggle.focus();
    void voice.start();
  });
  document.querySelector("#voice-type").addEventListener("click", () => {
    voice.stop();
    message.focus();
  });
  dictate.addEventListener("click", () => void voice.dictate());
  message.addEventListener("input", renderControls);
  emergency.addEventListener("click", () => createAlert(translate("emergencyIntent")));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (voiceState === "DICTATING") return;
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
  setupNightMode();
  voice.stop();
  updateLanguage();
  main.hidden = false;
} catch {
  document.querySelector("#boot-error").hidden = false;
}
