// oxlint-disable effecttsgo/node-builtin-import -- Fake Electron net request and response emitters.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { GenericDifferentialDownloader } from "electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type DownloadOptions = Parameters<ElectronHttpExecutor["download"]>[2];
type FakeRequest = NodeEvents.EventEmitter & { abort: () => void };

// electron-updater is CommonJS, so a spy goes on the module object its require() returns.
const fsModule = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
const openForReading = fsModule.createReadStream;
// electron-updater's own dependency, which apps/desktop does not declare.
const { CancellationToken } = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("electron-updater"),
)("builder-util-runtime") as {
  CancellationToken: new () => DownloadOptions["cancellationToken"];
  CancellationError: new () => Error;
};
const RELEASE = "hello world";
// Larger than a file stream's buffer, so its "drain" marks a write of it as committed to disk.
const PREFIX = "a".repeat(1 << 20);
const LARGE_RELEASE = `${PREFIX}world`;
const RESUMED_RANGE = `bytes ${PREFIX.length}-${LARGE_RELEASE.length - 1}/${LARGE_RELEASE.length}`;

function startRequest() {
  const request = Object.assign(new NodeEvents.EventEmitter(), { abort: vi.fn() });
  const response = new NodeEvents.EventEmitter();
  const reject = vi.fn();
  new ElectronHttpExecutor().addErrorAndTimeoutHandlers(request, reject);
  // Electron's net.ClientRequest emits these as soon as the request body is sent, before any response.
  request.emit("finish");
  request.emit("close");
  return { request, response, reject };
}

// The temp update file already holds `onDisk`, as the differential downloader's output can.
function startDownload(onDisk: string, release = RELEASE) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "electron-http-executor-"));
  const destination = NodePath.join(dir, "update.AppImage");
  NodeFS.writeFileSync(destination, onDisk);
  const createWriteStream = vi.spyOn(fsModule, "createWriteStream");
  const createReadStream = vi.spyOn(fsModule, "createReadStream");
  const created = new NodeEvents.EventEmitter();
  let requestCount = 0;
  const executor = new ElectronHttpExecutor();
  executor.createRequest = (options: { headers: Record<string, string> }, callback) => {
    const request = Object.assign(new NodeEvents.EventEmitter(), { abort: vi.fn(), end: vi.fn() });
    request.on("response", callback);
    requestCount++;
    created.emit("request", { request, headers: options.headers });
    return request as unknown as Electron.ClientRequest;
  };
  const cancellationToken = new CancellationToken();
  const first = NodeEvents.EventEmitter.once(created, "request");
  const result = executor.download(new URL("https://example.com/update.AppImage"), destination, {
    cancellationToken,
    sha512: NodeCrypto.createHash("sha512").update(release).digest("base64"),
  });
  // A download that settles instead of sending another request fails the wait with its error.
  const settled = result.then(() => {
    throw new Error("The download finished without another request");
  });
  settled.catch(() => {});
  const nextRequest = async () => {
    const [request] = await Promise.race([
      NodeEvents.EventEmitter.once(created, "request"),
      settled,
    ]);
    return request as { request: FakeRequest; headers: Record<string, string> };
  };
  // The first request answers 200 and writes `body` to the file, then stalls before the end.
  const stallAfterWriting = async (body: string) => {
    const [{ request }] = await first;
    const response = startResponse(request, 200, { "content-length": String(release.length) });
    const fileOut = createWriteStream.mock.results[0]!.value as NodeFS.WriteStream;
    const committed = NodeEvents.EventEmitter.once(fileOut, "drain");
    response.write(body);
    await committed;
    const closed = NodeEvents.EventEmitter.once(fileOut, "close");
    const retry = nextRequest();
    await vi.advanceTimersByTimeAsync(60_000);
    await closed;
    await vi.advanceTimersByTimeAsync(2_000);
    return retry;
  };
  return {
    destination,
    first,
    nextRequest,
    stallAfterWriting,
    result,
    cancel: () => cancellationToken.cancel(),
    // Resolves once the file is open for its digest check, before any of it is read.
    readOpened: () =>
      new Promise<void>((resolve) => {
        createReadStream.mockImplementationOnce((...args) => {
          const stream = openForReading(...args);
          stream.once("open", () => resolve());
          return stream;
        });
      }),
    requestCount: () => requestCount,
    read: () => NodeFS.readFileSync(destination, "utf8"),
    [Symbol.dispose]: () => {
      createWriteStream.mockRestore();
      createReadStream.mockRestore();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function startResponse(request: FakeRequest, statusCode: number, headers: Record<string, string>) {
  const response = Object.assign(new NodeStream.PassThrough(), {
    statusCode,
    statusMessage: "",
    headers,
  });
  request.emit("response", response);
  return response;
}

function respond(
  request: FakeRequest,
  statusCode: number,
  headers: Record<string, string>,
  body: string,
) {
  startResponse(request, statusCode, { "content-length": String(body.length), ...headers }).end(
    body,
  );
}

describe("ElectronHttpExecutor idle timeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts a request that receives no response for 60 seconds", () => {
    const { request, reject } = startRequest();

    vi.advanceTimersByTime(59_999);
    expect(reject).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    expect(request.abort).toHaveBeenCalledOnce();
    expect(reject).toHaveBeenCalledWith(new Error("Request timed out"));
  });

  it("keeps a slow download alive while data keeps arriving", () => {
    const { request, response, reject } = startRequest();
    request.emit("response", response);

    for (let elapsed = 0; elapsed < 180_000; elapsed += 30_000) {
      vi.advanceTimersByTime(30_000);
      response.emit("data", Buffer.alloc(1));
    }

    expect(request.abort).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "resumes a stalled download from the bytes already written",
      written: PREFIX,
      retry: { status: 206, headers: { "content-range": RESUMED_RANGE }, body: "world" },
    },
  ])("$name", async ({ written, retry: { status, headers, body } }) => {
    using download = startDownload("", LARGE_RELEASE);

    const { request: unanswered, headers: first } = await download.stallAfterWriting(written);
    expect(first.Range).toBe(`bytes=${written.length}-`);
    // A retry that fails before any response still resumes after the bytes the first one wrote.
    const retry = download.nextRequest();
    unanswered.emit("error", new Error("net::ERR_TIMED_OUT"));
    await vi.advanceTimersByTimeAsync(4_000);
    const { request, headers: second } = await retry;
    expect(second.Range).toBe(`bytes=${written.length}-`);
    respond(request, status, headers, body);

    await expect(download.result).resolves.toBe(download.destination);
    expect(download.read()).toBe(LARGE_RELEASE);
  });

  it("fails a resumed download whose earlier bytes do not match the release", async () => {
    using download = startDownload("", LARGE_RELEASE);

    const { request } = await download.stallAfterWriting(`b${PREFIX.slice(1)}`);
    respond(request, 206, { "content-range": RESUMED_RANGE }, "world");

    await expect(download.result).rejects.toMatchObject({ code: "ERR_CHECKSUM_MISMATCH" });
  });

  it("gives up after three retries without resuming from a file it did not write", async () => {
    using download = startDownload("differential output");
    for (const backoff of [2_000, 4_000, 8_000]) {
      const retry = download.nextRequest();
      await vi.advanceTimersByTimeAsync(60_000 + backoff);
      expect((await retry).headers.Range).toBeUndefined();
    }
    const outcome = expect(download.result).rejects.toThrow("Request timed out");

    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;
    expect(download.requestCount()).toBe(4);
  });
});

describe("Windows differential installer downloads", () => {
  it.each(["ok", "corrupt", "disconnect"] as const)(
    "checks merged ranges on %s",
    async (outcome) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-ranges-"));
      try {
        const oldFile = NodePath.join(dir, "old.exe");
        const newFile = NodePath.join(dir, "new.exe");
        // The first two reused blocks are out of order in the old file. Together they
        // spend the 2% budget (60 of 3000 bytes), leaving the last gap to copy locally.
        const a = "a".repeat(30);
        const b = "b".repeat(30);
        const c = "c".repeat(40);
        const changed = "x".repeat(1000);
        const target = changed + b + a + changed + c + changed;
        NodeFS.writeFileSync(oldFile, a + b + c);
        const ranges: string[] = [];
        const executor = new ElectronHttpExecutor();
        executor.createRequest = (options: { headers: { range: string } }, callback) => {
          const range = options.headers.range;
          ranges.push(range);
          const request = Object.assign(new NodeEvents.EventEmitter(), {
            abort: vi.fn(),
            end: () => {
              const response = startResponse(request, 206, {});
              if (outcome === "disconnect") {
                response.write(target.slice(0, 500));
                response.emit("aborted");
                return;
              }
              const [start, end] = range.slice("bytes=".length).split("-").map(Number);
              const body = target.slice(start, Number(end) + 1);
              response.end(outcome === "corrupt" ? "!" + body.slice(1) : body);
            },
          });
          request.on("response", callback);
          return request as unknown as Electron.ClientRequest;
        };
        const onProgress = vi.fn();
        const downloader = new GenericDifferentialDownloader(
          {
            size: target.length,
            sha512: NodeCrypto.createHash("sha512").update(target).digest("base64"),
          },
          executor,
          {
            oldFile,
            newFile,
            newUrl: new URL("https://example.com/update.exe"),
            isUseMultipleRangeRequest: false,
            onProgress,
            requestHeaders: null,
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            cancellationToken: new CancellationToken(),
          },
        );
        const map = (checksums: string[], sizes: number[]) => ({
          version: "2" as const,
          files: [{ name: "file", offset: 0, checksums, sizes }],
        });
        const result = downloader.download(
          map(["a", "b", "c"], [30, 30, 40]),
          map(["x", "b", "a", "x", "c", "x"], [1000, 30, 30, 1000, 40, 1000]),
        );
        if (outcome === "disconnect") {
          await expect(result).rejects.toThrow("aborted");
          expect(ranges).toEqual(["bytes=0-2059"]);
          return;
        }
        if (outcome === "corrupt") {
          await expect(result).rejects.toMatchObject({ code: "ERR_CHECKSUM_MISMATCH" });
        } else {
          await result;
          expect(NodeFS.readFileSync(newFile, "utf8")).toBe(target);
          expect(onProgress).toHaveBeenLastCalledWith(
            expect.objectContaining({ total: 3060, transferred: 3060, percent: 100 }),
          );
        }
        expect(ranges).toEqual(["bytes=0-2059", "bytes=2100-3099"]);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("keeps reused blocks larger than 32 KiB out of merged ranges", async () => {
    const over: Block = ["over", "o".repeat(32 * 1024 + 1)];
    const limit: Block = ["limit", "l".repeat(32 * 1024)];
    // 3,000,000 downloaded bytes allow 60,000 extra, so only the 32 KiB ceiling keeps
    // the first gap separate. Without it, that gap would use the budget the second needs.
    const ranges = await downloadDifferentially(
      [over, limit],
      [changed("1", 1_000_000), over, changed("2", 1_000_000), limit, changed("3", 1_000_000)],
    );
    expect(ranges).toEqual(["bytes=0-999999", "bytes=1032769-3065536"]);
  });

  it.each([
    [60, ["bytes=0-3059"]],
    [61, ["bytes=0-1499", "bytes=1561-3060"]],
  ])("merges a %i byte gap only within the extra byte budget", async (gap, expected) => {
    // The budget is 2% of the 3,000 downloaded bytes: exactly 60 extra.
    const reused: Block = ["reused", "r".repeat(gap)];
    const ranges = await downloadDifferentially(
      [reused],
      [changed("1", 1500), reused, changed("2", 1500)],
    );
    expect(ranges).toEqual(expected);
  });
});

type Block = readonly [checksum: string, data: string];

const changed = (id: string, size: number): Block => [`changed-${id}`, id.repeat(size)];

async function downloadDifferentially(oldBlocks: readonly Block[], newBlocks: readonly Block[]) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-ranges-"));
  try {
    const oldFile = NodePath.join(dir, "old.exe");
    const newFile = NodePath.join(dir, "new.exe");
    const target = newBlocks.map(([, data]) => data).join("");
    NodeFS.writeFileSync(oldFile, oldBlocks.map(([, data]) => data).join(""));
    const ranges: string[] = [];
    const executor = new ElectronHttpExecutor();
    executor.createRequest = (options: { headers: { range: string } }, callback) => {
      const range = options.headers.range;
      ranges.push(range);
      const request = Object.assign(new NodeEvents.EventEmitter(), {
        abort: vi.fn(),
        end: () => {
          const [start, end] = range.slice("bytes=".length).split("-").map(Number);
          startResponse(request, 206, {}).end(target.slice(start, Number(end) + 1));
        },
      });
      request.on("response", callback);
      return request as unknown as Electron.ClientRequest;
    };
    const map = (blocks: readonly Block[]) => ({
      version: "2" as const,
      files: [
        {
          name: "file",
          offset: 0,
          checksums: blocks.map(([checksum]) => checksum),
          sizes: blocks.map(([, data]) => data.length),
        },
      ],
    });
    await new GenericDifferentialDownloader(
      {
        size: target.length,
        sha512: NodeCrypto.createHash("sha512").update(target).digest("base64"),
      },
      executor,
      {
        oldFile,
        newFile,
        newUrl: new URL("https://example.com/update.exe"),
        isUseMultipleRangeRequest: false,
        requestHeaders: null,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        cancellationToken: new CancellationToken(),
      },
    ).download(map(oldBlocks), map(newBlocks));
    expect(NodeFS.readFileSync(newFile, "utf8")).toBe(target);
    return ranges;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
