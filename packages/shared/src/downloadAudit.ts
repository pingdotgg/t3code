// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, type HttpClientResponse } from "effect/http";

export interface DownloadAuditContext {
  readonly stateDir: string;
  readonly threadId?: string | null;
  readonly courseId?: string | null;
}
export type DownloadAuditKind =
  | "runtime"
  | "course"
  | "reference"
  | "speech-model"
  | "browser"
  | "provider"
  | "device-tool"
  | "manifest";
export interface DownloadAuditHop {
  readonly url: string;
  readonly status: number | null;
  readonly ips: ReadonlyArray<string>;
}
export interface DownloadAuditAttempt {
  readonly url: string;
  readonly kind: DownloadAuditKind;
  readonly hops?: ReadonlyArray<DownloadAuditHop>;
  readonly status?: number | null;
  readonly bytes?: number;
  readonly contentType?: string | null;
  readonly body?: Uint8Array;
  readonly sha256?: string | null;
  readonly blocked?: string;
  readonly error?: string;
}
/** Follows redirects in the client, not in fetch, so every hop the bytes passed through is recorded. */
export const withAuditHops = (client: HttpClient.HttpClient, hops: Array<DownloadAuditHop>) =>
  client.pipe(
    HttpClient.tap((response) => {
      const url = response.request.url;
      const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
      // An IP literal needs no lookup.
      if (NodeNet.isIP(host))
        return Effect.sync(() => hops.push({ url, status: response.status, ips: [host] }));
      return Effect.promise(() =>
        NodeDnsPromises.lookup(host, { all: true })
          .then((rows) => rows.map(({ address }) => address))
          .catch(() => [])
          .then((ips) => hops.push({ url, status: response.status, ips })),
      );
    }),
    HttpClient.followRedirects(10),
    HttpClient.transform((effect) =>
      Effect.provideService(effect, FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  );
/** Records a response and its body; the body is cached, so the caller can still read it. */
export const auditResponse =
  (context: DownloadAuditContext, attempt: Pick<DownloadAuditAttempt, "url" | "kind" | "hops">) =>
  (response: HttpClientResponse.HttpClientResponse) =>
    Effect.flatMap(response.arrayBuffer, (body) =>
      Effect.promise(() =>
        auditDownload(context, {
          ...attempt,
          status: response.status,
          contentType: response.headers["content-type"] ?? null,
          body: new Uint8Array(body),
        }),
      ),
    );
const SECRET = /token|key|sig|secret|pass|pw|pwd|auth|session|code|cred|jwt|access/i;
const redactUrl = (raw: string) => {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.hash = "";
    for (const key of url.searchParams.keys())
      if (SECRET.test(key)) url.searchParams.set(key, "REDACTED");
    return url.toString();
  } catch {
    return "[invalid-url]";
  }
};
// Lines that failed to write since the last one that did, so the log itself shows the gap.
let missedLines = 0;
export const auditDownload = async (
  context: DownloadAuditContext,
  attempt: DownloadAuditAttempt,
) => {
  try {
    const now = new Date();
    const month = now.toISOString().slice(0, 7);
    const directory = NodePath.join(context.stateDir, "audit");
    await NodeFSP.mkdir(directory, { recursive: true });
    const currentMonth = now.getUTCFullYear() * 12 + now.getUTCMonth();
    for (const name of await NodeFSP.readdir(directory)) {
      const match = name.match(/^downloads-(\d{4})-(\d{2})\.jsonl$/);
      if (match && currentMonth - (Number(match[1]) * 12 + Number(match[2]) - 1) > 2)
        await NodeFSP.rm(NodePath.join(directory, name), { force: true });
    }
    const file = NodePath.join(directory, `downloads-${month}.jsonl`);
    const stat = await NodeFSP.stat(file).catch(() => ({ size: 0, mtimeMs: 0 }));
    if (stat.size > 100 * 1024 * 1024) {
      if (now.getTime() - stat.mtimeMs > 60 * 60 * 1000)
        await NodeFSP.appendFile(file, '{"capped":true}\n');
      return;
    }
    const missed = missedLines;
    const line = {
      at: now.toISOString(),
      url: redactUrl(attempt.url),
      kind: attempt.kind,
      hops: (attempt.hops ?? []).map((hop) => ({ ...hop, url: redactUrl(hop.url) })),
      status: attempt.status ?? null,
      bytes: attempt.bytes ?? attempt.body?.byteLength ?? 0,
      contentType: attempt.contentType ?? null,
      sha256:
        attempt.sha256 ??
        (attempt.body ? NodeCrypto.createHash("sha256").update(attempt.body).digest("hex") : null),
      threadId: context.threadId ?? null,
      courseId: context.courseId ?? null,
      ...(attempt.blocked ? { blocked: attempt.blocked } : {}),
      ...(attempt.error ? { error: attempt.error } : {}),
      ...(missed > 0 ? { missedLines: missed } : {}),
    };
    await NodeFSP.appendFile(file, `${JSON.stringify(line)}\n`);
    // Only what this line carried: a write that failed meanwhile is counted on the next one.
    missedLines -= missed;
  } catch (cause) {
    missedLines += 1;
    console.warn(`Could not write download audit log: ${String(cause)}`);
  }
};
