import * as NodeCrypto from "node:crypto";
export const CHUNK = 16 * 1024;
export const WINDOW = 256 * 1024;
export class Budget {
  constructor(maxStreams = 4, maxBytes = maxStreams * 2 * WINDOW) {
    this.maxBytes = maxBytes;
    this.reserved = 0;
    this.maxStreams = maxStreams;
    this.active = 0;
    this.peak = 0;
  }
  acquire(bytes) {
    if (this.reserved + bytes > this.maxBytes) throw Error("stream cap");
    if (this.active >= this.maxStreams) throw Error("stream cap");
    this.reserved += bytes;
    this.active++;
    this.peak = Math.max(this.peak, this.active);
  }
  release(bytes) {
    this.active--;
    this.reserved -= bytes;
  }
}

// Each direction has a fixed number of frame slots. The receiver returns slots
// only after its local writes complete, batching acknowledgments for up to 2 ms.
export function attach({
  budget,
  token,
  initiate = false,
  connect,
  pendingSocket,
  window = WINDOW,
  deadlineMs = 8000,
}) {
  if (!Number.isInteger(window) || window < CHUNK || window > WINDOW || window % CHUNK)
    throw Error("invalid window");
  const slots = window / CHUNK;
  try {
    budget.acquire(2 * window);
  } catch (error) {
    pendingSocket?.destroy();
    throw error;
  }
  const inFlight = [];
  let debt = 0;
  let ackTimer;
  let writes = 0;
  let written = 0;
  let phase = "handshake";
  let channel;
  let socket;
  let sending = 0;

  let ended = false;
  let remoteEnded = false;
  let socketClosed = false;
  let timer;
  let writeTimer;
  const aborter = new AbortController();
  const stats = { bytes: 0, peakOutstanding: 0, reason: null };
  const ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  const closed = Promise.withResolvers();
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(() => close("progress timeout"), deadlineMs);
  }
  function close(reason) {
    if (phase === "closed") return;
    phase = "closed";
    clearTimeout(timer);
    clearTimeout(writeTimer);
    clearTimeout(ackTimer);
    aborter.abort();
    stats.reason = reason;
    ready.reject(Error(reason));
    // A cut stream must reach the local app as a reset, not a clean FIN, or a
    // protocol without its own length framing reads truncated data as complete.
    const local = socket ?? pendingSocket;
    if (reason === "both streams ended") local?.destroy();
    else local?.resetAndDestroy();
    budget.release(2 * window);
    try {
      channel?.close(4000, "stream closed");
    } finally {
      closed.resolve(reason);
    }
  }
  function send(data) {
    channel.send(data).catch(() => close("send failed"));
  }
  function pump() {
    if (phase !== "ready" || ended) return;
    while (inFlight.length < slots && socket.readableLength) {
      const chunk = socket.read(Math.min(socket.readableLength, CHUNK));
      if (!chunk) break;
      if (!inFlight.length) arm();
      inFlight.push(chunk.length);
      sending += chunk.length;
      stats.peakOutstanding = Math.max(stats.peakOutstanding, sending);
      stats.bytes += chunk.length;
      send(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.length));
    }
  }
  function finishIfDrained() {
    if (socketClosed && ended && remoteEnded && !sending && !writes && !written)
      close("both streams ended");
  }
  function acknowledge() {
    clearTimeout(ackTimer);
    ackTimer = undefined;
    if (phase !== "ready" || !written) return;
    send("ack:" + written);
    debt -= written;
    written = 0;
    finishIfDrained();
  }
  function armWrite() {
    clearTimeout(writeTimer);
    if (writes) writeTimer = setTimeout(() => close("write timeout"), deadlineMs);
  }
  function watchSocket(s) {
    socket = s;
    socket.on("error", () => close("socket error"));
    socket.on("readable", pump);
    socket.on("end", () => {
      ended = true;
      if (phase === "ready") send("fin");
    });
    socket.on("close", () => {
      socketClosed = true;
      if (!(ended && remoteEnded)) close("socket closed");
      else {
        acknowledge();
        finishIfDrained();
      }
    });
  }
  function accept() {
    clearTimeout(timer);
    phase = "ready";
    ready.resolve();
    if (ended) send("fin");
    else pump();
  }
  async function message(data) {
    if (phase === "closed") return;
    try {
      if (phase === "admit" && !initiate) {
        if (
          typeof data !== "string" ||
          Buffer.byteLength(data) !== token.length ||
          !NodeCrypto.timingSafeEqual(Buffer.from(data), token)
        )
          throw Error("admission denied");
        phase = "connecting";
        const s = socket ?? (await connect(aborter.signal));
        if (phase === "closed") {
          s.destroy();
          return;
        }
        if (!socket) watchSocket(s);
        phase = "await-start";
        send("ready");
        return;
      }
      if (phase === "admit" && initiate && data === "ready") {
        phase = "connecting";
        const s = socket ?? (await connect(aborter.signal));
        if (phase === "closed") {
          s.destroy();
          return;
        }
        if (!socket) watchSocket(s);
        send("start");
        accept();
        return;
      }
      if (phase === "await-start" && !initiate && data === "start") {
        accept();
        return;
      }
      if (phase !== "ready") throw Error("unexpected before readiness");
      if (typeof data === "string" && /^ack:([1-9]|1[0-6])$/.test(data)) {
        const count = Number(data.slice(4));
        if (count > inFlight.length) throw Error("excess credit");
        for (const size of inFlight.splice(0, count)) sending -= size;
        clearTimeout(timer);
        if (inFlight.length) arm();
        finishIfDrained();
        pump();
      } else if (data === "fin" && !remoteEnded) {
        remoteEnded = true;
        socket.end();
      } else if (
        data instanceof ArrayBuffer &&
        data.byteLength > 0 &&
        data.byteLength <= CHUNK &&
        !remoteEnded &&
        debt < slots
      ) {
        debt++;
        writes++;
        if (writes === 1) armWrite();
        socket.write(Buffer.from(data), (err) => {
          if (phase !== "ready") return;
          writes--;
          armWrite();
          if (err) {
            close("write failed");
            return;
          }
          written++;
          if (written >= Math.min(slots, 4)) acknowledge();
          else ackTimer ??= setTimeout(acknowledge, 2);
        });
      } else throw Error("invalid frame");
    } catch (error) {
      close(error.message);
    }
  }
  if (pendingSocket) watchSocket(pendingSocket);
  arm();
  return {
    message,
    close,
    ready: ready.promise,
    closed: closed.promise,
    stats,
    start(secure) {
      if (phase === "closed") {
        secure.close(4000, "expired");
        return;
      }
      channel = secure;
      if (!channel.isOpen() || channel.securityMode() !== "protected") {
        close("unprotected");
        return;
      }
      phase = "admit";
      if (initiate) send(token.toString());
    },
  };
}
