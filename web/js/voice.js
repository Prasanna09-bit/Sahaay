import { speak } from "./tts.js";

const recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
const locales = { en: "en-IN", hi: "hi-IN", kn: "kn-IN" };
const affirmative = /^(yes|haan|han|houdu|haudu|sari|हाँ|हां|ಹೌದು|ಸರಿ)$/u;
const negative = /^(no|nahi|nahin|illa|alla|नहीं|नही|ಇಲ್ಲ|ಅಲ್ಲ)$/u;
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
    ["emergencyIntent", /^(?:ಸಹಾಯ ಮಾಡಿ|ನನಗೆ (?:ತುರ್ತು )?ಸಹಾಯ ಬೇಕು|ನನ್ನ ಸಹಾಯಕ್ಕೆ ಬನ್ನಿ)$/u],
  ],
};

export function createVoice({ language, translate, update, submit }) {
  let state = "OFF";
  let session = 0;
  let mic;
  let wake;
  let restart;
  let confirmation;
  let intent;
  let delay = 250;

  function transition(next, status, values) {
    if (state !== next) console.info(new Date().toISOString(), "Voice", state, "→", next);
    state = next;
    update(next, status, values);
  }

  function stop(status = "notArmed") {
    session++;
    clearTimeout(restart);
    clearTimeout(confirmation);
    confirmation = undefined;
    const running = mic;
    mic = undefined;
    running?.abort();
    if (state === "HEARD") globalThis.speechSynthesis?.cancel();
    const lock = wake;
    wake = undefined;
    if (lock && !lock.released) void lock.release().catch(() => {});
    intent = undefined;
    transition("OFF", status);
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

  async function start() {
    if (state !== "OFF") return;
    if (!recognition || !navigator.mediaDevices?.getUserMedia) {
      stop("voiceUnavailable");
      return;
    }
    const generation = ++session;
    transition("ARMING", "voiceStarting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
    } catch {
      if (generation === session) stop("voicePermission");
      return;
    }
    if (generation !== session) return;
    if (document.hidden) {
      recover();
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
    transition("ARMED", "voiceStarting");
    listen();
  }

  function listen() {
    if ((state !== "ARMED" && state !== "CONFIRM") || document.hidden || mic) return;
    const instance = new recognition();
    mic = instance;
    const startedAt = performance.now();
    instance.lang = locales[language()];
    instance.continuous = false;
    instance.interimResults = false;
    instance.onstart = () => {
      if (mic !== instance) return;
      if (state === "CONFIRM" && confirmation === undefined) {
        confirmation = setTimeout(finish, 8000);
      }
      update(state, state === "CONFIRM" ? "voiceConfirm" : "voiceListening");
    };
    instance.onresult = ({ results, resultIndex }) => {
      if (mic !== instance || !results[resultIndex]?.isFinal) return;
      const transcript = results[resultIndex][0].transcript.toLowerCase()
        .replace(/[.!?,।]+$/u, "").trim().replace(/\s+/gu, " ");
      if (state === "CONFIRM") {
        if (affirmative.test(transcript)) finish();
        else void repeat(negative.test(transcript));
        return;
      }
      const match = phrases[language()].find(([, pattern]) => pattern.test(transcript));
      if (match) {
        intent = translate(match[0]);
        void readBack();
      }
    };
    instance.onerror = ({ error }) => {
      if (mic !== instance) return;
      if (["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported", "network"].includes(error)) {
        stop(error === "not-allowed" ? "voicePermission" : "voiceUnavailable");
      }
    };
    instance.onend = () => {
      if (mic !== instance) return;
      mic = undefined;
      if (state === "ARMED") update(state, "voiceStarting");
      schedule(performance.now() - startedAt);
    };
    try {
      instance.start();
    } catch {
      mic = undefined;
      schedule(0);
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
    if (!running) return Promise.resolve();
    mic = undefined;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Microphone did not stop")), 2000);
      running.onend = () => {
        clearTimeout(timeout);
        resolve();
      };
      running.abort();
    });
  }

  async function prompt(key, values, next) {
    const generation = session;
    transition("HEARD", key === "voiceReadback" ? "voiceReadbackStatus" : key, values);
    try {
      await abortListening();
      if (generation !== session) return;
      await speak(translate(key, values), locales[language()]);
    } catch {
      if (generation === session) stop("voiceSpeechFailed");
      return;
    }
    if (generation !== session) return;
    // Keep the microphone closed briefly after the spoken prompt.
    restart = setTimeout(() => {
      if (generation === session) next();
    }, 350);
  }

  function readBack() {
    return prompt("voiceReadback", { intent }, () => {
      transition("CONFIRM", "voiceConfirm");
      listen();
    });
  }

  function repeat(declined) {
    intent = undefined;
    return prompt(declined ? "voiceDeclined" : "voiceRepeat", {}, arm);
  }

  function finish() {
    if (state !== "CONFIRM" || !intent) return;
    const confirmed = intent;
    stop();
    void submit(confirmed);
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
    if (document.hidden && state !== "OFF") recover();
    else if (!document.hidden && resume && navigator.onLine !== false) recover();
  });

  return {
    start() {
      resume = false;
      return start();
    },
    stop(status) {
      resume = false;
      stop(status);
    },
  };
}
