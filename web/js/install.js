(() => {
  const options = document.querySelector(".install-options");
  const button = options.querySelector(".install-button");
  const help = options.querySelector(".install-help");
  const standalone = matchMedia("(display-mode: standalone)");
  let promptEvent;
  let installed = navigator.standalone === true;

  function update() {
    options.hidden = installed || standalone.matches;
    button.hidden = !promptEvent;
    help.hidden = Boolean(promptEvent);
  }

  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    promptEvent = event;
    update();
  });
  window.addEventListener("appinstalled", () => {
    installed = true;
    promptEvent = undefined;
    update();
  });
  standalone.addEventListener?.("change", update);

  button.addEventListener("click", async () => {
    if (!promptEvent) return;
    const event = promptEvent;
    promptEvent = undefined;
    button.disabled = true;
    try {
      const { outcome } = await event.prompt();
      if (outcome === "accepted") installed = true;
    } catch {
      help.open = true;
    } finally {
      button.disabled = false;
      update();
    }
  });

  if (window.isSecureContext && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  update();
})();
