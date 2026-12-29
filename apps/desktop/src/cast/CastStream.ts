// oxlint-disable effecttsgo/node-builtin-import -- A receiver fetches this short-lived HTTP stream directly from the selected network interface.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeTimers from "node:timers";

import { CAST_CHUNK_BYTES, type VideoCastEvent } from "@t3tools/contracts/ipc";

export interface CastRoute {
  address: string;
  local: string;
}

export function byteRange(range: string | undefined, size: number) {
  if (range === undefined) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const left = Number(match[1]);
  const right = Number(match[2]);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  const start = match[1] ? left : Math.max(0, size - right);
  const end = match[1] && match[2] ? Math.min(size - 1, right) : size - 1;
  return start <= end ? { start, end } : null;
}

type ReadRequest = Extract<VideoCastEvent, { type: "read" }>;

// The renderer keeps file/session credentials. The receiver sees one random URL and can
// read only the selected video, while its player is open. No directory or proxy routes.
export class CastStream {
  private readonly server = NodeHttp.createServer({ requestTimeout: 10000, headersTimeout: 10000 });
  private readonly readers = new Map<number, (bytes?: Uint8Array) => void>();
  private readonly request: (request: ReadRequest) => void;
  private readonly fail: () => void;
  private nextId = 0;
  private closed = false;
  requested = false;

  constructor(request: (request: ReadRequest) => void, fail: () => void) {
    this.request = request;
    this.fail = fail;
  }

  open(route: CastRoute, size: number, mime: string, ready: (url: string) => void) {
    const path = `/${NodeCrypto.randomBytes(24).toString("hex")}/video.${mime.slice(6)}`;
    this.server.maxConnections = 8;
    this.server.on("error", () => {
      if (!this.closed) this.fail();
    });
    this.server.on("request", (req, res) => {
      res.on("error", () => res.destroy());
      if (req.socket.remoteAddress !== route.address || req.url !== path || this.closed) {
        res.writeHead(404).end();
        return;
      }
      void this.serve(req, res, size, mime).catch(() => res.destroy());
    });
    this.server.listen(0, route.local, () => {
      if (this.closed) {
        this.server.close();
        return;
      }
      const address = this.server.address();
      if (address && typeof address !== "string")
        ready(`http://${route.local}:${address.port}${path}`);
      else this.fail();
    });
  }

  deliver(id: number, bytes: Uint8Array) {
    this.readers.get(id)?.(bytes);
  }

  private async serve(
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    size: number,
    mime: string,
  ) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type");
    res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Accept-Ranges", "bytes");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD, OPTIONS" }).end();
      return;
    }
    const range = byteRange(req.headers.range, size);
    if (!range) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    const { start, end } = range;
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Length", end - start + 1);
    if (req.headers.range !== undefined) {
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    this.requested = true;
    for (
      let offset = start;
      offset <= end && !this.closed && !res.destroyed;
      offset += CAST_CHUNK_BYTES
    ) {
      const length = Math.min(CAST_CHUNK_BYTES, end - offset + 1);
      const id = ++this.nextId;
      const bytes = await new Promise<Uint8Array | undefined>((resolve) => {
        const cancel = () => this.readers.get(id)?.();
        // oxlint-disable-next-line effecttsgo/global-timers -- The HTTP response close event cancels its own pending read.
        const timeout = NodeTimers.setTimeout(cancel, 25000);
        this.readers.set(id, (block) => {
          NodeTimers.clearTimeout(timeout);
          res.off("close", cancel);
          this.readers.delete(id);
          resolve(block);
        });
        res.once("close", cancel);
        this.request({ type: "read", id, offset, length });
      });
      if (res.destroyed || this.closed) return;
      if (!bytes || bytes.byteLength !== length) {
        res.destroy();
        this.fail();
        return;
      }
      await new Promise<void>((resolve) => res.write(bytes, () => resolve()));
    }
    if (!res.destroyed) res.end();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const cancel of this.readers.values()) cancel();
    this.server.close();
    this.server.closeAllConnections();
  }
}
