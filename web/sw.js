const translations = {
  en: ["needs help", "Seen", "On my way"],
  hi: ["को मदद चाहिए", "देख लिया", "मैं आ रहा हूँ"],
  kn: ["ಅವರಿಗೆ ಸಹಾಯ ಬೇಕು", "ನೋಡಿದೆ", "ಬರುತ್ತಿದ್ದೇನೆ"],
};

self.addEventListener("push", event => {
  if (!event.data) return;
  const alert = event.data.json();
  const [help, seen, ack] = translations[alert.lang] || translations.en;
  event.waitUntil(self.registration.showNotification(`${alert.elder_name} ${help}`, {
    body: alert.intent,
    tag: alert.tag,
    renotify: alert.renotify,
    requireInteraction: alert.requireInteraction,
    vibrate: alert.vibrate,
    data: { url: alert.url, alertId: alert.alert_id },
    actions: [{ action: "seen", title: seen }, { action: "ack", title: ack }],
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = new URL(event.notification.data.url, self.location.origin);
    if (url.origin !== self.location.origin) return;
    if (event.action === "ack") {
      url.searchParams.set("src", "ack");
      const id = encodeURIComponent(event.notification.data.alertId);
      try {
        const response = await fetch(`/api/alerts/${id}/actions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: url.searchParams.get("token"), action: "ack" }),
          signal: AbortSignal.timeout(3000),
        });
        if (response.ok) url.searchParams.set("src", "display");
      } catch {
        // The caregiver page retries the same idempotent ACK when it opens.
      }
    }
    await clients.openWindow(url.href);
  })());
});
