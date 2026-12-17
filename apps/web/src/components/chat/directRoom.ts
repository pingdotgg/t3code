import type { SharedProjectItem } from "@t3tools/contracts";
import { createProjectSync, type SyncState } from "./projectSync";
import { createProjectLink } from "./projectLink";
import { json, type Entry } from "@t3tools/shared/roomEntry";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

const decode = Schema.decodeUnknownOption(json);
const encode = Schema.encodeSync(json);
const prefix = "tinfinity2";
export type DirectState =
  | "preparing"
  | "invite"
  | "answer"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "ended";

function parseCode(code: string, kind: "offer" | "answer") {
  if (code.length > 32768) throw new Error("Oversized code");
  const [version, type, id, data, extra] = code.trim().split(".");
  if (
    version !== prefix ||
    type !== kind ||
    !id ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    !data ||
    extra !== undefined
  )
    throw new Error("Invalid invite");
  const sdp = atob(data);
  if (
    sdp.match(/^m=/gm)?.length !== 1 ||
    !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r?$/m.test(sdp)
  )
    throw new Error("Expected one data channel");
  return { id, sdp };
}

export function directRoom(options: {
  invite?: string;
  stun: boolean;
  syncState?: (state: SyncState) => void;
  status: (state: DirectState, code?: string) => void;
  folder: (root: SharedProjectItem | null) => void;
  receive: (entry: Entry) => void;
}) {
  const offer = options.invite === undefined ? undefined : parseCode(options.invite, "offer");
  const id = offer?.id ?? SecureRandom.uuidV4Unsafe();
  const peer = new RTCPeerConnection({
    iceServers: options.stun ? [{ urls: "stun:stun.l.google.com:19302" }] : [],
  });
  const channel = peer.createDataChannel("room", { negotiated: true, id: 0 });
  const fileChannel = peer.createDataChannel("files", { negotiated: true, id: 2 });
  const sync = createProjectSync(
    peer.createDataChannel("sync", { negotiated: true, id: 4 }),
    (state) => options.syncState?.(state),
  );
  const files = createProjectLink(fileChannel, options.folder);
  let closed = false;
  let recovery: number | undefined;
  let expiry = window.setTimeout(end, 300000);
  let gatherTimer: number | undefined;
  let finishGathering: (() => void) | undefined;
  function close() {
    if (closed) return;
    closed = true;
    window.clearTimeout(recovery);
    window.clearTimeout(expiry);
    finishGathering?.();
    sync.close();
    files.close();
    channel.close();
    peer.close();
  }
  function end() {
    if (closed) return;
    close();
    options.status("ended");
  }
  channel.onclose = end;
  channel.onerror = end;
  peer.onconnectionstatechange = () => {
    if (closed) return;
    if (peer.connectionState === "failed") return end();
    if (
      peer.connectionState === "disconnected" &&
      channel.readyState === "open" &&
      recovery === undefined
    ) {
      recovery = window.setTimeout(end, 45000);
      options.status("reconnecting");
    } else if (peer.connectionState === "connected" && recovery !== undefined) {
      window.clearTimeout(recovery);
      recovery = undefined;
      options.status("connected");
    }
  };
  channel.onopen = fileChannel.onopen = () => {
    if (closed || channel.readyState !== "open" || fileChannel.readyState !== "open") return;
    window.clearTimeout(expiry);
    options.status("connected");
  };
  channel.onmessage = ({ data }) => {
    if (closed || typeof data !== "string" || data.length > 65536) return;
    const item = decode(data);
    if (
      item._tag === "Some" &&
      item.value.reply === "" &&
      item.value.prompt.trim() &&
      item.value.author.trim()
    )
      options.receive(item.value);
  };
  async function prepare() {
    if (offer) await peer.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    await peer.setLocalDescription();
    if (peer.iceGatheringState !== "complete" && !closed) {
      await new Promise<void>((resolve) => {
        finishGathering = () => {
          window.clearTimeout(gatherTimer);
          peer.onicegatheringstatechange = null;
          resolve();
        };
        peer.onicegatheringstatechange = () => {
          if (peer.iceGatheringState === "complete") finishGathering?.();
        };
        gatherTimer = window.setTimeout(finishGathering, 4000);
      });
    }
    if (closed) return;
    const desc = peer.localDescription;
    if (!desc?.sdp.includes("a=candidate:")) return end();
    options.status(offer ? "answer" : "invite", [prefix, desc.type, id, btoa(desc.sdp)].join("."));
  }
  void prepare().catch(end);
  return {
    files,
    sync,
    close,
    async accept(code: string) {
      const answer = parseCode(code, "answer");
      if (id !== answer.id || closed || offer) throw new Error("Mismatched reply");
      await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      if (closed || channel.readyState === "open") return;
      window.clearTimeout(expiry);
      expiry = window.setTimeout(end, 30000);
      options.status("connecting");
    },
    send(entry: Entry) {
      if (closed || channel.readyState !== "open" || channel.bufferedAmount > 262144)
        throw new Error("Unavailable");
      channel.send(encode(entry));
    },
  };
}
