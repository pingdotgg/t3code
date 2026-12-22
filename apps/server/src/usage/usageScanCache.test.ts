import { describe, expect, it } from "@effect/vitest";

import {
  applyScanCacheChanges,
  decodeScanCache,
  makeScanCacheWriter,
  scanCacheBase,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";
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
  it("restores cached history unchanged except for Claude local placeholders", () => {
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
    const claude = original.get("/a.jsonl")!;
    const cached = new Map(original);
    cached.set("/a.jsonl", {
      ...claude,
      records: [...claude.records, record({ model: "<synthetic>" })],
      tailRecords: [
        ...claude.tailRecords,
        record({ model: "<synthetic>", dedupeKey: "msg_tail:" }),
      ],
    });
    const restored = decodeScanCache(parse(makeScanCacheWriter()(cached, {})), TEST_FORMAT_MAP);

    expect(restored.size).toBe(4);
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

  it("re-parses a v14 Codex entry that skipped records and restarts a clean one when it grows", () => {
    const codex = (malformedRecords: readonly number[]): CachedFile => ({
      size: 10,
      mtimeMs: 100,
      provider: "codex",
      records: [record({ provider: "codex", model: "gpt-6-astra", dedupeKey: null })],
      tailRecords: [],
      malformedRecords,
      position: position({
        state: { ...initialCodexScanState(), model: "gpt-6-astra", sessionId: "session-a" },
      }),
    });
    const original: ScanCache = new Map([
      ["/skipped-codex.jsonl", codex([1])],
      ["/clean-codex.jsonl", codex([])],
    ]);
    const v14 = { ...parse(makeScanCacheWriter()(original, {})), version: 14 };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(v14)), TEST_FORMAT_MAP);
    expect(restored.get("/skipped-codex.jsonl")).toEqual({
      ...codex([1]),
      size: -1,
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    // Served while unchanged, but its state predates the latest snapshot time, so it cannot resume.
    expect(restored.get("/clean-codex.jsonl")).toEqual({
      ...codex([]),
      position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    });
    // The migrated entries persist without a state and load again under the current version.
    expect(decodeScanCache(parse(makeScanCacheWriter()(restored, {})), TEST_FORMAT_MAP)).toEqual(
      restored,
    );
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
      ["/b.jsonl", 200, [record({ sessionId: "session-b" })]],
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

describe("scanCacheBase", () => {
  const files = (names: readonly string[]) =>
    cacheWith(names.map((name) => [`/t/${name}.jsonl`, 1, [record({ sessionId: name })]]));
  const saved = (cache: ScanCache, extra: Readonly<Record<string, unknown>> = {}) => {
    const document = parse(makeScanCacheWriter()(cache, extra));
    return { document, files: decodeScanCache(document, TEST_FORMAT_MAP) };
  };
  const reordered = (cache: ScanCache, names: readonly string[], added: ScanCache = new Map()) =>
    new Map(
      names.map((name) => {
        const path = `/t/${name}.jsonl`;
        return [path, (cache.get(path) ?? added.get(path))!] as const;
      }),
    );

  it("saves a new path placed before retained ones, a move and a removal as changes", () => {
    const names = Array.from({ length: 24 }, (_, index) => `p${String(index).padStart(2, "0")}`);
    const original = files(names);
    const base = scanCacheBase("base", original);
    // `p02` was deleted on disk and moved behind the walked files, `n` is new, `p20` expired.
    const current = reordered(
      original,
      [
        ...names.slice(0, 2),
        ...names.slice(3, 8),
        "n",
        ...names.slice(8, 20),
        ...names.slice(21),
        "p02",
      ],
      files(["n"]),
    );
    const changes = base.changes(current)!;
    expect([...changes.files.keys()]).toEqual(["/t/n.jsonl"]);
    expect(changes.order).toEqual([0, 2, 3, 5, -1, 1, 8, 12, 21, 3, 2, 1]);

    const restored = applyScanCacheChanges(
      saved(original),
      saved(changes.files, { order: changes.order }),
    );
    expect([...restored.keys()]).toEqual([...current.keys()]);
    expect(restored.get("/t/n.jsonl")?.records[0]?.sessionId).toBe("n");
  });

  it("leaves the order out when new paths only follow the saved ones", () => {
    const original = files(["a", "b", "c", "d", "e", "f", "g", "h"]);
    const current = new Map([...original, ...files(["n"])]);
    const changes = scanCacheBase("base", original).changes(current)!;
    expect(changes.order).toBeUndefined();
    expect([...applyScanCacheChanges(saved(original), saved(changes.files)).keys()]).toEqual([
      ...current.keys(),
    ]);
  });

  it("ignores an order that points outside the saved paths", () => {
    const original = files(["a", "b"]);
    const restored = applyScanCacheChanges(
      saved(original),
      saved(files(["n"]), { order: [1, 5, -1, 1] }),
    );
    expect([...restored.keys()]).toEqual(["/t/a.jsonl", "/t/b.jsonl", "/t/n.jsonl"]);
  });
});
