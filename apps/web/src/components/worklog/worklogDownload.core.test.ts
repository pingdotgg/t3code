import { EnvironmentId, AgentWorklogEntry } from "@t3tools/contracts";
import { mergeEnvironmentWorklogs } from "@t3tools/client-runtime/state/worklog";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { getWorklogBlockEntries, groupWorklogEntries } from "@t3tools/shared/worklogGrouping.core";
import { generateWorklogDownload } from "./worklogDownload.core";

it("reserves legacy UIDs for the configured primary even without query provenance", () => {
  const blocks = groupWorklogEntries(
    ["backfilled-label", "peer"].map((environmentId) => ({
      id: "existing",
      environmentId,
      source: "t3_run" as const,
      projectId: null,
      threadId: null,
      threadRole: "standard" as const,
      provider: "codex",
      title: environmentId,
      status: "completed" as const,
      startedAt: "2026-11-22T09:00:00.000Z",
      endedAt: "2026-11-22T10:00:00.000Z",
      turnCount: 1,
      stats: {
        changedFilesCount: 0,
        commandsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        estimatedCostUsd: 0,
      },
    })),
    { mode: "raw" },
  );
  const options = {
    primaryEnvironmentId: "backfilled-label",
    timeZone: "UTC",
    generatedAt: 0,
  };
  expect(generateWorklogDownload([blocks[0]!], options)).toContain("UID:existing@t3.codes");
  expect(generateWorklogDownload([blocks[1]!], options)).not.toContain("UID:existing@t3.codes");
  const combined = generateWorklogDownload(blocks, options).replace(/\r\n /g, "");
  expect(combined.match(/^UID:.*$/gm)).toEqual([
    "UID:existing@t3.codes",
    "UID:006500780069007300740069006e0067:env:0070006500650072@env.t3.codes",
  ]);
});

const decodeWorklogEntry = Schema.decodeUnknownSync(AgentWorklogEntry);

it.each([null, ""])("rejects download without a resolved primary (%s)", (primaryEnvironmentId) => {
  expect(() =>
    generateWorklogDownload([], { primaryEnvironmentId, timeZone: "UTC", generatedAt: 0 }),
  ).toThrow("Worklog download requires a configured primary environment");
});

it.each([
  ["raw", false],
  ["merged", false],
  ["raw", true],
  ["merged", true],
] as const)(
  "keeps summary-to-UID ownership across selections in %s mode (colliding IDs: %s)",
  (mode, colliding) => {
    const entriesByEnvironment = ["env-z", "env-a"].map((environmentId, index) => ({
      environmentId: EnvironmentId.make(environmentId),
      entries: [
        decodeWorklogEntry({
          id: colliding ? "shared-1" : index === 0 ? "wl-run-a" : "wl-run-b",
          environmentId,
          source: "t3_run",
          projectId: null,
          threadId: "thread",
          runId: index === 0 ? "a" : "b",
          threadRole: "standard",
          provider: "codex",
          title: environmentId,
          status: "completed",
          startedAt: "2026-11-22T09:00:00.000Z",
          endedAt: "2026-11-22T10:00:00.000Z",
          durationMs: 3600000,
          turnCount: 1,
          stats: {
            changedFilesCount: 0,
            commandsCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            estimatedCostUsd: 0,
          },
        }),
      ],
    }));
    const options = { primaryEnvironmentId: "env-z", timeZone: "UTC", generatedAt: 0 };
    const mappings = [
      entriesByEnvironment.slice(0, 1),
      entriesByEnvironment.slice(1),
      entriesByEnvironment,
      [...entriesByEnvironment].reverse(),
      entriesByEnvironment.slice(1),
    ].map((selection) => {
      const { blocks } = mergeEnvironmentWorklogs({
        entriesByEnvironment: selection,
        mode,
        timeZone: "UTC",
      });
      const ics = generateWorklogDownload(blocks, options).replace(/\r\n /g, "");
      return Object.fromEntries(
        ics
          .split("BEGIN:VEVENT\r\n")
          .slice(1)
          .map((event) => [event.match(/^SUMMARY:(.*)\r$/m)![1], event.match(/^UID:(.*)\r$/m)![1]]),
      );
    });
    const primaryUid = `${colliding ? "shared-1" : "wl-run-a"}@t3.codes`;
    const secondaryUid = mappings[1]!["[cx] env-a"];
    expect(secondaryUid).toMatch(/@env\.t3\.codes$/);
    expect(mappings).toEqual([
      { "[cx] env-z": primaryUid },
      { "[cx] env-a": secondaryUid },
      { "[cx] env-z": primaryUid, "[cx] env-a": secondaryUid },
      { "[cx] env-z": primaryUid, "[cx] env-a": secondaryUid },
      { "[cx] env-a": secondaryUid },
    ]);
  },
);

it.each([
  ["raw", "env-c"],
  ["merged", "env-c"],
  ["raw", "env-b"],
  ["merged", "env-b"],
] as const)(
  "keeps primary backfill distinct from matching peer rows in %s downloads with third-server label %s",
  (mode, thirdLabel) => {
    const entriesByEnvironment = ["env-a", "env-b", "env-c"].map((server, index) => ({
      environmentId: EnvironmentId.make(server),
      entries: [
        decodeWorklogEntry({
          id: "existing",
          environmentId: index === 2 ? thirdLabel : "env-b",
          source: "t3_run",
          projectId: null,
          threadId: "shared-thread",
          runId: "shared-run",
          threadRole: "standard",
          provider: "codex",
          title: server,
          status: "completed",
          startedAt: "2026-11-22T09:00:00.000Z",
          endedAt: "2026-11-22T10:00:00.000Z",
          durationMs: 3600000,
          turnCount: 1,
          stats: {
            changedFilesCount: 0,
            commandsCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            estimatedCostUsd: 0,
          },
        }),
      ],
    }));
    const merged = mergeEnvironmentWorklogs({ entriesByEnvironment, mode, timeZone: "UTC" });
    expect(merged.entries).toHaveLength(3);
    expect(merged.blocks).toHaveLength(3);
    for (const block of merged.blocks) {
      expect(getWorklogBlockEntries(merged.entries, block).map((entry) => entry.title)).toEqual([
        block.title,
      ]);
    }
    expect(new Set(merged.blocks.map((block) => block.id)).size).toBe(3);
    expect(merged.dailySummaries[0]?.sliceCount).toBe(3);
    expect(merged.stats.totalEntriesCount).toBe(3);
    const feed = generateWorklogDownload(merged.blocks, {
      primaryEnvironmentId: "env-a",
      timeZone: "UTC",
      generatedAt: 0,
    }).replace(/\r\n /g, "");
    const uids = Object.fromEntries(
      feed
        .split("BEGIN:VEVENT\r\n")
        .slice(1)
        .map((event) => [event.match(/^SUMMARY:(.*)\r$/m)![1], event.match(/^UID:(.*)\r$/m)![1]]),
    );
    expect(uids["[cx] env-a"]).toBe("existing@t3.codes");
    expect(uids["[cx] env-b"]).toMatch(/@env\.t3\.codes$/);
    expect(new Set(Object.values(uids)).size).toBe(3);
  },
);

it.each(["t3_run", "imported_cli"] as const)(
  "preserves mixed stored origins from the primary connection for %s history",
  (source) => {
    const rows = [
      {
        id: "wl-run-one",
        environmentId: "env-local",
        source: "t3_run",
        start: "09:00",
        end: "09:02",
      },
      {
        id: "wl-run-two",
        environmentId: "env-z",
        source,
        start: source === "t3_run" ? "09:03" : "09:01",
        end: source === "t3_run" ? "09:05" : "09:02",
      },
    ].map(({ start, end, ...row }) =>
      decodeWorklogEntry({
        ...row,
        projectId: null,
        threadId: "same-thread",
        runId: row.id,
        threadRole: "standard",
        provider: "codex",
        title: row.id,
        status: "completed",
        startedAt: `2026-11-22T${start}:00.000Z`,
        endedAt: `2026-11-22T${end}:00.000Z`,
        durationMs: source === "imported_cli" && row.source === "imported_cli" ? 60_000 : 120_000,
        turnCount: 1,
        stats: {
          changedFilesCount: 0,
          commandsCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          estimatedCostUsd: 0,
        },
      }),
    );
    for (const mode of ["merged", "raw"] as const) {
      for (const entries of [rows, [...rows].reverse()]) {
        const result = mergeEnvironmentWorklogs({
          entriesByEnvironment: [{ environmentId: EnvironmentId.make("env-z"), entries }],
          filter: { environmentIds: [EnvironmentId.make("env-z")] },
          mode,
          gapToleranceMinutes: 5,
          timeZone: "UTC",
        });
        if (source === "imported_cli") {
          expect(result.entries.map((entry) => entry.id)).toEqual(["wl-run-one", "wl-run-two"]);
        }
        const feed = generateWorklogDownload(result.blocks, {
          primaryEnvironmentId: "env-z",
          timeZone: "UTC",
          generatedAt: 0,
        }).replace(/\r\n /g, "");
        expect(feed.match(/^UID:.*$/gm)).toEqual([
          "UID:wl-run-one@t3.codes",
          "UID:wl-run-two@t3.codes",
        ]);
        expect(
          result.entries.map((entry) => [entry.queriedEnvironmentId, entry.environmentId]),
        ).toEqual([
          ["env-z", "env-local"],
          ["env-z", "env-z"],
        ]);
      }
    }
  },
);
