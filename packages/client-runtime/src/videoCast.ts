import {
  CAST_CHUNK_BYTES,
  type DesktopVideoCast,
  type VideoCastCommand,
  type VideoCastEvent,
} from "@t3tools/contracts/ipc";
import { mediaMimeType } from "@t3tools/shared/mediaPreview";

export interface CastDevice {
  readonly id: string;
  readonly name: string;
}

export type CastError = Extract<VideoCastEvent, { type: "error" }>["code"];

export type CastState =
  | { phase: "search"; devices: readonly CastDevice[]; done: boolean }
  | { phase: "connecting"; device: CastDevice }
  | { phase: "preparing"; device: CastDevice; percent: number; position: number }
  | {
      phase: "playing" | "paused" | "buffering";
      device: CastDevice;
      time: number;
      duration: number;
    }
  | { phase: "error"; code: CastError }
  | { phase: "ended" };

export interface CastSource {
  readonly name: string;
  readonly url: () => Promise<string>;
  readonly blob: (url: string) => Promise<Blob>;
}

export interface CastMovie {
  size: number;
  mime: string;
  time?: number;
  read: (offset: number, length: number) => Promise<Blob>;
}

type CastHost = Pick<Window, "fetch" | "clearTimeout" | "setTimeout">;

function contentType(type: string, name: string, url: string) {
  const mime = type.split(";", 1)[0]?.trim().toLowerCase();
  const video = mime?.startsWith("video/") ? mime : (mediaMimeType(name) ?? mediaMimeType(url));
  return video === "video/x-m4v" ? "video/mp4" : (video ?? "");
}

// Keep signed URLs inside the renderer. Desktop can request only bytes of this video.
export async function openCastSource(
  host: Pick<CastHost, "fetch">,
  source: CastSource,
  signal: AbortSignal,
): Promise<CastMovie> {
  let url = await source.url();
  signal.throwIfAborted();
  const range = (start: number, end: number) =>
    host.fetch(url, { signal, headers: { Range: `bytes=${start}-${end}` } });
  const probe = /^https?:/i.test(url) ? await range(0, 0).catch(() => null) : null;
  signal.throwIfAborted();
  const size = Number(/^bytes 0-0\/(\d+)$/.exec(probe?.headers.get("content-range") ?? "")?.[1]);
  if (probe?.status === 206 && Number.isSafeInteger(size) && size > 0) {
    await probe.body?.cancel();
    const etag = probe.headers.get("etag");
    return {
      size,
      mime: contentType(probe.headers.get("content-type") ?? "", source.name, url),
      async read(offset, length) {
        const end = offset + length - 1;
        let response = await range(offset, end);
        if (response.status === 401 || response.status === 403 || response.status === 410) {
          await response.body?.cancel();
          url = await source.url();
          response = await range(offset, end);
        }
        if (
          response.status !== 206 ||
          response.headers.get("content-range") !== `bytes ${offset}-${end}/${size}` ||
          (etag && etag !== response.headers.get("etag"))
        ) {
          await response.body?.cancel();
          throw new Error("Video range unavailable");
        }
        return response.blob();
      },
    };
  }
  // Object URLs and hosts without range support can still use T3's normal Save video reader.
  if (probe && probe.status !== 200) await probe.body?.cancel();
  const blob = probe?.status === 200 ? await probe.blob() : await source.blob(url);
  return castBlob(blob, source.name, url);
}

export function castBlob(blob: Blob, name: string, url = ""): CastMovie {
  if (!blob.size || blob.type.startsWith("text/")) throw new Error("Video unavailable");
  return {
    size: blob.size,
    mime: contentType(blob.type, name, url),
    read: (start, length) => Promise.resolve(blob.slice(start, start + length)),
  };
}

let nextSession = 0;

export class VideoCast {
  private readonly host: CastHost;
  private readonly bridge: DesktopVideoCast;
  private readonly update: (state: CastState) => void;
  private readonly session = String(++nextSession);
  private readonly abort = new AbortController();
  private readonly devices = new Map<string, CastDevice>();
  private device: CastDevice | undefined;
  private movie: CastMovie | undefined;
  private timeout: number | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(host: CastHost, bridge: DesktopVideoCast, update: (state: CastState) => void) {
    this.host = host;
    this.bridge = bridge;
    this.update = update;
  }

  private limit(ms: number, code: CastError) {
    this.host.clearTimeout(this.timeout);
    this.timeout = this.host.setTimeout(() => this.fail(code), ms);
  }

  private fail(code: CastError) {
    if (this.abort.signal.aborted) return;
    this.close();
    this.update({ phase: "error", code });
  }

  private async send(command: VideoCastCommand) {
    if (this.abort.signal.aborted) return;
    if (!(await this.bridge.send(this.session, command).catch(() => false))) {
      this.fail("connection");
    }
  }

  search() {
    this.update({ phase: "search", devices: [], done: false });
    this.limit(10000, "discovery");
    this.unsubscribe = this.bridge.listen(this.session, (event) => {
      void this.message(event).catch(() => this.fail("source"));
    });
    void this.send({ type: "search" });
  }

  private async message(data: VideoCastEvent) {
    if (this.abort.signal.aborted) return;
    switch (data.type) {
      case "receiver":
      case "scanned": {
        if (this.device) return;
        if (data.type === "receiver") {
          this.devices.set(data.id, { id: data.id, name: data.name });
        } else {
          this.host.clearTimeout(this.timeout);
        }
        this.update({
          phase: "search",
          devices: [...this.devices.values()],
          done: data.type === "scanned",
        });
        return;
      }
      case "error":
        this.fail(data.code);
        return;
      case "ended":
        this.close();
        this.update({ phase: "ended" });
        return;
      case "read": {
        const { id, offset, length } = data;
        if (
          !this.movie ||
          !Number.isSafeInteger(id) ||
          id < 1 ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isSafeInteger(length) ||
          length <= 0 ||
          length > CAST_CHUNK_BYTES ||
          offset + length > this.movie.size
        )
          return this.fail("source");
        const block = await this.movie.read(offset, length);
        if (this.abort.signal.aborted) return;
        if (block.size !== length) return this.fail("source");
        await this.send({ type: "chunk", id, bytes: new Uint8Array(await block.arrayBuffer()) });
        return;
      }
      case "status": {
        if (!this.device) return;
        this.host.clearTimeout(this.timeout);
        const phase =
          data.state === "PLAYING" ? "playing" : data.state === "PAUSED" ? "paused" : "buffering";
        this.update({ phase, device: this.device, time: data.time, duration: data.duration });
      }
    }
  }

  async start(
    device: CastDevice,
    open: (
      signal: AbortSignal,
      progress: (fraction: number, position: number) => void,
    ) => Promise<CastMovie>,
  ) {
    if (this.abort.signal.aborted || this.device || !this.devices.has(device.id)) return;
    this.device = device;
    this.update({ phase: "connecting", device });
    this.limit(60000, "source");
    try {
      let percent = -1;
      const movie = await open(this.abort.signal, (fraction, position) => {
        if (this.abort.signal.aborted || this.movie) return;
        const next = Math.min(100, Math.floor(fraction * 100));
        if (!Number.isFinite(next) || next <= percent) return;
        percent = next;
        this.limit(60000, "source");
        this.update({ phase: "preparing", device, percent, position });
      });
      if (this.abort.signal.aborted) return;
      this.movie = movie;
      if (percent >= 0) this.update({ phase: "connecting", device });
      this.limit(42000, "connection");
      await this.send({
        type: "start",
        device: device.id,
        mime: movie.mime,
        size: movie.size,
        time: movie.time ?? 0,
      });
    } catch {
      this.fail("source");
    }
  }

  control(type: "pause" | "play" | "seek", time = 0) {
    void this.send(type === "seek" ? { type, time } : { type });
  }

  close() {
    if (this.abort.signal.aborted) return;
    this.host.clearTimeout(this.timeout);
    this.abort.abort();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.movie = undefined;
    void this.bridge.send(this.session, { type: "stop" }).catch(() => false);
  }
}
