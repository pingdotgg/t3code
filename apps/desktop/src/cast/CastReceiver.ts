// oxlint-disable effecttsgo/node-builtin-import -- Receiver timers share the synchronous lifetime of the native TLS channel.
import * as NodeTimers from "node:timers";
import type { VideoCastEvent } from "@t3tools/contracts/ipc";

import type { CastPacket, CastTransport } from "./CastChannel.ts";

const RECEIVER = "receiver-0";
const MEDIA_APP = "CC1AD845";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function seconds(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

interface Movie {
  url: string;
  mime: string;
  time: number;
  wasRequested: () => boolean;
}

export class CastReceiver {
  private readonly channel: CastTransport;
  private readonly movie: Movie;
  private readonly emit: (event: VideoCastEvent) => void;
  private readonly timeout: NodeJS.Timeout;
  private poll: NodeJS.Timeout | undefined;
  private requestId = 0;
  private launchId: number | undefined;
  private loadId: number | undefined;
  private app: { transport: string; session: string; launched: boolean } | undefined;
  private mediaId: number | undefined;
  private paused = false;
  private started = false;
  private time: number;
  private duration = 0;
  private closed = false;

  constructor(channel: CastTransport, movie: Movie, emit: (event: VideoCastEvent) => void) {
    this.channel = channel;
    this.movie = movie;
    this.time = movie.time;
    this.emit = emit;
    // oxlint-disable-next-line effecttsgo/global-timers -- Cleared by the receiver's native media status callback.
    this.timeout = NodeTimers.setTimeout(() => this.fail(), 30000);
  }

  private fail() {
    this.emit({
      type: "error",
      code: !this.app ? "connection" : this.movie.wasRequested() ? "format" : "network",
    });
  }

  private request(
    destination: string,
    namespace: "receiver" | "media",
    body: Record<string, unknown>,
  ) {
    const requestId = ++this.requestId;
    this.channel.send(destination, namespace, { ...body, requestId });
    return requestId;
  }

  ready() {
    if (this.closed) return;
    this.channel.send(RECEIVER, "tp.connection", { type: "CONNECT", origin: {} });
    this.request(RECEIVER, "receiver", { type: "GET_STATUS" });
  }

  receive({ source, namespace, body }: CastPacket) {
    if (this.closed) return;
    if (
      namespace === "tp.connection" &&
      body.type === "CLOSE" &&
      (source === RECEIVER || source === this.app?.transport)
    ) {
      this.relinquish();
    } else if (namespace === "receiver" && source === RECEIVER) {
      if (body.type === "LAUNCH_ERROR" || body.type === "INVALID_REQUEST") return this.fail();
      if (body.type !== "RECEIVER_STATUS" || !record(body.status)) return;
      const apps = Array.isArray(body.status.applications) ? body.status.applications : [];
      const app: unknown = apps.find((item: unknown) => record(item) && item.appId === MEDIA_APP);
      // Some TVs advertise a provisional transport while the receiver starts. LOAD
      // only on a transport that has announced its media namespace.
      const canLoad =
        record(app) &&
        Array.isArray(app.namespaces) &&
        app.namespaces.some(
          (entry: unknown) => record(entry) && entry.name === "urn:x-cast:com.google.cast.media",
        );
      if (this.app) {
        if (
          record(app) &&
          app.sessionId === this.app.session &&
          app.transportId === this.app.transport
        )
          return;
        if (this.mediaId !== undefined || !record(app) || this.movie.wasRequested()) {
          this.relinquish();
          return;
        }
        this.app = undefined;
      }
      if (
        !record(app) ||
        typeof app.transportId !== "string" ||
        typeof app.sessionId !== "string"
      ) {
        if (this.launchId === undefined) {
          this.launchId = this.request(RECEIVER, "receiver", { type: "LAUNCH", appId: MEDIA_APP });
        }
        return;
      }
      if (!canLoad) return;
      this.app = {
        transport: app.transportId,
        session: app.sessionId,
        launched: this.launchId !== undefined,
      };
      this.channel.send(this.app.transport, "tp.connection", { type: "CONNECT", origin: {} });
      this.loadId = this.request(this.app.transport, "media", {
        type: "LOAD",
        autoplay: true,
        currentTime: this.movie.time,
        media: {
          contentId: this.movie.url,
          contentType: this.movie.mime,
          streamType: "BUFFERED",
          metadata: { metadataType: 0, title: "T3 Code" },
        },
      });
    } else if (namespace === "media" && source === this.app?.transport) {
      if (
        body.type === "LOAD_FAILED" ||
        body.type === "LOAD_CANCELLED" ||
        body.type === "INVALID_REQUEST"
      ) {
        if (body.requestId === this.loadId) this.fail();
        return;
      }
      if (body.type !== "MEDIA_STATUS" || !Array.isArray(body.status)) return;
      const status: unknown = body.status[0];
      if (!record(status)) {
        if (this.mediaId !== undefined) this.relinquish();
        return;
      }
      const media = record(status.media) ? status.media : undefined;
      const id = status.mediaSessionId;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return;
      if (this.mediaId === undefined) {
        // A reused receiver can send a broadcast for the previous movie before LOAD completes.
        if (
          media?.contentId !== this.movie.url &&
          !(body.requestId === this.loadId && !media?.contentId)
        )
          return;
        this.mediaId = id;
        // oxlint-disable-next-line effecttsgo/global-timers -- Bound to the lifetime of the Cast media session.
        this.poll = NodeTimers.setInterval(() => {
          if (this.app) this.request(this.app.transport, "media", { type: "GET_STATUS" });
        }, 1000);
      } else if (this.mediaId !== id || (media?.contentId && media.contentId !== this.movie.url)) {
        this.relinquish();
        return;
      }
      const state = status.playerState;
      if (state === "IDLE") {
        // A newly assigned queue item can be IDLE while the receiver is still opening it.
        if (!this.started && !status.idleReason) return;
        if (status.idleReason === "ERROR") return this.fail();
        if (status.idleReason === "FINISHED") this.emit({ type: "ended" });
        else this.relinquish();
        return;
      }
      if (state !== "PLAYING" && state !== "PAUSED" && state !== "BUFFERING") return;
      if (state !== "BUFFERING") {
        this.started = true;
        NodeTimers.clearTimeout(this.timeout);
        this.paused = state === "PAUSED";
      }
      this.time = seconds(status.currentTime, this.time);
      this.duration = seconds(media?.duration, this.duration);
      this.emit({ type: "status", state, time: this.time, duration: this.duration });
    }
  }

  // Another sender or TV input took over. Never issue STOP in that case.
  private relinquish() {
    this.app = undefined;
    this.mediaId = undefined;
    this.emit({ type: "ended" });
  }

  control(type: "play" | "pause" | "seek", time = 0) {
    if (this.closed || !this.app || this.mediaId === undefined) return;
    this.request(this.app.transport, "media", {
      type: type.toUpperCase(),
      mediaSessionId: this.mediaId,
      ...(type === "seek"
        ? {
            currentTime: this.duration ? Math.min(this.duration, time) : time,
            resumeState: this.paused ? "PLAYBACK_PAUSE" : "PLAYBACK_START",
          }
        : {}),
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    NodeTimers.clearTimeout(this.timeout);
    NodeTimers.clearInterval(this.poll);
    if (this.app?.launched) {
      this.request(RECEIVER, "receiver", { type: "STOP", sessionId: this.app.session });
    } else if (this.app && this.mediaId !== undefined) {
      this.request(this.app.transport, "media", { type: "STOP", mediaSessionId: this.mediaId });
    }
    this.channel.close();
  }
}
