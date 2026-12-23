// oxlint-disable effecttsgo/node-builtin-import -- Fake Electron net request and response emitters.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";
import { AppUpdater } from "electron-updater/out/AppUpdater.js";
import { GenericDifferentialDownloader } from "electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js";
import { blockChecksum } from "electron-updater/out/differentialDownloader/blockChecksum.js";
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
  beforeEach(() => {
    // Retries back off for seconds; file reads and setImmediate stay real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // The first two reused blocks are out of order in the old file. Together they spend the
  // 2% budget (60 of 3000 bytes), leaving the last gap to copy locally.
  const a = "a".repeat(30);
  const b = "b".repeat(30);
  const c = "c".repeat(40);
  const x = (id: string) => id.repeat(1000);
  const OLD = [a, b, c];
  const NEW = [x("x"), b, a, x("y"), c, x("z")];
  const RANGES = ["bytes=0-2059", "bytes=2100-3099"];

  it("builds the installer from merged ranges and the old file", async () => {
    const download = await downloadInstaller(OLD, NEW);

    expect(download.error).toBeUndefined();
    expect(download.output).toBe(NEW.join(""));
    expect(download.ranges).toEqual(RANGES);
    expect(download.onProgress).toHaveBeenLastCalledWith(
      expect.objectContaining({ total: 3060, transferred: 3060, percent: 100 }),
    );
  });

  it("resumes a range that is cut off at the byte where it stopped", async () => {
    const download = await downloadInstaller(OLD, NEW, {
      reply: (body, request) =>
        request === 0 ? { body: body.slice(0, 500), abort: true } : { body },
    });

    expect(download.error).toBeUndefined();
    expect(download.output).toBe(NEW.join(""));
    expect(download.ranges).toEqual(["bytes=0-2059", "bytes=500-2059", "bytes=2100-3099"]);
  });

  it("keeps resuming while each attempt makes progress", async () => {
    // Every response drops after 300 bytes: more failures in a row than the retry limit.
    const download = await downloadInstaller(OLD, NEW, {
      reply: (body) => ({ body: body.slice(0, 300), abort: true }),
    });
    const resumed = (start: number, end: number) =>
      Array.from(
        { length: Math.ceil((end - start) / 300) },
        (_, i) => `bytes=${start + i * 300}-${end - 1}`,
      );

    expect(download.error).toBeUndefined();
    expect(download.output).toBe(NEW.join(""));
    expect(download.ranges).toEqual([...resumed(0, 2060), ...resumed(2100, 3100)]);
  });

  it("downloads again only the blocks that arrived corrupted", async () => {
    // Both first responses corrupt their first byte, the first byte of block 0 and of block 5.
    const download = await downloadInstaller(OLD, NEW, {
      reply: (body, request) => ({ body: request < 2 ? `!${body.slice(1)}` : body }),
    });

    expect(download.error).toBeUndefined();
    expect(download.output).toBe(NEW.join(""));
    expect(download.ranges).toEqual([...RANGES, "bytes=0-999", "bytes=2100-3099"]);
  });

  it("downloads a block that is damaged in the old installer", async () => {
    const download = await downloadInstaller(OLD, NEW, { oldInstaller: a + b + `!${c.slice(1)}` });

    expect(download.error).toBeUndefined();
    expect(download.output).toBe(NEW.join(""));
    expect(download.ranges).toEqual([...RANGES, "bytes=2060-2099"]);
  });

  it("gives up on a block that keeps arriving corrupted", async () => {
    const download = await downloadInstaller(OLD, NEW, {
      reply: (body, request) => ({
        body: request === 0 || request > 1 ? `!${body.slice(1)}` : body,
      }),
    });

    expect(download.error).toMatchObject({ code: "ERR_UPDATER_BLOCK_CHECKSUM_MISMATCH" });
    expect(download.ranges).toEqual([...RANGES, ...Array(4).fill("bytes=0-999")]);
  });

  it("gives up on a range that keeps failing without progress", async () => {
    const download = await downloadInstaller(OLD, NEW, {
      reply: (body, request) => (request === 0 ? { body } : { body: "", abort: true }),
    });

    expect(download.error).toMatchObject({ message: "response has been aborted by the server" });
    expect(download.ranges).toEqual(["bytes=0-2059", ...Array(4).fill("bytes=2100-3099")]);
  });

  it("does not retry a server that ignores the range", async () => {
    const download = await downloadInstaller(OLD, NEW, {
      reply: () => ({ status: 200, body: NEW.join("") }),
    });

    expect(download.error).toMatchObject({ code: "ERR_UPDATER_RANGE_NOT_SUPPORTED" });
    expect(download.ranges).toEqual(["bytes=0-2059"]);
  });

  it("rejects an old block map that does not describe the old installer", async () => {
    // A block map cached for another build of the same version.
    const download = await downloadInstaller(OLD, NEW, { oldInstaller: a + b + c + "!" });

    expect(download.error).toMatchObject({ code: "ERR_UPDATER_OLD_BLOCKMAP_MISMATCH" });
    expect(download.ranges).toEqual([]);
  });

  it("keeps reused blocks larger than 32 KiB out of merged ranges", async () => {
    const over = "o".repeat(32 * 1024 + 1);
    const limit = "l".repeat(32 * 1024);
    // 3,000,000 downloaded bytes allow 60,000 extra, so only the 32 KiB ceiling keeps
    // the first gap separate. Without it, that gap would use the budget the second needs.
    const download = await downloadInstaller(
      [over, limit],
      [x("1".repeat(1000)), over, x("2".repeat(1000)), limit, x("3".repeat(1000))],
    );
    expect(download.error).toBeUndefined();
    expect(download.ranges).toEqual(["bytes=0-999999", "bytes=1032769-3065536"]);
  });

  it.each([
    [60, ["bytes=0-3059"]],
    [61, ["bytes=0-1499", "bytes=1561-3060"]],
  ])("merges a %i byte gap only within the extra byte budget", async (gap, expected) => {
    // The budget is 2% of the 3,000 downloaded bytes: exactly 60 extra.
    const reused = "r".repeat(gap);
    const download = await downloadInstaller(
      [reused],
      ["1".repeat(1500), reused, "2".repeat(1500)],
    );
    expect(download.error).toBeUndefined();
    expect(download.ranges).toEqual(expected);
  });

  it.each(["current", "stale"] as const)(
    "uses the published old block map when the cached one is %s",
    async (cached) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-cache-"));
      try {
        const cacheDir = NodePath.join(dir, "cache");
        NodeFS.mkdirSync(cacheDir);
        NodeFS.writeFileSync(NodePath.join(cacheDir, "installer.exe"), OLD.join(""));
        // A stale map describes another build of the running version, one byte longer.
        const cachedMap = blockMap(cached === "stale" ? [a, b, c + "!"] : OLD);
        NodeFS.writeFileSync(
          NodePath.join(cacheDir, "current.blockmap"),
          NodeZlib.gzipSync(JSON.stringify(cachedMap)),
        );
        const target = NEW.join("");
        const { executor, ranges } = serveRanges(target, (body) => ({ body }));
        const maps: string[] = [];
        executor.downloadToBuffer = async (url: URL) => {
          maps.push(url.pathname);
          return NodeZlib.gzipSync(
            JSON.stringify(blockMap(url.pathname.includes("old") ? OLD : NEW)),
          );
        };
        const updater = Object.assign(Object.create(AppUpdater.prototype) as AppUpdater, {
          _testOnlyOptions: null,
          _logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          app: { version: "1.0.0" },
          httpExecutor: executor,
          downloadedUpdateHelper: {
            cacheDir,
            cacheDirForPendingUpdate: NodePath.join(cacheDir, "pending"),
          },
        });
        const provider = {
          isUseMultipleRangeRequest: false,
          getBlockMapFiles: async () => [
            new URL("https://example.com/old.exe.blockmap"),
            new URL("https://example.com/new.exe.blockmap"),
          ],
        };
        const newFile = NodePath.join(dir, "new.exe");
        const fullDownload = (
          updater as unknown as {
            differentialDownloadInstaller: (...args: unknown[]) => Promise<boolean>;
          }
        ).differentialDownloadInstaller(
          {
            url: new URL("https://example.com/update.exe"),
            info: {
              size: target.length,
              sha512: NodeCrypto.createHash("sha512").update(target).digest("base64"),
            },
          },
          {
            updateInfoAndProvider: { provider, info: { version: "1.0.1" } },
            requestHeaders: {},
            cancellationToken: new CancellationToken(),
          },
          newFile,
          provider,
          "installer.exe",
        );
        expect(await fullDownload).toBe(false);
        expect(NodeFS.readFileSync(newFile, "utf8")).toBe(target);
        expect(maps).toEqual(
          cached === "stale" ? ["/new.exe.blockmap", "/old.exe.blockmap"] : ["/new.exe.blockmap"],
        );
        expect(ranges).toEqual(RANGES);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

// A retry logs its warning, then starts a backoff of at most 4 seconds, which this runs out.
const skipRetryBackoff = (message: string) => {
  if (message.startsWith("Range ")) {
    queueMicrotask(() => vi.advanceTimersByTime(4_000));
  }
};

interface Reply {
  readonly body: string;
  readonly status?: number;
  // The connection drops after the body.
  readonly abort?: boolean;
}

// Each block is one string; the block maps carry their real BLAKE2b checksums.
async function downloadInstaller(
  oldBlocks: readonly string[],
  newBlocks: readonly string[],
  {
    oldInstaller = oldBlocks.join(""),
    reply = (body: string): Reply => ({ body }),
  }: { oldInstaller?: string; reply?: (body: string, request: number) => Reply } = {},
) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-ranges-"));
  try {
    const oldFile = NodePath.join(dir, "old.exe");
    const newFile = NodePath.join(dir, "new.exe");
    const target = newBlocks.join("");
    NodeFS.writeFileSync(oldFile, oldInstaller);
    const { executor, ranges } = serveRanges(target, reply);
    const onProgress = vi.fn();
    const result = new GenericDifferentialDownloader(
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
        logger: { info: vi.fn(), warn: skipRetryBackoff, error: vi.fn() },
        cancellationToken: new CancellationToken(),
      },
    ).download(blockMap(oldBlocks), blockMap(newBlocks));
    const error = await result.then(
      () => undefined,
      (e: unknown) => e,
    );
    const output = error === undefined ? NodeFS.readFileSync(newFile, "utf8") : undefined;
    return { ranges, output, error, onProgress };
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

const blockMap = (blocks: readonly string[]) => ({
  version: "2" as const,
  files: [
    {
      name: "file",
      offset: 0,
      checksums: blocks.map((data) => blockChecksum(Buffer.from(data))),
      sizes: blocks.map((data) => data.length),
    },
  ],
});

// Answers each range request with the matching bytes of target, as reply shapes them.
function serveRanges(target: string, reply: (body: string, request: number) => Reply) {
  const ranges: string[] = [];
  const executor = new ElectronHttpExecutor();
  executor.createRequest = (options: { headers: { range: string } }, callback) => {
    const range = options.headers.range;
    const answer = reply(
      target.slice(
        ...range
          .slice("bytes=".length)
          .split("-")
          .map((it, i) => Number(it) + i),
      ),
      ranges.push(range) - 1,
    );
    const request = Object.assign(new NodeEvents.EventEmitter(), {
      abort: vi.fn(),
      end: () => {
        const response = startResponse(request, answer.status ?? 206, {});
        if (answer.abort) {
          response.write(answer.body);
          // Let the bytes arrive before the connection drops.
          setImmediate(() => response.emit("aborted"));
        } else {
          response.end(answer.body);
        }
      },
    });
    request.on("response", callback);
    return request as unknown as Electron.ClientRequest;
  };
  return { executor, ranges };
}
