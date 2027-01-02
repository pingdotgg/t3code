import { describe, expect, it } from "@effect/vitest";

import {
  decodeScanCache,
  makeScanCacheReader,
  makeScanCacheWriter,
  scanCacheBase,
  ownRecords,
  shareClaudeRecords,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { TEST_FORMAT_MAP, TEST_FORMATS } from "./usageTestFormats.ts";
import { initialCodexScanState, parseCodexLine } from "../provider/Drivers/codexUsage.ts";

const parse = (parts: Iterable<string>) => JSON.parse([...parts].join(""));

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg_1:",
    ...overrides,
  };
}

function position(overrides: Partial<CachedFile["position"]> = {}): CachedFile["position"] {
  return {
    resumeOffset: 120,
    guardLength: 64,
    guardHash: 0xdeadbeef,
    state: null,
    ...overrides,
  };
}

function cacheWith(entries: readonly [string, number, readonly UsageRecord[]][]): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records] of entries) {
    cache.set(path, {
      size: records.length * 10,
      mtimeMs,
      provider: "claude",
      records,
      tailRecords: [],
      malformedRecords: [],
      position: position(),
    });
  }
  return cache;
}

describe("scan cache round trip", () => {
  it("reads a document split at any byte, and rejects one cut short", () => {
    const path = '/é/{"files":[,]}\\';
    const cache = cacheWith([
      [path, 1, [record({ dedupeKey: 'a"},{:\\' })]],
      ["/b", 2, [record({ sessionId: "session-b" })]],
    ]);
    const extra = { baseId: "base", order: [[0, 2]], sources: { files: { dir: "/x" } } };
    const json = [...makeScanCacheWriter()(cache, extra)].join("");
    const read = (bytes: Buffer, size: number) => {
      const reader = makeScanCacheReader();
      for (let at = 0; at < bytes.length; at += size) reader.push(bytes.subarray(at, at + size));
      return reader.end();
    };
    for (const text of [json, JSON.stringify(JSON.parse(json), null, 1)]) {
      const bytes = Buffer.from(text);
      for (const size of [1, 2, 3, 7, 64, bytes.length]) {
        const document = read(bytes, size);
        expect(document).toEqual(JSON.parse(text));
        expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(cache);
      }
      expect(() => read(bytes.subarray(0, -1), 64)).toThrow();
    }
  });

  it("compacts when removals reach a quarter of the snapshot rows", () => {
    const files = cacheWith([
      ["/small", 100, []],
      ["/large", 100, [record(), record()]],
      ["/kept", 100, Array.from({ length: 11 }, () => record())],
    ]);
    const base = scanCacheBase("base", files);
    files.delete("/small");
    expect(base.changes(files)?.files.size).toBe(0);
    const large = files.get("/large")!;
    files.delete("/large");
    files.set("/new", { ...large });
    files.set("/large", large);
    const delta = base.changes(files);
    expect([...delta!.files.keys()]).toEqual(["/new"]);
    expect(delta!.order).toEqual([
      [2, 2],
      [1, 1],
    ]);
    files.delete("/large");
    expect(base.changes(files)).toBeUndefined();
  });

  it("restores the saved file order and rejects one that does not fit the base", () => {
    const files = cacheWith([
      ["/a", 100, [record(), record()]],
      ["/b", 100, []],
      ["/c", 100, [record(), record()]],
    ]);
    const base = scanCacheBase("base", files);
    const added = cacheWith([["/new", 200, []]]);
    const overlaid = new Map([...files, ...added]);
    const current = new Map([...added, ["/c", files.get("/c")!], ["/a", files.get("/a")!]]);
    const delta = base.changes(current)!;
    const paths = [...delta.files.keys()];
    expect([...base.restoreOrder(overlaid, { ...delta, paths })!]).toEqual([...current]);
    expect(base.changes(overlaid)!.order).toBeUndefined();
    expect(base.restoreOrder(overlaid, { paths, order: [[3, 2]] })).toBeUndefined();
    expect(base.restoreOrder(overlaid, { paths, order: "damaged" })).toBeUndefined();
  });

  it("shares only identical Claude usage and rejects a fork whose source is missing", () => {
    const pool = new Map<string, UsageRecord>();
    const original = [record(), record({ dedupeKey: "second" }), record({ dedupeKey: "third" })];
    const fork = original.map((r, i) => ({
      ...r,
      sessionId: "fork",
      timestampMs: r.timestampMs + (i === 2 ? 1 : 0),
    }));
    const files = cacheWith([
      ["/a", 100, original],
      ["/b", 200, fork],
    ]);
    for (const [path, file] of files)
      files.set(path, { ...file, ...shareClaudeRecords(file.records, [], pool) });
    const encoded = parse(makeScanCacheWriter()(files, {}));
    expect(encoded.files["/b"].r).toHaveLength(2);
    const reloaded = new Map<string, UsageRecord>();
    const restored = decodeScanCache(encoded, TEST_FORMAT_MAP, reloaded);
    const copy = restored.get("/b")!;
    expect(ownRecords(copy)).toEqual(fork);
    expect(copy.records[0]).toBe(restored.get("/a")!.records[0]);
    // A standalone changes file writes the fork inline, then rejoins the base on load.
    const changes = parse(makeScanCacheWriter()(new Map([["/b", copy]]), {}));
    const updated = decodeScanCache(changes, TEST_FORMAT_MAP, reloaded).get("/b")!;
    expect(ownRecords(updated)).toEqual(fork);
    expect(updated.records[0]).toBe(restored.get("/a")!.records[0]);
    delete encoded.files["/a"];
    expect(decodeScanCache(encoded, TEST_FORMAT_MAP).has("/b")).toBe(false);
  });

  it("preserves mixed sessions when an earlier fork shares their first request", () => {
    const first = record();
    const mixed = [first, record({ dedupeKey: "second", sessionId: "session-b" })];
    const files = cacheWith([
      ["/fork", 200, [first]],
      ["/original", 100, mixed],
    ]);
    files.set("/fork", { ...files.get("/fork")!, sessionId: "fork" });
    const restored = decodeScanCache(parse(makeScanCacheWriter()(files, {})), TEST_FORMAT_MAP);
    expect(ownRecords(restored.get("/original")!)).toEqual(mixed);
  });

  it("restores cached history unchanged except for synthetic rows", () => {
    const original = cacheWith([
      [
        "/a.jsonl",
        100,
        [
          record(),
          record({
            dedupeKey: "msg_2:",
            model: "claude-opus-5-5",
            speed: "fast",
            cacheCreation1hTokens: 8,
          }),
        ],
      ],
      [
        "/b.jsonl",
        200,
        [
          record({
            sessionId: "session-b",
            reportedCostUsd: 1.5,
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
          }),
        ],
      ],
    ]);
    original.set("/grok.jsonl", {
      size: 40,
      malformedRecords: [1, 2],
      mtimeMs: 300,
      provider: "grok",
      records: [
        record({
          provider: "grok",
          model: "grok-4.5-build",
          modelCalls: 8,
          dedupeKey: "s:p:grok-4.5-build",
        }),
        record({ provider: "grok", model: "<synthetic>", dedupeKey: "s:p:<synthetic>" }),
      ],
      tailRecords: [record({ provider: "grok", model: "<synthetic>", dedupeKey: null })],
      position: position({ fileId: "2049:131", resumeOffset: 30, guardLength: 30, guardHash: 123 }),
    });
    const state = initialCodexScanState();
    for (const line of [
      { type: "session_meta", payload: { id: "session-c", model_provider: "openai" } },
      { type: "turn_context", payload: { model: "gpt-6-astra", turn_id: "native-turn" } },
      {
        type: "event_msg",
        timestamp: "2026-08-01T10:00:00Z",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 1, output_tokens: 2 } },
        },
      },
    ])
      parseCodexLine(JSON.stringify(line), state);
    const pending = {
      ...record({
        provider: "codex",
        model: "gpt-6-astra",
        sessionId: "session-c",
        dedupeKey: null,
      }),
      unresolvedServiceTierTurnId: "native-turn",
    };
    const pendingTail = { ...pending, unresolvedServiceTierTurnId: "native-tail" };
    original.set("/codex.jsonl", {
      size: 80,
      malformedRecords: [1, 2, 3],
      mtimeMs: 400,
      provider: "codex",
      records: [
        record({
          provider: "codex",
          model: "gpt-6-astra",
          rateModel: "gpt-6",
          dedupeKey: null,
          speed: "ultrafast",
        }),
        pending,
      ],
      tailRecords: [pendingTail],
      position: position({ state }),
    });

    original.set("/a.jsonl", {
      ...original.get("/a.jsonl")!,
      tailRecords: [record({ dedupeKey: "msg_tail:" })],
    });
    original.set("/pi.jsonl", {
      ...original.get("/a.jsonl")!,
      provider: "pi",
      records: [record({ provider: "pi", model: "Tools/summaries" })],
      tailRecords: [],
      position: position({ state: { sessionId: "session-a" } }),
    });
    const claude = original.get("/a.jsonl")!;
    const pi = original.get("/pi.jsonl")!;
    const cached = new Map(original);
    cached.set("/pi.jsonl", {
      ...pi,
      records: [...pi.records, record({ provider: "pi", model: "faux/faux-1" })],
    });
    cached.set("/a.jsonl", {
      ...claude,
      records: [...claude.records, record({ model: "<synthetic>" })],
      tailRecords: [
        ...claude.tailRecords,
        record({ model: "<synthetic>", dedupeKey: "msg_tail:" }),
      ],
    });
    const restored = decodeScanCache(parse(makeScanCacheWriter()(cached, {})), TEST_FORMAT_MAP);

    expect(restored.size).toBe(5);
    expect(restored).toEqual(original);
    const encoded = parse(makeScanCacheWriter()(original, {}));
    const { mt: _dates, ...undated } = encoded.files["/codex.jsonl"]!;
    const reparsed = decodeScanCache(
      { ...encoded, files: { ...encoded.files, "/codex.jsonl": undated } },
      TEST_FORMAT_MAP,
    ).get("/codex.jsonl")!;
    expect(reparsed.size).toBe(-1);
    expect(reparsed.position.resumeOffset).toBe(0);
    expect(reparsed.records).toEqual(original.get("/codex.jsonl")!.records);
    expect(reparsed.malformedRecords).toEqual([]);
  });

  it.each([5, 12, 13])(
    "retains v%s history and compatible positions but invalidates obsolete state",
    (version) => {
      const original = cacheWith([["/gone.jsonl", 100, [record({ speed: "fast" })]]]);
      original.set("/gone-codex.jsonl", {
        ...original.get("/gone.jsonl")!,
        provider: "codex",
        malformedRecords: [1],
        records: [record({ provider: "codex", speed: "fast", dedupeKey: null })],
        position: position({
          state: {
            ...(version >= 6 ? initialCodexScanState() : {}),
            model: "gpt-6-astra",
            speed: "fast",
            sessionId: "session-a",
            lastUsageSignature: null,
            sawSessionMeta: true,
            suppressingForkCopies: false,
            forkCopyAnchorMs: 0,
          },
        }),
      });
      original.set("/gone-pi.jsonl", {
        ...original.get("/gone.jsonl")!,
        size: 256,
        provider: "pi",
        records: [record({ provider: "pi", model: "anthropic/claude-fable-5" })],
        malformedRecords: [1, 2, 3],
        position: position({ state: { sessionId: "session-a" } }),
      });
      const cleanCodex = {
        ...original.get("/gone-codex.jsonl")!,
        malformedRecords: [],
      };
      original.set("/clean-codex.jsonl", cleanCodex);
      const encoded = parse(makeScanCacheWriter()(original, {}));
      const entry = encoded.files["/gone.jsonl"]!;
      const legacy = {
        ...encoded,
        version,
        piCacheWrite1h: undefined,
        codexRepeatedSnapshot: undefined,
        files: {
          ...encoded.files,
          "/gone.jsonl": {
            s: entry.s,
            m: entry.m,
            p: entry.p,
            r: entry.r,
            t: entry.t,
            o: entry.o,
            gl: entry.gl,
            gh: entry.gh,
            cs: entry.cs,
          },
        },
      };

      const restored = decodeScanCache(JSON.parse(JSON.stringify(legacy)), TEST_FORMAT_MAP);
      expect(restored.get("/gone.jsonl")).toEqual({
        ...original.get("/gone.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/gone-codex.jsonl")).toEqual({
        ...original.get("/gone-codex.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/clean-codex.jsonl")).toEqual({
        ...cleanCodex,
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(restored.get("/gone-pi.jsonl")).toEqual({
        ...original.get("/gone-pi.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
      expect(decodeScanCache(encoded, TEST_FORMAT_MAP).get("/gone-pi.jsonl")).toEqual(
        original.get("/gone-pi.jsonl"),
      );
    },
  );

  it("re-parses Codex entries saved before repeated snapshots kept their pending requests", () => {
    const codex: CachedFile = {
      size: 10,
      mtimeMs: 100,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      tailRecords: [],
      malformedRecords: [],
      position: position({
        state: { ...initialCodexScanState(), model: "gpt-6-astra", sessionId: "session-a" },
      }),
    };
    const older = {
      ...parse(makeScanCacheWriter()(new Map([["/codex.jsonl", codex]]), {})),
      codexRepeatedSnapshot: undefined,
    };

    const restored = decodeScanCache(older, TEST_FORMAT_MAP);
    expect(restored.get("/codex.jsonl")).toEqual({
      ...codex,
      size: -1,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    // The migrated entries persist without a state and load again under the current version.
    expect(decodeScanCache(parse(makeScanCacheWriter()(restored, {})), TEST_FORMAT_MAP)).toEqual(
      restored,
    );
  });

  it("re-parses Copilot entries saved before compactions counted and keeps their usage", () => {
    // Pi saves the same session state, without loading the Copilot SDK here.
    const formats = new Map([["githubCopilot" as const, TEST_FORMATS.pi]]);
    const current: CachedFile = {
      size: 10,
      mtimeMs: 100,
      provider: "githubCopilot",
      records: [record({ provider: "githubCopilot" })],
      tailRecords: [],
      malformedRecords: [],
      position: position({ state: { sessionId: "session-a" } }),
    };
    const older = { ...current, position: position() };
    const saved = new Map([
      ["/current/events.jsonl", current],
      ["/older/events.jsonl", older],
    ]);

    const restored = decodeScanCache(parse(makeScanCacheWriter()(saved, {})), formats);
    expect(restored.get("/current/events.jsonl")).toEqual(current);
    expect(restored.get("/older/events.jsonl")).toEqual({
      ...older,
      size: -1,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
  });

  it.each(["s:p:grok-4.5"])("re-parses v16 Grok transcripts with key %s", (dedupeKey) => {
    const original = cacheWith([
      ["/grok/updates.jsonl", 100, [record({ provider: "grok", model: "grok-4.5", dedupeKey })]],
    ]);
    original.set("/grok/updates.jsonl", {
      ...original.get("/grok/updates.jsonl")!,
      provider: "grok",
    });
    const encoded = parse(makeScanCacheWriter()(original, {}));
    const restored = decodeScanCache({ ...encoded, version: 16 }, TEST_FORMAT_MAP);
    expect(restored.get("/grok/updates.jsonl")).toEqual({
      ...original.get("/grok/updates.jsonl"),
      size: -1,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      records: [
        record({ provider: "grok", model: "grok-4.5", dedupeKey: "s:p:1786000000000:grok-4.5" }),
      ],
    });
  });

  it.each([20, 21])("re-parses v%i Grok transcripts and keeps their saved usage", (version) => {
    const original = cacheWith([
      ["/grok/updates.jsonl", 100, [record({ provider: "grok", model: "grok-4.5" })]],
    ]);
    original.set("/grok/updates.jsonl", {
      ...original.get("/grok/updates.jsonl")!,
      provider: "grok",
    });
    const encoded = parse(makeScanCacheWriter()(original, {}));
    expect(
      decodeScanCache({ ...encoded, version, grokTurnFallback: undefined }, TEST_FORMAT_MAP),
    ).toEqual(
      new Map([
        [
          "/grok/updates.jsonl",
          {
            ...original.get("/grok/updates.jsonl"),
            size: -1,
            position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
          },
        ],
      ]),
    );
    expect(decodeScanCache(encoded, TEST_FORMAT_MAP)).toEqual(original);
  });

  it("rewrites only changed entries and still restores the whole cache", () => {
    const write = makeScanCacheWriter();
    const cache = cacheWith([
      ["/a.jsonl", 100, [record()]],
      ["/b.jsonl", 200, [record({ sessionId: "session-b", dedupeKey: "msg_2:" })]],
    ]);
    cache.set("/b.jsonl", { ...cache.get("/b.jsonl")!, malformedRecords: [1, 2] });
    const sources = { "claude\u0000/projects": { dir: "/projects", volumeId: "1:2" } };
    expect(decodeScanCache(parse(write(cache, { sources })), TEST_FORMAT_MAP)).toEqual(cache);

    cache.set("/b.jsonl", {
      ...cache.get("/b.jsonl")!,
      size: 30,
      malformedRecords: [1, 2, 3, 4],
      records: [record({ sessionId: "session-c", model: "claude-opus-5-5", dedupeKey: "msg_3:" })],
    });
    const document = parse(write(cache, { sources }));
    expect(decodeScanCache(document, TEST_FORMAT_MAP)).toEqual(cache);
    expect(document.sources).toEqual(sources);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    expect(decodeScanCache(null, TEST_FORMAT_MAP).size).toBe(0);
    expect(decodeScanCache("nonsense", TEST_FORMAT_MAP).size).toBe(0);
    expect(
      decodeScanCache({ version: 999, models: [], sessions: [], files: {} }, TEST_FORMAT_MAP).size,
    ).toBe(0);
  });
});
