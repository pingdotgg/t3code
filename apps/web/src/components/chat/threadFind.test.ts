import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildThreadFindInput,
  nextThreadFindAnnouncement,
  type ThreadFindAnnouncement,
} from "./threadFind";

type Step = Omit<ThreadFindAnnouncement, "provisional"> & { readonly provisional?: boolean };

function replay(steps: readonly Step[]) {
  let current: ThreadFindAnnouncement | null = null;
  const spoken: string[] = [];
  for (const step of steps) {
    const next = nextThreadFindAnnouncement(current, { provisional: false, ...step });
    if (next.text !== (current?.text ?? "")) spoken.push(next.text);
    current = next;
  }
  return spoken;
}

describe("nextThreadFindAnnouncement", () => {
  it("speaks each settled search or step once and stays silent through streamed refreshes", () => {
    expect(
      replay([
        { navigationId: 1, text: "Searching…", settled: true, provisional: true },
        { navigationId: 1, text: "1/…", settled: false },
        { navigationId: 1, text: "1/3", settled: true },
        { navigationId: 1, text: "1/…", settled: false },
        { navigationId: 1, text: "1/4", settled: true },
        { navigationId: 2, text: "1/4", settled: false },
        { navigationId: 2, text: "2/4", settled: true },
        { navigationId: 2, text: "2/5", settled: true },
      ]),
    ).toEqual(["Searching…", "1/3", "2/4"]);
  });

  it("speaks a failure and the result of retrying it", () => {
    expect(
      replay([
        { navigationId: 1, text: "Search failed", settled: true, provisional: true },
        { navigationId: 1, text: "1/3", settled: true },
        { navigationId: 1, text: "1/4", settled: true },
      ]),
    ).toEqual(["Search failed", "1/3"]);
  });

  it("speaks a new search that ends on the same count as the last one", () => {
    expect(
      replay([
        { navigationId: 1, text: "Searching…", settled: true, provisional: true },
        { navigationId: 1, text: "0/0", settled: true },
        { navigationId: 2, text: "Searching…", settled: true, provisional: true },
        { navigationId: 2, text: "0/0", settled: true },
      ]),
    ).toEqual(["Searching…", "0/0", "Searching…", "0/0"]);
  });
});

describe("buildThreadFindInput", () => {
  const threadId = ThreadId.make("thread-find-input");
  const providerInstanceId = ProviderInstanceId.make("claudeAgent");
  const skills = [{ name: "file-pr", displayName: "File PR" }];

  it("omits skills when the server resolves them from its catalog", () => {
    const input = buildThreadFindInput({
      threadId,
      query: "File PR",
      theme: "dark",
      start: undefined,
      offset: 0,
      skills,
      serverSkills: true,
      providerInstanceId,
      noneSelectedLabel: "Nichts ausgewählt",
    });
    expect(input).toEqual({
      threadId,
      query: "File PR",
      theme: "dark",
      noneSelectedLabel: "Nichts ausgewählt",
      providerInstanceId,
    });
    expect("skills" in input).toBe(false);
  });

  it("retains legacy skills upload for older servers", () => {
    const input = buildThreadFindInput({
      threadId,
      query: "File PR",
      theme: "light",
      start: { entryId: "entry-1", occurrence: 2 },
      offset: 1,
      skills,
      serverSkills: false,
      providerInstanceId,
      noneSelectedLabel: "Nichts ausgewählt",
    });
    expect(input).toEqual({
      threadId,
      query: "File PR",
      theme: "light",
      noneSelectedLabel: "Nichts ausgewählt",
      start: { entryId: "entry-1", occurrence: 2 },
      offset: 1,
      skills,
    });
    expect("providerInstanceId" in input).toBe(false);
  });
});
