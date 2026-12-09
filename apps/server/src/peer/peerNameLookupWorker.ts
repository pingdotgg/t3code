// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import * as NodeDns from "node:dns";
import * as NodeReadline from "node:readline";

export interface PeerNameLookupRequest {
  readonly id: number;
  readonly host: string;
  readonly options: NodeDns.LookupAllOptions;
}

export type PeerNameLookupReply =
  | { readonly id: number; readonly addresses: ReadonlyArray<NodeDns.LookupAddress> }
  | { readonly id: number; readonly code: string | undefined; readonly message: string };

/**
 * Resolves the names the server sends, one JSON line each, on this process's own lookup threads.
 * It ends when the server closes its input, once the lookups it holds have settled.
 */
export function runPeerNameLookupWorker(): void {
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, host, options } = JSON.parse(line) as PeerNameLookupRequest;
    NodeDns.lookup(host, { ...options, all: true }, (error, addresses) => {
      const reply: PeerNameLookupReply =
        error === null ? { id, addresses } : { id, code: error.code, message: error.message };
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    });
  });
}
