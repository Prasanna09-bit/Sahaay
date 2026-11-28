const terminal = new Set(["CANCELLED", "RESOLVED"]);

export function watchReceipts(alertId, elderId, { receipt, handoff, connection }) {
  const rows = new Map();
  let cursor = 0;
  let socket;
  let retry;
  let stopped = false;
  let delay = 500;

  function accept(row) {
    if (row.alert_id !== alertId || !Number.isSafeInteger(row.seq) || row.seq <= cursor) return;
    rows.set(row.seq, row);
    while (rows.has(cursor + 1)) {
      cursor++;
      const next = rows.get(cursor);
      rows.delete(cursor);
      receipt(next);
      if (terminal.has(next.state)) {
        stopped = true;
        clearTimeout(retry);
        socket.close();
        break;
      }
    }
  }

  function connect() {
    const url = new URL("/ws/elder/" + encodeURIComponent(elderId), location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("alert_id", alertId);
    // Replay the most recent row to recover its telephone frame after a disconnect.
    url.searchParams.set("since", Math.max(0, cursor - 1));
    socket = new WebSocket(url);
    socket.addEventListener("open", () => {
      connection(true);
    });
    socket.addEventListener("message", ({ data }) => {
      let frame;
      try {
        frame = JSON.parse(data);
      } catch {
        return;
      }
      if (!frame || frame.alert_id !== alertId) return;
      delay = 500;
      if (frame.type === "receipt") accept(frame);
      if (frame.type === "state" && frame.state === "UNREACHABLE" &&
          frame.seq === cursor && /^tel:\+?[\d(). -]+$/.test(frame.tel)) {
        handoff(frame.tel);
      }
    });
    socket.addEventListener("close", () => {
      if (stopped) return;
      connection(false);
      recover();
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 8000);
    });
  }

  async function recover() {
    try {
      const response = await fetch(
        "/api/alerts/" + encodeURIComponent(alertId) + "/receipt?since=" + cursor,
        { cache: "no-store" },
      );
      if (response.ok && !stopped) {
        const history = await response.json();
        for (const row of history) {
          if (stopped) break;
          accept(row);
        }
      }
    } catch {
      // The socket will replay any missing receipts when the network returns.
    }
  }

  connect();
}
