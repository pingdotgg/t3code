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
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "electron-updater/out/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader.js";
import { GenericDifferentialDownloader } from "electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js";
import { blockChecksum } from "electron-updater/out/differentialDownloader/blockChecksum.js";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { createClient } from "electron-updater/out/providerFactory.js";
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

describe("differential update downloads", () => {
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

  it.each(["exe", "zip"])("resumes a cut off .%s range where it stopped", async (extension) => {
    const download = await downloadInstaller(OLD, NEW, {
      extension,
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
    // From Python's hashlib.blake2b(digest_size=18): the fixtures' maps use blockChecksum themselves.
    expect(blockChecksum(Buffer.from(x("x")))).toBe("99HlUWgJD9ZNj0mtuxh+g17b");
    // Both first responses corrupt their first byte, the first byte of block 0 and of block 5.
    const download = await downloadInstaller(OLD, NEW, {
      reply: (body, request) => ({ body: request < 2 ? `!${body.slice(1)}` : body }),
    });

    expect(download.error).toBeUndefined();
    expect(download.output).toBe(NEW.join(""));
    expect(download.ranges).toEqual([...RANGES, "bytes=0-999", "bytes=2100-3099"]);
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

  it("does not retry a server that ignores the range", async () => {
    const download = await downloadInstaller(OLD, NEW, {
      reply: () => ({ status: 200, body: NEW.join("") }),
    });

    expect(download.error).toMatchObject({ code: "ERR_UPDATER_RANGE_NOT_SUPPORTED" });
    expect(download.ranges).toEqual(["bytes=0-2059"]);
  });

  it("aborts the request in flight when the update is cancelled", async () => {
    const cancellationToken = new CancellationToken();
    const download = await downloadInstaller(OLD, NEW, {
      cancellationToken,
      reply: (body) => {
        setImmediate(() => cancellationToken.cancel());
        return { body: body.slice(0, 500), stall: true };
      },
    });

    expect(download.error).toMatchObject({ message: "cancelled" });
    expect(download.ranges).toEqual(["bytes=0-2059"]);
    expect(download.aborts).toEqual(["bytes=0-2059"]);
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
    {
      name: "fetches the published block map when the cached one describes another installer",
      cachedMap: [a, b, c + "!"],
      installer: OLD.join(""),
      expected: RANGES,
    },
    {
      name: "downloads the blocks missing from a cached installer that was cut off",
      cachedMap: OLD,
      installer: OLD.join("").slice(0, -1),
      expected: ["bytes=0-3099"],
    },
  ])("$name", async ({ cachedMap, installer, expected }) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-cache-"));
    try {
      const cacheDir = NodePath.join(dir, "cache");
      NodeFS.mkdirSync(cacheDir);
      NodeFS.writeFileSync(NodePath.join(cacheDir, "installer.exe"), installer);
      NodeFS.writeFileSync(
        NodePath.join(cacheDir, "current.blockmap"),
        NodeZlib.gzipSync(JSON.stringify(blockMap(cachedMap))),
      );
      const target = NEW.join("");
      // The first response arrives corrupted, so each case also needs a repair.
      const { executor, ranges } = serveRanges(target, (body, request) => ({
        body: request === 0 ? `!${body.slice(1)}` : body,
      }));
      const maps: string[] = [];
      executor.downloadToBuffer = async (url: URL) => {
        maps.push(url.pathname);
        return NodeZlib.gzipSync(
          JSON.stringify(blockMap(url.pathname.includes("1.0.0") ? OLD : NEW)),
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
      // A managed feed. electron-updater turns on several ranges per request for it.
      const provider = createClient(
        { provider: "generic", url: "https://updates.example.com/t3code/" },
        updater,
        { isUseMultipleRangeRequest: true, platform: "win32", executor },
      );
      expect(provider.isUseMultipleRangeRequest).toBe(true);
      const newFile = NodePath.join(dir, "new.exe");
      const needsFullDownload = await (
        updater as unknown as {
          differentialDownloadInstaller: (...args: unknown[]) => Promise<boolean>;
        }
      ).differentialDownloadInstaller(
        {
          url: new URL("https://updates.example.com/t3code/update-1.0.1.exe"),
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
      expect(needsFullDownload).toBe(false);
      expect(NodeFS.readFileSync(newFile, "utf8")).toBe(target);
      expect(maps).toEqual([
        "/t3code/update-1.0.1.exe.blockmap",
        "/t3code/update-1.0.0.exe.blockmap",
      ]);
      expect(ranges).toEqual([...expected, "bytes=0-999"]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers an AppImage, which ends with its own block map", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "appimage-"));
    try {
      const withMap = (blocks: readonly string[]) => {
        const map = NodeZlib.deflateRawSync(JSON.stringify(blockMap(blocks)));
        const size = Buffer.alloc(4);
        size.writeUInt32BE(map.length);
        return { file: Buffer.concat([Buffer.from(blocks.join("")), map, size]), map };
      };
      const oldFile = NodePath.join(dir, "old.AppImage");
      const newFile = NodePath.join(dir, "new.AppImage");
      NodeFS.writeFileSync(oldFile, withMap(OLD).file);
      const { file: target, map } = withMap(NEW);
      // The block map drops after 10 bytes, then the first range arrives corrupted.
      const { executor, ranges } = serveRanges(target.toString("latin1"), (body, request) =>
        request === 0
          ? { body: body.slice(0, 10), abort: true }
          : { body: request === 2 ? `!${body.slice(1)}` : body },
      );
      await new FileWithEmbeddedBlockMapDifferentialDownloader(
        {
          size: target.length,
          blockMapSize: map.length,
          sha512: NodeCrypto.createHash("sha512").update(target).digest("base64"),
        },
        executor,
        {
          oldFile,
          newFile,
          newUrl: new URL("https://example.com/update.AppImage"),
          isUseMultipleRangeRequest: false,
          requestHeaders: null,
          logger: { info: vi.fn(), warn: skipRetryBackoff, error: vi.fn() },
          cancellationToken: new CancellationToken(),
        },
      ).download();
      expect(NodeFS.readFileSync(newFile).equals(target)).toBe(true);
      const last = target.length - 1;
      expect(ranges).toEqual([
        `bytes=3100-${last}`,
        `bytes=3110-${last}`,
        ...RANGES,
        "bytes=0-999",
      ]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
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
  // The response stays open after the body.
  readonly stall?: boolean;
}

// Each block is one string; the block maps carry their real BLAKE2b checksums.
async function downloadInstaller(
  oldBlocks: readonly string[],
  newBlocks: readonly string[],
  {
    cancellationToken = new CancellationToken(),
    extension = "exe",
    reply = (body: string): Reply => ({ body }),
  }: {
    cancellationToken?: DownloadOptions["cancellationToken"];
    extension?: string;
    reply?: (body: string, request: number) => Reply;
  } = {},
) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "installer-ranges-"));
  try {
    const oldFile = NodePath.join(dir, "old.exe");
    const newFile = NodePath.join(dir, "new.exe");
    const target = newBlocks.join("");
    NodeFS.writeFileSync(oldFile, oldBlocks.join(""));
    const { executor, ranges, aborts } = serveRanges(target, reply);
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
        newUrl: new URL(`https://example.com/update.${extension}`),
        isUseMultipleRangeRequest: false,
        onProgress,
        requestHeaders: null,
        logger: { info: vi.fn(), warn: skipRetryBackoff, error: vi.fn() },
        cancellationToken,
      },
    ).download(blockMap(oldBlocks), blockMap(newBlocks));
    const error = await result.then(
      () => undefined,
      (e: unknown) => e,
    );
    const output = error === undefined ? NodeFS.readFileSync(newFile, "utf8") : undefined;
    return { ranges, aborts, output, error, onProgress };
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
  const aborts: string[] = [];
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
      abort: () => aborts.push(range),
      end: () => {
        // Range units are case-insensitive, and some mirrors capitalize them.
        const response = startResponse(request, answer.status ?? 206, {
          "content-range": `${range.replace("bytes=", "Bytes ")}/${target.length}`,
        });
        if (answer.stall) {
          response.write(Buffer.from(answer.body, "latin1"));
        } else if (answer.abort) {
          response.write(Buffer.from(answer.body, "latin1"));
          // Let the bytes arrive before the connection drops.
          setImmediate(() => response.emit("aborted"));
        } else {
          response.end(Buffer.from(answer.body, "latin1"));
        }
      },
    });
    request.on("response", callback);
    return request as unknown as Electron.ClientRequest;
  };
  return { executor, ranges, aborts };
}
