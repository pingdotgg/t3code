// oxlint-disable effecttsgo/node-builtin-import -- answers a raw upgrade socket.
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

/** Answers an upgrade request with a plain HTTP error. */
export const refuseUpgrade = (
  socket: NodeStream.Duplex,
  { status, detail }: { readonly status: number; readonly detail: string },
): void => {
  socket.end(
    `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status] ?? "Error"}\r\n` +
      `Connection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(detail)}\r\n\r\n${detail}`,
  );
};
