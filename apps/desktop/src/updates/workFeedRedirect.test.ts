// oxlint-disable effecttsgo/node-builtin-import -- Fake Electron net requests around electron-updater's executor.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { describe, expect, it } from "vite-plus/test";

type DownloadOptions = Parameters<ElectronHttpExecutor["download"]>[2];
type FakeRequest = NodeEvents.EventEmitter & { abort: () => void; end: () => void };

// electron-updater's own dependency, which apps/desktop does not declare.
const { CancellationToken } = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
)("builder-util-runtime") as { CancellationToken: new () => DownloadOptions["cancellationToken"] };

const FEED = "https://trusphere.example.test/api/v1/trucode/updates/work/";
const SIGNED =
  "https://storage.googleapis.com/work-bucket/work/0.3.3/TruHub.zip?X-Goog-Signature=x";
const RELEASE = "release bytes";
const AUTHORIZATION = "Bearer feed-token";

interface SentRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly request: FakeRequest;
}

/** An executor whose requests are recorded instead of sent through Electron's net module. */
function recordingExecutor() {
  const sent: SentRequest[] = [];
  const created = new NodeEvents.EventEmitter();
  const executor = new ElectronHttpExecutor();
  executor.createRequest = (
    options: {
      protocol?: string;
      hostname?: string;
      port?: string;
      path?: string;
      headers: Record<string, string>;
    },
    callback,
  ) => {
    const request = Object.assign(new NodeEvents.EventEmitter(), {
      abort: () => {},
      end: () => {},
    });
    request.on("response", callback);
    const port = options.port ? `:${options.port}` : "";
    const entry = {
      url: `${options.protocol ?? "https:"}//${options.hostname}${port}${options.path ?? "/"}`,
      headers: { ...options.headers },
      request,
    };
    sent.push(entry);
    // Sent after the caller attached its redirect and response handlers.
    queueMicrotask(() => created.emit("request", entry));
    return request as unknown as Electron.ClientRequest;
  };
  const next = async () => {
    const [entry] = await NodeEvents.EventEmitter.once(created, "request");
    return entry as SentRequest;
  };
  return { executor, sent, next };
}

function answer(request: FakeRequest, body: string) {
  const response = Object.assign(new NodeStream.PassThrough(), {
    statusCode: 200,
    statusMessage: "OK",
    headers: { "content-length": String(body.length) },
  });
  request.emit("response", response);
  response.end(body);
}

const authorizationOf = (headers: Record<string, string>) =>
  Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization")?.[1];

// The Work channel answers a file request with a 302 to a GCS signed URL on another host. The feed
// token must not reach that host: it would leak, and GCS refuses a request with two credentials.
describe("electron-updater on the Work channel's redirect", () => {
  const download = async (target: string) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "work-feed-redirect-"));
    try {
      const { executor, sent, next } = recordingExecutor();
      const first = next();
      const result = executor.download(new URL(`${FEED}TruHub.zip`), NodePath.join(dir, "u.zip"), {
        headers: { Authorization: AUTHORIZATION },
        cancellationToken: new CancellationToken(),
        sha512: NodeCrypto.createHash("sha512").update(RELEASE).digest("base64"),
      });
      const feedRequest = await first;
      const second = next();
      feedRequest.request.emit("redirect", 302, "GET", target);
      answer((await second).request, RELEASE);
      await result;
      return sent;
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("drops the feed token when a download follows the redirect to GCS", async () => {
    const sent = await download(SIGNED);
    expect(sent.map(({ url }) => new URL(url).host)).toEqual([
      "trusphere.example.test",
      "storage.googleapis.com",
    ]);
    expect(authorizationOf(sent[0]!.headers)).toBe(AUTHORIZATION);
    expect(authorizationOf(sent[1]!.headers)).toBeUndefined();
  });

  it("keeps the token on a redirect within the feed's own origin", async () => {
    const sent = await download(`${FEED}0.3.3/TruHub.zip`);
    expect(authorizationOf(sent[1]!.headers)).toBe(AUTHORIZATION);
  });

  it("drops the feed token when a manifest request is redirected to another host", async () => {
    const { executor, sent, next } = recordingExecutor();
    const first = next();
    const url = new URL(`${FEED}latest-mac.yml`);
    const result = executor.request({
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      headers: { Authorization: AUTHORIZATION },
    });
    const feedRequest = await first;
    const second = next();
    feedRequest.request.emit("redirect", 302, "GET", SIGNED);
    answer((await second).request, "version: 0.3.3\n");
    await expect(result).resolves.toBe("version: 0.3.3\n");
    expect(authorizationOf(sent[1]!.headers)).toBeUndefined();
  });
});
