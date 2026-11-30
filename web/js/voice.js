import { speak } from "./tts.js";

const recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
const locales = { en: "en-IN", hi: "hi-IN", kn: "kn-IN" };
const affirmative = /^(?:yes|haan|han|houdu|haudu|sari|हाँ|हां|ಹೌದು(?:[, ]+(?:ಸರಿ|ಕಳುಹಿಸಿ))?|ಸರಿ|ಕಳುಹಿಸಿ)$/u;
const negative = /^(?:no|nahi|nahin|illa|alla|नहीं|नही|ಇಲ್ಲ(?:[, ]+ಬೇಡ)?|ಅಲ್ಲ|ಬೇಡ|ಕಳುಹಿಸಬೇಡಿ)$/u;
const maxIntentLength = 240;
const speechPauseMs = 900;
const phrases = {
  en: [
    ["fallIntent", /^(?:please )?i (?:fell(?: down)?|have fallen)(?: please help(?: me)?)?$/u],
    ["emergencyIntent", /^(?:please )?(?:help me|i need (?:emergency )?help|(?:get|send|call for) help)(?: please)?$/u],
  ],
  hi: [
    ["fallIntent", /^(?:मैं गिर (?:गया|गई)(?: हूँ| हूं)?|मैं गिर पड़ा हूँ|मैं गिर पड़ी हूँ)$/u],
    ["emergencyIntent", /^(?:मदद करो|मेरी मदद करो|मेरी मदद करें|मुझे (?:तुरंत )?मदद चाहिए)$/u],
  ],
  kn: [
    ["fallIntent", /^(?:ನಾನು ಬಿದ್ದೆ|ನಾನು ಬಿದ್ದಿದ್ದೇನೆ|ನಾನು ಕೆಳಗೆ ಬಿದ್ದೆ)$/u],
    ["emergencyIntent", /^(?:ದಯವಿಟ್ಟು )?(?:(?:ನನಗೆ )?(?:ತುರ್ತು )?ಸಹಾಯ (?:ಮಾಡಿ|ಮಾಡ್ರಿ|ಬೇಕು|ಬೇಕಿದೆ)|ನನ್ನ ಸಹಾಯಕ್ಕೆ ಬನ್ನಿ|(?:ನನ್ನನ್ನು )?ಕಾಪಾಡಿ)$/u],
  ],
};
const detailedFalls = {
  en: /^(?:please )?i (?:fell|have fallen)(?:[,;:.]?\s+)(?!in love\b)(?:(?:down|in|on|at|near|by|inside|outside|off|while|when|because|over|from)\s+\S|(?:and\s+)?(?:i\s+)?(?:can(?:not|['’]t)|couldn['’]t|hurt|injured|need)\s+\S|(?:today|yesterday|this morning|last night|just now)\b)/u,
  hi: /^मैं (?:[\p{L}\p{M} ]+ (?:में|पर) )?गिर (?:गया|गई|पड़ा|पड़ी)(?: हूँ| हूं)?(?=$|[\s,।])/u,
  kn: /^(?:ನಾನು )?(?:(?:ಕೆಳಗೆ|ಒಳಗೆ|ಹೊರಗೆ|[\p{L}\p{M} ]+ಲ್ಲಿ) )?(?:ಬಿದ್ದೆ(?:ನು)?|ಬಿದ್ದೇನೆ|ಬಿದ್ದಿದ್ದೇನೆ|ಬಿದ್ದಿದ್ದೀನಿ|ಬಿದ್ದಿದೀನಿ|ಬಿದ್ದು ?ಬಿಟ್ಟೆ|ಬಿದ್ದು ?ಬಿಟ್ಟಿದ್ದೇನೆ)(?=$|[\s,.;:!?।])/u,
};

function normalizeSpeech(text) {
  return text.normalize("NFC").replace(/[\u200c\u200d]/gu, "").trim().toLowerCase()
    .replace(/[.!?,।]+$/u, "").trim().replace(/\s+/gu, " ");
}

function addFragment(parts, fragment) {
  const current = normalizeSpeech(fragment);
  if (!current) return false;

  const assembled = normalizeSpeech(parts.join(" "));
  if (assembled === current || assembled.startsWith(current + " ")) return false;
  if (assembled && current.startsWith(assembled + " ")) {
    parts.splice(0, parts.length, fragment);
    return true;
  }
  const previous = normalizeSpeech(parts.at(-1) ?? "");
  if (previous === current || previous.startsWith(current + " ")) return false;
  if (previous && current.startsWith(previous + " ")) {
    parts[parts.length - 1] = fragment;
  } else {
    parts.push(fragment);
  }
  return true;
}

export function createVoice({ language, translate, update, submit, draft }) {
  let state = "OFF";
  let session = 0;
  let mic;
  let wake;
  let restart;
  let confirmation;
  let intent;
  let spokenReadBack = false;
  let unrecognized = false;
  let delay = 250;
  let closingMic;
  let playback;
  const announcements = [];

  function playSpeech(text, lang) {
    playback = speak(text, locales[lang]).finally(() => {
      playback = undefined;
      announceWhenIdle();
    });
    return playback;
  }

  function announceWhenIdle() {
    if (state !== "OFF" || closingMic || playback || document.hidden || !announcements.length) return;
    const { text, lang } = announcements.shift();
    void playSpeech(text, lang).catch(() => {});
  }

  function confirmationStatus() {
    if (!spokenReadBack) return "voiceConfirmWithoutAudio";
    return intent.message === intent.fallback ? "voiceConfirm" : "voiceConfirmDetails";
  }

  function transition(next, status, values) {
    if (state !== next) console.info(new Date().toISOString(), "Voice", state, "→", next);
    state = next;
    update(next, status, values);
  }

  function stop(status = "notArmed") {
    session++;
    void abortListening().catch(() => {});
    if (state === "HEARD") globalThis.speechSynthesis?.cancel();
    const lock = wake;
    wake = undefined;
    if (lock && !lock.released) void lock.release().catch(() => {});
    intent = undefined;
    transition("OFF", status);
    announceWhenIdle();
  }

  async function acquire(generation) {
    if (!navigator.wakeLock) return;
    const lock = await navigator.wakeLock.request("screen");
    if (generation !== session) {
      await lock.release();
      return;
    }
    wake = lock;
    lock.addEventListener("release", () => {
      if (wake !== lock || generation !== session) return;
      recover();
    });
  }

  async function start(dictating = false) {
    if (state !== "OFF") return;
    if (!recognition || !navigator.mediaDevices?.getUserMedia) {
      stop(dictating ? "dictationUnavailable" : "voiceUnavailable");
      return;
    }
    const generation = ++session;
    transition(dictating ? "DICTATING" : "ARMING", dictating ? "dictationStarting" : "voiceStarting");
    if (closingMic) await closingMic.catch(() => {});
    if (playback) await playback.catch(() => {});
    if (generation !== session) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
    } catch {
      if (generation === session) stop(dictating ? "dictationPermission" : "voicePermission");
      return;
    }
    if (generation !== session) return;
    if (document.hidden) {
      if (dictating) stop("dictationStopped");
      else recover();
      return;
    }
    if (dictating) {
      listen();
      return;
    }
    try {
      await acquire(generation);
    } catch {
      if (generation === session) stop("voiceWakeFailed");
      return;
    }
    if (generation === session) arm();
  }

  function arm() {
    delay = 250;
    unrecognized = false;
    transition("ARMED", "voiceStarting");
    listen();
  }

  function recognizeRequest(speech) {
    const message = speech.trim().replace(/\s+/gu, " ");
    if (!message) return;
    const transcript = normalizeSpeech(message);
    const lang = language();
    const match = phrases[lang].find(([, pattern]) => pattern.test(transcript));
    const detailed = !match && detailedFalls[lang].test(transcript);
    if (!match && !detailed) {
      unrecognized = true;
      update(state, "voiceUnrecognized", { heard: Array.from(message).slice(0, 100).join("") });
      return;
    }
    const fallback = translate(match?.[0] ?? "fallIntent");
    intent = {
      message: detailed && Array.from(message).length <= maxIntentLength ? message : fallback,
      fallback,
    };
    void readBack();
  }

  function listen() {
    if (!["ARMED", "CONFIRM", "DICTATING"].includes(state) || document.hidden || mic) return;
    const instance = new recognition();
    mic = instance;
    const startedAt = performance.now();
    const dictating = state === "DICTATING";
    const capturingRequest = state === "ARMED" || dictating;
    const parts = [];
    let settle;
    function finishCapture() {
      clearTimeout(settle);
      if (state === "DICTATING") {
        const wording = parts.join(" ").trim().replace(/\s+/gu, " ");
        stop(wording ? draft(wording) : "dictationNoMatch");
        return;
      }
      if (state === "ARMED" && parts.length) recognizeRequest(parts.splice(0).join(" "));
    }
    instance.lang = locales[language()];
    instance.continuous = capturingRequest;
    instance.interimResults = capturingRequest;
    instance.onstart = () => {
      if (mic !== instance) return;
      if (dictating) {
        update(state, "dictationListening");
        restart = setTimeout(endDictation, 20000);
      } else if (capturingRequest) {
        if (!unrecognized) update(state, "voiceListening");
      } else {
        if (confirmation === undefined) {
          confirmation = setTimeout(() => {
            if (spokenReadBack) finish(false);
            else stop("voiceConfirmExpired");
          }, spokenReadBack ? 8000 : 15000);
        }
        update(state, confirmationStatus(), { intent: intent.message });
      }
    };
    instance.onresult = ({ results, resultIndex }) => {
      if (mic !== instance) return;
      if (capturingRequest) {
        let changed = false;
        for (let i = resultIndex; i < results.length && results[i].isFinal; i++) {
          if (addFragment(parts, results[i][0].transcript)) changed = true;
        }
        const last = results[results.length - 1];
        const stillSpeaking = last && !last.isFinal && !!last[0].transcript.trim();
        if (parts.length && (changed || stillSpeaking)) {
          // Chrome can finalize the start of a sentence while the elder is still speaking.
          clearTimeout(settle);
          settle = setTimeout(() => {
            if (mic === instance) finishCapture();
          }, stillSpeaking ? 2 * speechPauseMs : speechPauseMs);
        }
        return;
      }
      if (!results[resultIndex]?.isFinal) return;
      const answer = normalizeSpeech(results[resultIndex][0].transcript);
      if (affirmative.test(answer)) finish(true);
      else void repeat(negative.test(answer));
    };
    instance.onnomatch = () => {
      if (mic !== instance || !capturingRequest || parts.length) return;
      if (dictating) {
        stop("dictationNoMatch");
        return;
      }
      unrecognized = true;
      update(state, "voiceNoMatch");
    };
    instance.onerror = ({ error }) => {
      if (mic !== instance) return;
      if (dictating) {
        stop(({ "not-allowed": "dictationPermission", "no-speech": "dictationNoMatch" })[error]
          ?? "dictationUnavailable");
        return;
      }
      if (["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported", "network"].includes(error)) {
        stop(error === "not-allowed" ? "voicePermission" : "voiceUnavailable");
      }
    };
    instance.onend = () => {
      if (mic !== instance) return;
      mic = undefined;
      finishCapture();
      if (dictating || state === "HEARD") return;
      if (state === "ARMED" && !unrecognized) update(state, "voiceStarting");
      schedule(performance.now() - startedAt);
    };
    try {
      instance.start();
    } catch {
      mic = undefined;
      if (dictating) stop("dictationUnavailable");
      else schedule(0);
    }
  }

  function endDictation() {
    if (state !== "DICTATING") return;
    if (!mic) {
      stop("dictationStopped");
      return;
    }
    clearTimeout(restart);
    restart = setTimeout(() => stop("dictationStopped"), 2000);
    try {
      mic.stop();
    } catch {
      stop("dictationStopped");
    }
  }

  function schedule(elapsed) {
    delay = elapsed < 400 ? Math.min(delay * 1.6, 4000) : 250;
    clearTimeout(restart);
    restart = setTimeout(listen, delay);
  }

  function abortListening() {
    clearTimeout(restart);
    clearTimeout(confirmation);
    confirmation = undefined;
    const running = mic;
    if (!running) return closingMic ?? Promise.resolve();
    mic = undefined;
    closingMic = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Microphone did not stop")), 2000);
      running.onend = () => {
        clearTimeout(timeout);
        resolve();
      };
      running.abort();
    }).finally(() => {
      closingMic = undefined;
      announceWhenIdle();
    });
    return closingMic;
  }

  async function prompt(key, values, next) {
    const generation = session;
    transition("HEARD", values.intent ? "voiceReadbackStatus" : key, values);
    try {
      await abortListening();
    } catch {
      if (generation === session) stop("voiceUnavailable");
      return;
    }
    if (generation !== session) return;
    let played = true;
    try {
      await playSpeech(translate(key, values), language());
    } catch {
      played = false;
    }
    if (generation !== session) return;
    // Keep the microphone closed briefly after the spoken prompt.
    restart = setTimeout(() => {
      if (generation === session) next(played);
    }, 350);
  }

  function readBack() {
    const key = intent.message === intent.fallback ? "voiceReadback" : "voiceReadbackDetails";
    return prompt(key, { intent: intent.message }, (played) => {
      spokenReadBack = played;
      transition("CONFIRM", confirmationStatus(), { intent: intent.message });
      listen();
    });
  }

  function repeat(declined) {
    intent = undefined;
    return prompt(declined ? "voiceDeclined" : "voiceRepeat", {}, arm);
  }

  function finish(confirmed) {
    if (state !== "CONFIRM" || !intent) return;
    const message = confirmed ? intent.message : intent.fallback;
    stop();
    void submit(message);
  }

  let resume = false;
  function recover() {
    stop("voicePaused");
    resume = true;
    if (!document.hidden && navigator.onLine !== false) {
      resume = false;
      void start();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state === "DICTATING") stop("dictationStopped");
    else if (document.hidden && state !== "OFF") recover();
    else if (!document.hidden && resume && navigator.onLine !== false) recover();
    else announceWhenIdle();
  });

  return {
    start() {
      resume = false;
      return start();
    },
    dictate() {
      resume = false;
      if (state === "DICTATING") return endDictation();
      if (state !== "OFF") stop();
      return start(true);
    },
    stop(status) {
      resume = false;
      stop(status);
    },
    announce(text, lang) {
      announcements.push({ text, lang });
      announceWhenIdle();
    },
  };
}
