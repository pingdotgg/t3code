import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  threadLinkCandidates,
  threadLinkMatcher,
  threadLinkPickerNotice,
} from "./threadLinkPicker.ts";

it.each([
  ["cafe", "Café planning", undefined],
  ["café", "Café planning", undefined],
  ["ışık", "Işık planı", "tr-TR"],
  ["ΒΑΣ", "ΒΑΣΗ", undefined],
  ["كتاب", "كِتَاب", undefined],
  ["demo redirect login", "Fix login redirect demo", undefined],
])("matches %s against %s", (query, text, locale) => {
  expect(threadLinkMatcher(query, locale)(text)).toBeTruthy();
});

it("tells when the only matching active threads are on other environments", () => {
  const here = EnvironmentId.make("environment-here");
  const remote = EnvironmentId.make("environment-remote");
  const thread = (environmentId: EnvironmentId, title: string, archivedAt: string | null) => ({
    environmentId,
    title,
    archivedAt,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const threads = [
    thread(here, "Release notes", null),
    thread(here, "Deploy fix", "2026-12-01T00:00:00.000Z"),
    thread(remote, "Deploy fix", null),
    thread(remote, "Old plan", "2026-12-01T00:00:00.000Z"),
  ];
  const search = (query: string, among = threads) => {
    const matches = threadLinkMatcher(query);
    return threadLinkCandidates(among, here, (candidate) => matches(candidate.title));
  };

  expect(search("deploy")).toEqual({ candidates: [], matchesElsewhere: true });
  expect(search("old plan")).toEqual({ candidates: [], matchesElsewhere: false });
  expect(search("release")).toEqual({ candidates: [threads[0]], matchesElsewhere: false });
  expect(search("release plan")).toEqual({ candidates: [], matchesElsewhere: false });
  expect(search("＂")).toEqual({ candidates: [], matchesElsewhere: false });
  expect(search("  ")).toEqual({ candidates: [threads[0]], matchesElsewhere: false });
  const newer = { ...thread(here, "Fixtures login", null), updatedAt: "2026-12-02" };
  expect(search("fix login", [newer, thread(here, "Fix login", null)]).candidates[1]).toBe(newer);
});

it("keeps searching until other environments answer, unless a match there already explains it", () => {
  const notice = (input: Partial<Parameters<typeof threadLinkPickerNotice>[0]>) =>
    threadLinkPickerNotice({
      localPending: false,
      localFailed: false,
      otherPending: false,
      matchesElsewhere: false,
      ...input,
    });
  expect(notice({ localPending: true, matchesElsewhere: true })).toBe("searching");
  expect(notice({ localFailed: true, otherPending: true })).toBe("failed");
  expect(notice({ otherPending: true })).toBe("searching");
  expect(notice({ otherPending: true, matchesElsewhere: true })).toBe("elsewhere");
  expect(notice({})).toBe("none");
});
