import { describe, expect, it } from "vite-plus/test";

import {
  escapeIcalText,
  foldIcalLine,
  generateWorklogIcalFeed,
  ICAL_MAX_LINE_OCTETS,
  utf8ByteLength,
} from "./icalGenerator.core.ts";

describe("icalGenerator.core", () => {
  it("keeps generated UIDs unique and stable when original IDs sanitize identically", () => {
    const event = {
      id: "wl-run-x/y",
      provider: "codex",
      title: "Run",
      startedAt: "2026-11-22T09:00:00.000Z",
      endedAt: "2026-11-22T10:00:00.000Z",
    };
    const events = [
      { ...event, environmentId: "a" },
      { ...event, environmentId: "b" },
    ];
    const extra = { ...event, id: "wl-run-x?y", environmentId: "b" };
    const uids = (rows: typeof events) =>
      generateWorklogIcalFeed(rows)
        .replace(/\r\n /g, "")
        .match(/^UID:.*$/gm)!;
    const before = uids(events);
    const during = uids([...events, extra]);
    expect(new Set(during).size).toBe(3);
    expect(during.slice(0, 2)).toEqual(before);
    expect(uids(events)).toEqual(before);
    expect(uids([extra, ...events]).toSorted()).toEqual(during.toSorted());

    const winningEvents = [
      { ...event, environmentId: "a", title: "Slash" },
      { ...event, id: "wl-run-x?y", environmentId: "a", title: "Question" },
      { ...event, environmentId: "b", title: "Peer" },
    ];
    const expected = {
      "SUMMARY:[cx] Slash": "wl-run-x-y@t3.codes",
      "SUMMARY:[cx] Question": "0077006c002d00720075006e002d0078003f0079:env:0061@local.t3.codes",
      "SUMMARY:[cx] Peer": "0077006c002d00720075006e002d0078002f0079:env:0062@env.t3.codes",
    };
    for (const rows of [winningEvents, winningEvents.toReversed()]) {
      for (const localEnvironmentIds of [["a"]]) {
        const feed = generateWorklogIcalFeed(
          rows.map((event) => ({
            ...event,
            uidOwnership: localEnvironmentIds.includes(event.environmentId) ? "legacy" : "scoped",
          })),
        ).replace(/\r\n /g, "");
        const identities = Object.fromEntries(
          feed
            .split("BEGIN:VEVENT\r\n")
            .slice(1)
            .map((vevent) => [
              vevent.match(/^SUMMARY:.*$/m)![0].trimEnd(),
              vevent.match(/^UID:(.*)\r$/m)![1],
            ]),
        );
        expect(identities).toEqual(expected);
      }
    }
  });

  it("scopes every remote UID independently of the responding environments", () => {
    const event = {
      id: "shared",
      provider: "codex",
      title: "Run",
      startedAt: "2026-11-22T09:00:00.000Z",
      endedAt: "2026-11-22T10:00:00.000Z",
    };
    const events = [
      { ...event, environmentId: "env-a" },
      { ...event, environmentId: "env-z" },
      { ...event, id: "unique", environmentId: "env-b" },
    ];
    const uids = (rows: typeof events, localEnvironmentIds: string[] = []) =>
      generateWorklogIcalFeed(
        rows.map((event) => ({
          ...event,
          uidOwnership: localEnvironmentIds.includes(event.environmentId) ? "legacy" : "scoped",
        })),
      )
        .replace(/\r\n /g, "")
        .match(/^UID:.*$/gm)!;
    const initial = uids(events);
    expect(initial.every((uid) => uid.endsWith("@env.t3.codes"))).toBe(true);
    expect(new Set(initial).size).toBe(3);
    for (const row of events) {
      expect(uids([row])).toEqual([initial[events.indexOf(row)]]);
    }
    expect(uids(events.toReversed()).toSorted()).toEqual(initial.toSorted());
    expect(uids(events, ["env-z"])).toEqual([initial[0], "UID:shared@t3.codes", initial[2]]);
    expect(uids([events[1]!], ["env-z"])).toEqual(["UID:shared@t3.codes"]);
    // Legacy callers with no environment identity also retain their existing UID.
    expect(generateWorklogIcalFeed([event])).toContain("UID:shared@t3.codes");
    const reserved = { ...event, id: "shared:env:0065006e0076002d007a", environmentId: "env-z" };
    const withLocal = uids([...events, reserved], ["env-z"]);
    expect(new Set(withLocal).size).toBe(4);
    expect(withLocal.slice(0, events.length)).toEqual(uids(events, ["env-z"]));
  });

  it("escapes backslashes, semicolons, commas, and newlines per RFC 5545", () => {
    const raw = "Fix bug; check A, B\\C\r\nand next line\nend";
    expect(escapeIcalText(raw)).toBe("Fix bug\\; check A\\, B\\\\C\\nand next line\\nend");
  });

  it("folds long lines at <= 75 UTF-8 octets without splitting multi-byte Japanese characters or emojis", () => {
    const japaneseLine =
      "SUMMARY:[cx] エージェント稼働カレンダーのiCal配信と日本語マルチバイト文字の安全な75バイト折返し検証テスト🚀完了";
    const folded = foldIcalLine(japaneseLine, ICAL_MAX_LINE_OCTETS);
    const physicalLines = folded.split("\r\n");

    expect(physicalLines.length).toBeGreaterThan(1);
    for (let i = 0; i < physicalLines.length; i++) {
      const line = physicalLines[i]!;
      expect(utf8ByteLength(line)).toBeLessThanOrEqual(ICAL_MAX_LINE_OCTETS);
      if (i > 0) {
        expect(line.startsWith(" ")).toBe(true);
      }
    }

    // Unfolding (removing CRLF + single space) must restore the exact original Unicode string
    const unfolded = folded.replace(/\r\n /g, "");
    expect(unfolded).toBe(japaneseLine);
  });

  it.each([70, 71, 72, 73, 74, 75])(
    "keeps surrogate-pair emoji whole after %i ASCII octets at the folding boundary",
    (prefixOctets) => {
      const prefix = "a".repeat(prefixOctets);
      const line = `${prefix}🚀${"🚀".repeat(40)}`;
      const folded = foldIcalLine(line);
      const physicalLines = folded.split("\r\n");

      expect(physicalLines[0]).toBe(prefixOctets <= 71 ? `${prefix}🚀` : prefix);
      for (const physicalLine of physicalLines) {
        expect(new TextEncoder().encode(physicalLine).byteLength).toBeLessThanOrEqual(75);
        expect(physicalLine.isWellFormed()).toBe(true);
      }
      expect(folded.replace(/\r\n /g, "")).toBe(line);
    },
  );

  it("generates a valid RFC 5545 VCALENDAR with timezone, per-event status, summary, categories, description, and CRLF endings", () => {
    const ics = generateWorklogIcalFeed(
      [
        {
          id: "wl-101",
          provider: "codex",
          title: "Implement iCal generator; verify UTF-8 folding, escaping",
          startedAt: "2026-11-22T09:00:00.000Z",
          endedAt: "2026-11-22T09:45:00.000Z",
          durationMs: 2_700_000,
          turnCount: 4,
          status: "completed",
          source: "t3_run",
          threadRole: "worker",
          projectTitle: "T3 Code",
          summary: "Implemented RFC 5545 generator with 75-octet folding.",
          stats: {
            changedFilesCount: 3,
            commandsCount: 7,
            inputTokens: 12000,
            outputTokens: 2500,
            cachedTokens: 6000,
            estimatedCostUsd: 0.185,
          },
          threadUrl: "https://app.t3.codes/threads/thread-101",
        },
        {
          id: "wl-102",
          provider: "codex",
          title: "Running turn",
          startedAt: "2026-11-22T09:50:00.000Z",
          endedAt: "2026-11-22T09:55:00.000Z",
          status: "running",
        },
        {
          id: "wl-103",
          provider: "codex",
          title: "Cancelled turn",
          startedAt: "2026-11-22T09:56:00.000Z",
          endedAt: "2026-11-22T09:57:00.000Z",
          status: "cancelled",
        },
      ],
      {
        calendarName: "T3 Worklog",
        timeZone: "Asia/Tokyo",
        generatedAt: "2026-11-22T10:00:00.000Z",
      },
    );

    expect(ics.endsWith("\r\n")).toBe(true);
    const physicalLines = ics.slice(0, -2).split("\r\n");
    for (const line of physicalLines) {
      expect(utf8ByteLength(line)).toBeLessThanOrEqual(ICAL_MAX_LINE_OCTETS);
    }

    const unfolded = ics.replace(/\r\n /g, "");
    expect(unfolded).toContain("BEGIN:VCALENDAR\r\n");
    expect(unfolded).toContain("X-WR-TIMEZONE:Asia/Tokyo\r\n");
    expect(unfolded).toContain("BEGIN:VEVENT\r\n");
    expect(
      unfolded
        .split("BEGIN:VEVENT\r\n")
        .slice(1)
        .map((vevent) => [
          vevent.match(/^UID:(.*)\r\n/m)?.[1],
          vevent.match(/^STATUS:(.*)\r\n/m)?.[1],
        ]),
    ).toEqual([
      ["wl-101@t3.codes", "CONFIRMED"],
      ["wl-102@t3.codes", "TENTATIVE"],
      ["wl-103@t3.codes", "CANCELLED"],
    ]);
    expect(unfolded).toContain("DTSTART:20261122T090000Z\r\n");
    expect(unfolded).toContain("DTEND:20261122T094500Z\r\n");
    expect(unfolded).toContain(
      "SUMMARY:[cx] Implement iCal generator\\; verify UTF-8 folding\\, escaping\r\n",
    );
    expect(unfolded).toContain("CATEGORIES:codex,cx,worker,t3_run,T3 Code\r\n");
    expect(unfolded).toContain("Duration: 45m 00s\\nTurns: 4\\nChanged Files: 3 (Commands: 7)");
    expect(unfolded).toContain("Tokens: in 12000 / out 2500 / cached 6000\\nCost: $0.1850");
    expect(unfolded).toContain("Summary: Implemented RFC 5545 generator with 75-octet folding.");
    expect(unfolded).toContain("Thread URL: https://app.t3.codes/threads/thread-101");
    expect(unfolded).toContain("URL:https://app.t3.codes/threads/thread-101\r\n");
    expect(unfolded).toContain("END:VEVENT\r\nEND:VCALENDAR\r\n");
  });
});

it("separates local sanitization fallbacks from matching peer UIDs through outage and recovery", () => {
  const base = { environmentId: "env-b", provider: "codex", startedAt: 0, endedAt: 1000 };
  const local = [
    { ...base, id: "x/y", title: "Slash", uidOwnership: "legacy" as const },
    { ...base, id: "x?y", title: "Question", uidOwnership: "legacy" as const },
  ];
  const peer = { ...base, id: "x?y", title: "Peer", uidOwnership: "scoped" as const };
  const identities = (events: Parameters<typeof generateWorklogIcalFeed>[0]) =>
    Object.fromEntries(
      generateWorklogIcalFeed(events)
        .replace(/\r\n /g, "")
        .split("BEGIN:VEVENT\r\n")
        .slice(1)
        .map((event) => [event.match(/^SUMMARY:(.*)\r$/m)![1], event.match(/^UID:(.*)\r$/m)![1]]),
    );
  const before = identities([...local, peer]);
  // Base 5a129039b31ca077724688ee9cb03f4607f39fa3 sanitized both IDs
  // to x-y@t3.codes. HEAD preserves the winner and separates the loser.
  expect(before["[cx] Slash"]).toBe("x-y@t3.codes");
  expect(identities([local[1]!])["[cx] Question"]).toBe("x-y@t3.codes");
  expect(new Set(Object.values(before)).size).toBe(3);
  expect(before["[cx] Question"]).toMatch(/@local\.t3\.codes$/);
  expect(identities(local)).toEqual({
    "[cx] Slash": before["[cx] Slash"],
    "[cx] Question": before["[cx] Question"],
  });
  expect(identities([peer])["[cx] Peer"]).toBe(before["[cx] Peer"]);
  expect(identities([peer, ...local])).toEqual(before);
});
