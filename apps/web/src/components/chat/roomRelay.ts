import * as Schema from "effect/Schema";
const Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const SavedLink = Schema.Struct({
  channel: Hex,
  local: Hex,
  remote: Hex,
  host: Schema.Boolean,
  viewer: Schema.Boolean,
  relay: Schema.String,
  stun: Schema.Boolean,
});
export type SavedLink = typeof SavedLink.Type;
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(SavedLink)));
export function savedLinks(key: string) {
  const result = parse(localStorage.getItem("t-infinity.links." + key));
  return result._tag === "Some" ? result.value : [];
}
export function storeLink(key: string, link: SavedLink, forget = false) {
  const next = savedLinks(key).filter(
    (row) => row.channel !== link.channel && (forget || row.remote !== link.remote),
  );
  if (!forget) next.push(link);
  localStorage.setItem("t-infinity.links." + key, JSON.stringify(next));
}
export function relayOrigin(value: string) {
  const url = new URL(value);
  if (
    !["ws:", "wss:"].includes(url.protocol) ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid relay");
  return url.origin;
}
export async function channelFor(invite: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(invite));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Only exchange SDP after both browsers have opted in. Never act on a relay's
// instructions to change a role, a destination, or the pinned DTLS fingerprint.
export function dial(
  link: SavedLink,
  onOffer: (code: string) => void,
  onAnswer: (code: string) => void,
) {
  let socket: WebSocket | undefined;
  let stopped = false;
  let delay = 1000;
  let timer: number | undefined;
  let outgoing = "";
  function send(value: string) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(value);
  }
  function open() {
    if (stopped) return;
    const ws = new WebSocket(
      relayOrigin(link.relay) + "/rooms/" + link.channel + "/" + (link.host ? "host" : "guest"),
    );
    socket = ws;
    ws.onopen = () => send(outgoing || (link.host ? "hello" : "ready"));
    ws.onmessage = ({ data }) => {
      if (stopped || typeof data !== "string" || data.length > 32768) return;
      if (data === "hello" && !link.host) send(outgoing || "ready");
      else if (data === "ready" && link.host) {
        if (outgoing) send(outgoing);
      } else if (data.startsWith("tinfinity5.")) {
        if (link.host) onAnswer(data);
        else onOffer(data);
      }
    };
    ws.onclose = ({ code }) => {
      if (stopped || code === 4001) return;
      timer = window.setTimeout(open, delay);
      delay = Math.min(30000, delay * 2);
    };
  }
  open();
  return {
    signal(code: string) {
      outgoing = code;
      send(code);
    },
    close() {
      stopped = true;
      window.clearTimeout(timer);
      socket?.close();
    },
  };
}
