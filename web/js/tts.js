function normalizeLocale(locale) {
  return locale.replaceAll("_", "-").toLowerCase();
}

export function speak(text, lang) {
  return new Promise((resolve, reject) => {
    if (!globalThis.speechSynthesis || !globalThis.SpeechSynthesisUtterance) {
      reject(new Error("Speech synthesis is unavailable"));
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = lang;
    utterance.rate = 0.9;
    const voices = speechSynthesis.getVoices();
    const locale = normalizeLocale(lang);
    const language = locale.split("-")[0];
    const voice = voices.find((item) => normalizeLocale(item.lang) === locale) ??
      voices.find((item) => normalizeLocale(item.lang).split("-")[0] === language);
    if (voice) utterance.voice = voice;
    else if (voices.length && lang !== "en-IN") {
      reject(new Error("No matching speech synthesis voice"));
      return;
    }
    const timeout = setTimeout(() => {
      speechSynthesis.cancel();
      reject(new Error("Speech synthesis timed out"));
    }, Math.max(12000, Array.from(text).length * 125));
    utterance.onend = () => {
      clearTimeout(timeout);
      resolve();
    };
    utterance.onerror = () => {
      clearTimeout(timeout);
      reject(new Error("Speech synthesis failed"));
    };
    speechSynthesis.speak(utterance);
  });
}
