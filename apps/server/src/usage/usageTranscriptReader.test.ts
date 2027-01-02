// oxlint-disable effecttsgo/node-builtin-import -- resume coverage writes, appends
// to, and truncates real transcript files byte-exactly, mirroring the reader's
// own deliberate node:fs usage.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { afterEach, assert, beforeEach, describe, it, vi } from "@effect/vitest";

import { TEST_FORMATS } from "./usageTestFormats.ts";
import {
  listTranscriptFiles,
  physicalSourceIdOf,
  readPhysicalSourceId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";

let dir: string;

beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-reader-test-"));
});

afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

function claudeLine(id: number, outputTokens: number): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId: "session-1",
    message: {
      id: `msg_${id}`,
      model: "claude-fable-5",
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;
}

function codexMetaLine(): string {
  return `${JSON.stringify({
    type: "session_meta",
    timestamp: "2026-08-01T10:00:00Z",
    payload: { type: "session_meta", id: "codex-session-1" },
  })}\n`;
}

function codexModelLine(model: string): string {
  return `${JSON.stringify({
    type: "turn_context",
    timestamp: "2026-08-01T10:00:01Z",
    payload: { type: "turn_context", model },
  })}\n`;
}

function codexTierLine(serviceTier: string): string {
  return `${JSON.stringify({
    type: "event_msg",
    timestamp: "2026-08-01T10:00:01Z",
    payload: { type: "thread_settings_applied", thread_settings: { service_tier: serviceTier } },
  })}\n`;
}

function codexUsageLine(outputTokens: number, secondsOffset: number): string {
  return `${JSON.stringify({
    type: "event_msg",
    timestamp: `2026-08-01T10:00:${String(secondsOffset).padStart(2, "0")}Z`,
    payload: {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 100, output_tokens: outputTokens } },
    },
  })}\n`;
}

describe("compressed transcripts", () => {
  it("discovers nested plain and zstd JSONL files within the requested window", async () => {
    const nested = NodePath.join(dir, "nested");
    await NodeFSP.mkdir(nested);
    const plain = NodePath.join(dir, "active.jsonl");
    const compressed = NodePath.join(nested, "archived.jsonl.zst");
    const old = NodePath.join(nested, "old.jsonl.zst");
    await NodeFSP.writeFile(plain, claudeLine(1, 5));
    await NodeFSP.writeFile(compressed, NodeZlib.zstdCompressSync(claudeLine(2, 7)));
    await NodeFSP.writeFile(old, NodeZlib.zstdCompressSync(claudeLine(3, 11)));
    await NodeFSP.writeFile(NodePath.join(nested, "unrelated.zst"), "ignored");
    await NodeFSP.writeFile(NodePath.join(nested, "partial.jsonl.zst.tmp"), "ignored");
    await NodeFSP.utimes(old, 1, 1);

    const listed = await listTranscriptFiles([dir], Date.parse("2026-01-01T00:00:00Z"));
    assert.deepStrictEqual(
      listed.files.map((file) => file.path).sort(),
      [plain, compressed].sort(),
    );
    assert.strictEqual(listed.failedPaths, 0);
    assert.isAbove(listed.files.find((file) => file.path === compressed)?.size ?? 0, 0);

    const withOverride = await listTranscriptFiles([dir], Date.parse("2026-01-01T00:00:00Z"), {
      shouldInclude: (file) => file.path === old,
    });
    assert.deepStrictEqual(
      withOverride.files.map((file) => file.path).sort(),
      [plain, compressed, old].sort(),
    );
  });

  it("discovers transcripts inside a symlinked project directory", async () => {
    const root = NodePath.join(dir, "projects");
    const moved = NodePath.join(dir, "elsewhere", "-moved-project");
    await NodeFSP.mkdir(NodePath.join(root, "-real-project"), { recursive: true });
    await NodeFSP.mkdir(moved, { recursive: true });
    const real = NodePath.join(root, "-real-project", "a.jsonl");
    await NodeFSP.writeFile(real, claudeLine(1, 5));
    await NodeFSP.writeFile(NodePath.join(moved, "b.jsonl"), claudeLine(2, 7));
    await NodeFSP.symlink(moved, NodePath.join(root, "-moved-project"), "dir");

    const listed = await listTranscriptFiles([root], 0);
    assert.deepStrictEqual(listed.files.map((file) => NodePath.relative(root, file.path)).sort(), [
      NodePath.join("-moved-project", "b.jsonl"),
      NodePath.join("-real-project", "a.jsonl"),
    ]);
  });

  it("lists each linked directory once through aliases and loops", async () => {
    const root = NodePath.join(dir, "projects");
    const moved = NodePath.join(dir, "elsewhere", "-moved-project");
    await NodeFSP.mkdir(root, { recursive: true });
    await NodeFSP.mkdir(moved, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(moved, "b.jsonl"), claudeLine(2, 7));
    await NodeFSP.symlink(moved, NodePath.join(root, "-a"), "dir");
    await NodeFSP.symlink(moved, NodePath.join(root, "-b"), "dir");
    await NodeFSP.symlink(root, NodePath.join(moved, "loop"), "dir");

    const listed = await listTranscriptFiles([root], 0);
    assert.deepStrictEqual(
      listed.files.map((file) => NodePath.basename(file.path)),
      ["b.jsonl"],
    );
    assert.strictEqual(listed.failedPaths, 0);
  });

  it("reads a root linked from another root once, under its own path", async () => {
    const sessions = NodePath.join(dir, "sessions");
    const archived = NodePath.join(dir, "archived_sessions");
    await NodeFSP.mkdir(sessions, { recursive: true });
    await NodeFSP.mkdir(archived, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(archived, "one.jsonl"), claudeLine(1, 5));
    await NodeFSP.symlink(archived, NodePath.join(sessions, "archive"), "dir");

    const listed = await listTranscriptFiles([sessions, archived], 0);
    assert.deepStrictEqual(
      listed.files.map((file) => file.path),
      [NodePath.join(archived, "one.jsonl")],
    );
  });

  it.each([{ parser: "native", streamingThresholdBytes: undefined }])(
    "matches plain Codex records and unfinished tails through long lines ($parser)",
    async ({ streamingThresholdBytes }) => {
      const plain = NodePath.join(dir, "rollout.jsonl");
      const compressed = plain + ".zst";
      const large = codexUsageLine(9, 5).replace(
        '"payload":',
        '"padding":' + JSON.stringify("日本語 é".repeat(128 * 1024)) + ',"payload":',
      );
      const content =
        codexMetaLine() +
        codexModelLine("gpt-6-astra") +
        codexTierLine("ultrafast") +
        large +
        codexUsageLine(13, 6).replace('"output_tokens":13', '"output_tokens":"invalid"') +
        codexUsageLine(21, 8).trimEnd();
      await NodeFSP.writeFile(plain, content);
      // Two data frames around a skippable one, as an appending writer leaves them.
      const split = content.indexOf(large) + 1024;
      const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);
      await NodeFSP.writeFile(
        compressed,
        Buffer.concat([
          NodeZlib.zstdCompressSync(content.slice(0, split)),
          skippable,
          NodeZlib.zstdCompressSync(content.slice(split)),
        ]),
      );

      const options =
        streamingThresholdBytes === undefined ? undefined : { streamingThresholdBytes };
      const expected = await readTranscriptRecords(plain, TEST_FORMATS.codex, undefined, options);
      const actual = await readTranscriptRecords(
        compressed,
        TEST_FORMATS.codex,
        undefined,
        options,
      );
      assert.isNotNull(expected);
      assert.isNotNull(actual);
      assert.strictEqual(expected.records.length, 1);
      assert.strictEqual(expected.tailRecords.length, 1);
      assert.deepStrictEqual(actual.records, expected.records);
      assert.deepStrictEqual(actual.tailRecords, expected.tailRecords);
      assert.strictEqual(expected.malformedRecords.length, 1);
      assert.deepStrictEqual(actual.malformedRecords, expected.malformedRecords);
      assert.strictEqual(actual.records[0]?.speed, "ultrafast");
      assert.isFalse(actual.resumed);
      assert.strictEqual(actual.position.resumeOffset, 0);
    },
  );
});

describe("incomplete compressed transcripts", () => {
  const first = NodeZlib.zstdCompressSync(claudeLine(1, 5));
  // Random padding keeps the frame large enough to decode output before a late cut.
  const second = NodeZlib.zstdCompressSync(
    JSON.stringify({ padding: NodeCrypto.randomBytes(256 * 1024).toString("base64") }) +
      "\n" +
      claudeLine(2, 7),
  );
  const archive = Buffer.concat([first, second]);

  it.each([
    { name: "an empty file", bytes: Buffer.alloc(0) },
    { name: "a cut frame header", bytes: archive.subarray(0, 5) },
    { name: "a cut first block", bytes: archive.subarray(0, first.length - 6) },
    { name: "a cut later frame magic", bytes: archive.subarray(0, first.length + 2) },
    {
      name: "a cut later block",
      bytes: archive.subarray(0, archive.length - (second.length >> 1)),
    },
    { name: "a cut last byte", bytes: archive.subarray(0, archive.length - 1) },
    { name: "bytes after the last frame", bytes: Buffer.concat([archive, Buffer.from("tail")]) },
  ])("reports a failed read for $name", async ({ bytes }) => {
    const filePath = NodePath.join(dir, "archived.jsonl.zst");
    await NodeFSP.writeFile(filePath, bytes);

    assert.isNull(await readTranscriptRecords(filePath, TEST_FORMATS.claude));
  });

  it("takes few reads to fail an archive zero-filled partway through its first block", async () => {
    const filePath = NodePath.join(dir, "archived.jsonl.zst");
    await NodeFSP.writeFile(filePath, second.subarray(0, 1024));
    await NodeFSP.truncate(filePath, 1024 * 1024);
    const handle = await NodeFSP.open(filePath, "r");
    using read = vi.spyOn(Object.getPrototypeOf(handle) as NodeFSP.FileHandle, "read");
    await handle.close();

    assert.isNull(await readTranscriptRecords(filePath, TEST_FORMATS.claude));
    assert.isBelow(read.mock.calls.length, 50);
  });

  it("reads the usage after a long run of empty blocks", async () => {
    const line = Buffer.from(claudeLine(1, 5));
    const lastBlock = Buffer.alloc(3);
    lastBlock.writeUIntLE(line.length * 8 + 1, 0, 3);
    const filePath = NodePath.join(dir, "archived.jsonl.zst");
    await NodeFSP.writeFile(
      filePath,
      Buffer.concat([
        first.subarray(0, 4),
        Buffer.from([0, 0x38]),
        Buffer.alloc(300_000),
        lastBlock,
        line,
      ]),
    );

    const result = await readTranscriptRecords(filePath, TEST_FORMATS.claude);
    assert.strictEqual(result?.records.length, 1);
  });

  it("reads a complete frame of empty content as no usage", async () => {
    const filePath = NodePath.join(dir, "archived.jsonl.zst");
    await NodeFSP.writeFile(filePath, NodeZlib.zstdCompressSync(Buffer.alloc(0)));

    const result = await readTranscriptRecords(filePath, TEST_FORMATS.claude);
    assert.deepStrictEqual(result?.records, []);
    assert.deepStrictEqual(result?.tailRecords, []);
  });
});

describe("usage marker gate", () => {
  it("admits exactly the lines holding a marker across gate branches", async () => {
    const markers = TEST_FORMATS.codex.usageMarkers;
    const dense = JSON.stringify({ output: '{"a":"b","c":"d"}'.repeat(64) });
    const lines = [
      Buffer.from(dense),
      Buffer.from('{"near":"token_coun","turn_contex":"xyz_meta"}'.repeat(32)),
      Buffer.from(`${"a_b ".repeat(20)}${dense}"turn_context"`),
      Buffer.from(`${dense}"session_meta"\r`),
      Buffer.from(`"token_usage_record"${dense}`),
      Buffer.from(`x_${dense}"token_count"`),
      Buffer.from(`${"_".repeat(600)}"token_count"`),
      Buffer.concat([Buffer.from(`${dense}日本語`), Buffer.from([0xff, 0xc3]), Buffer.from('"_')]),
      Buffer.from('short "token_count"'),
      Buffer.from('short "token_coun'),
      Buffer.from(codexUsageLine(9, 5).trimEnd().replace("{", `{"pad":${dense},`)),
    ];
    const admitted: string[] = [];
    const format = {
      ...TEST_FORMATS.codex,
      parseLine: (line: string, state: unknown) => {
        admitted.push(line);
        return TEST_FORMATS.codex.parseLine(line, state);
      },
    };
    const path = NodePath.join(dir, "gate.jsonl");
    await NodeFSP.writeFile(
      path,
      Buffer.concat(lines.flatMap((line) => [line, Buffer.from("\n")])),
    );
    await readTranscriptRecords(path, format);
    const expected = lines
      .filter((line) => markers.some((marker) => line.includes(Buffer.from(marker))))
      .map((line) => line.toString("utf8").replace(/\r$/, ""));
    assert.deepStrictEqual(admitted, expected);
  });
});

describe("readTranscriptRecords resume", () => {
  it("parses only appended lines when resuming a grown file", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    await NodeFSP.writeFile(path, claudeLine(1, 5) + claudeLine(2, 7));
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 2);
    assert.isFalse(first.resumed);
    assert.deepStrictEqual(first.malformedRecords, []);

    await NodeFSP.appendFile(path, claudeLine(3, 11));
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.strictEqual(second.records.length, 1);
    assert.strictEqual(second.records[0]?.totals.outputTokens, 11);

    const full = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(full);
    assert.deepStrictEqual([...first.records, ...second.records], [...full.records]);
  });

  it("carries the Codex reducer state across the resume boundary", async () => {
    const path = NodePath.join(dir, "rollout.jsonl");
    await NodeFSP.writeFile(
      path,
      codexMetaLine() + codexModelLine("gpt-5.2-codex") + codexTierLine("ultrafast"),
    );
    const first = await readTranscriptRecords(path, TEST_FORMATS.codex);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 0);

    await NodeFSP.appendFile(path, codexUsageLine(9, 5));
    const second = await readTranscriptRecords(path, TEST_FORMATS.codex, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.strictEqual(second.records.length, 1);
    assert.strictEqual(second.records[0]?.model, "gpt-5.2-codex");
    assert.strictEqual(second.records[0]?.speed, "ultrafast");
    assert.strictEqual(second.records[0]?.sessionId, "codex-session-1");
  });

  it("suppresses a Codex duplicate usage event that straddles the boundary", async () => {
    const path = NodePath.join(dir, "rollout.jsonl");
    await NodeFSP.writeFile(
      path,
      codexMetaLine() + codexModelLine("gpt-5.2-codex") + codexUsageLine(9, 5),
    );
    const first = await readTranscriptRecords(path, TEST_FORMATS.codex);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 1);

    // Codex duplicates token_count at stream boundaries, including after resume points.
    await NodeFSP.appendFile(path, codexUsageLine(9, 5) + codexUsageLine(21, 8));
    const second = await readTranscriptRecords(path, TEST_FORMATS.codex, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [21],
    );
  });

  it("defers an unterminated trailing line to tailRecords, then consumes it once terminated", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    const unterminated = claudeLine(2, 7).trimEnd();
    await NodeFSP.writeFile(path, claudeLine(1, 5) + unterminated);
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 1);
    assert.strictEqual(first.tailRecords.length, 1);
    assert.strictEqual(first.tailRecords[0]?.totals.outputTokens, 7);

    await NodeFSP.appendFile(path, `\n${claudeLine(3, 11)}`);
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [7, 11],
    );
    assert.strictEqual(second.tailRecords.length, 0);
  });

  it("re-parses from the start when the guard bytes no longer match", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    await NodeFSP.writeFile(path, claudeLine(1, 5));
    const first = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(first);

    await NodeFSP.writeFile(path, claudeLine(4, 13) + claudeLine(5, 17));
    const second = await readTranscriptRecords(path, TEST_FORMATS.claude, first.position);
    assert.isNotNull(second);
    assert.isFalse(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [13, 17],
    );
  });

  it("parses a line larger than one stream chunk", async () => {
    const path = NodePath.join(dir, "claude.jsonl");
    const bigLine = `${JSON.stringify({
      type: "assistant",
      timestamp: "2026-08-01T10:00:00Z",
      requestId: "req_big",
      sessionId: "session-1",
      padding: "x".repeat(512 * 1024),
      message: {
        id: "msg_big",
        model: "claude-fable-5",
        usage: { input_tokens: 10, output_tokens: 42 },
      },
    })}\n`;
    await NodeFSP.writeFile(path, bigLine + claudeLine(2, 7));

    const parsed = await readTranscriptRecords(path, TEST_FORMATS.claude);
    assert.isNotNull(parsed);
    assert.deepStrictEqual(
      parsed.records.map((record) => record.totals.outputTokens),
      [42, 7],
    );
  });
});

describe("readPhysicalSourceId", () => {
  const scope = "0123456789abcdef0123456789abcdef";
  const windowsPath = "C:\\Users\\User\\.claude\\projects";

  // One NTFS directory the Windows server reads natively and the WSL server
  // through drvfs. The temp dir stands in for the drive's mount point.
  async function drvfsFixture(extraMounts: (escapedMountPoint: string) => string = () => "") {
    const mountPoint = NodePath.join(dir, "drive c");
    await NodeFSP.mkdir(NodePath.join(mountPoint, "Users", "User", ".claude", "projects"), {
      recursive: true,
    });
    const escaped = mountPoint.replaceAll(" ", "\\040");
    const mountInfoPath = NodePath.join(dir, "mountinfo");
    await NodeFSP.writeFile(
      mountInfoPath,
      [
        "24 1 8:32 / / rw,relatime shared:1 - ext4 /dev/sdc rw,discard",
        `81 24 0:61 / ${escaped} rw,noatime shared:2 - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd`,
        extraMounts(escaped),
      ].join("\n"),
    );
    return { mountPoint, mountInfoPath };
  }

  it("names a drvfs directory as the Windows server names it, whatever its typed case", async () => {
    const { mountPoint, mountInfoPath } = await drvfsFixture();
    const wslId = await readPhysicalSourceId(
      `${mountPoint}/users/user/.claude/projects`,
      scope,
      "linux",
      mountInfoPath,
    );
    assert.strictEqual(wslId, physicalSourceIdOf(scope, windowsPath));
  });
});
