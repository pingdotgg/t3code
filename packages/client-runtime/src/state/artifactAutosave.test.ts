import { type Artifact, ArtifactId, type ArtifactVersion } from "@t3tools/contracts/artifacts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type ArtifactEditStatus,
  type ArtifactSaveResult,
  createArtifactAutosave,
} from "./artifactAutosave.ts";

const version = (number: number, file = `file-${number}`): ArtifactVersion => ({
  version: number,
  attachmentId: file,
  fileName: "letter.docx",
  mimeType: "application/octet-stream",
  sizeBytes: 10,
  author: "user",
  note: null,
  createdAt: `2026-01-01T00:00:0${number}.000Z`,
});
const holding = (latest: ArtifactVersion): Artifact => ({
  id: ArtifactId.make("a"),
  title: "Letter",
  threadId: null,
  projectId: null,
  createdAt: latest.createdAt,
  updatedAt: latest.createdAt,
  latest,
  versions: [latest],
});

/** An editor, and a server that answers each save only when told to. */
function setup() {
  const editor = { text: "" };
  const statuses: Array<ArtifactEditStatus["step"]> = [];
  const saves: Array<{
    readonly base: string;
    readonly text: string;
    readonly answer: (result: ArtifactSaveResult) => Promise<void>;
  }> = [];
  const autosave = createArtifactAutosave<string>({
    base: version(1),
    read: async () => editor.text,
    save: (base, text) =>
      new Promise((resolve) => {
        saves.push({
          base: base.attachmentId,
          text,
          answer: async (result) => {
            resolve(result);
            await vi.advanceTimersByTimeAsync(0);
          },
        });
      }),
    onStatus: ({ step }) => statuses.push(step),
  });
  const type = (text: string) => {
    editor.text = text;
    autosave.changed();
  };
  return { autosave, editor, saves, statuses, type };
}
const saved = (number: number, file?: string): ArtifactSaveResult => ({
  status: "saved",
  artifact: holding(version(number, file)),
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("createArtifactAutosave", () => {
  it("saves after a pause, and typing during a save goes into the next one", async () => {
    const { saves, statuses, type } = setup();
    type("a");
    await vi.advanceTimersByTimeAsync(600);
    type("ab");
    await vi.advanceTimersByTimeAsync(600);
    expect(saves).toHaveLength(0);
    expect(statuses).toEqual(["saving"]);
    await vi.advanceTimersByTimeAsync(400);
    type("abc");
    await saves[0]!.answer(saved(2));
    expect(statuses.at(-1)).toBe("saving");
    await vi.advanceTimersByTimeAsync(1_000);
    await saves[1]!.answer(saved(2, "file-2b"));

    expect(saves.map(({ base, text }) => [base, text])).toEqual([
      ["file-1", "ab"],
      ["file-2", "abc"],
    ]);
    expect(statuses.at(-1)).toBe("saved");
  });

  it("does not wait for a pause that never comes", async () => {
    const { saves, type } = setup();
    for (let second = 0; second < 32; second += 1) {
      type(`${second}`);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(saves).toHaveLength(1);
  });

  it("keeps trying while the machine is out of reach", async () => {
    const { autosave, saves, statuses, type } = setup();
    type("a");
    const done = autosave.flush();
    await vi.advanceTimersByTimeAsync(0);
    await saves[0]!.answer({ status: "failed", error: new Error("offline") });
    expect(await done).toBeNull();
    expect(statuses.at(-1)).toBe("failed");
    await vi.advanceTimersByTimeAsync(5_000);
    await saves[1]!.answer(saved(2));
    expect(statuses.at(-1)).toBe("saved");
    expect((await autosave.flush())?.version).toBe(2);
  });

  it("reads the editor before it closes, even with a save under way", async () => {
    const { autosave, editor, saves, type } = setup();
    type("a");
    void autosave.flush();
    await vi.advanceTimersByTimeAsync(0);
    type("ab");
    const closed = autosave.close();
    editor.text = "the next document";
    await saves[0]!.answer(saved(2));
    await saves[1]!.answer(saved(2, "file-2b"));

    expect(saves.map(({ text }) => text)).toEqual(["a", "ab"]);
    expect((await closed)?.attachmentId).toBe("file-2b");
  });

  it("stops at a newer version until the person chooses, and leaving keeps both", async () => {
    const { autosave, saves, statuses, type } = setup();
    type("mine");
    void autosave.flush();
    await vi.advanceTimersByTimeAsync(0);
    await saves[0]!.answer({ status: "conflict", newest: version(2) });
    type("mine too");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(saves).toHaveLength(1);
    expect(statuses.at(-1)).toBe("conflict");

    const closed = autosave.close();
    await vi.advanceTimersByTimeAsync(0);
    await saves[1]!.answer({ status: "conflict", newest: version(3) });
    await saves[2]!.answer(saved(4));
    expect(saves.slice(1).map(({ base, text }) => [base, text])).toEqual([
      ["file-2", "mine too"],
      ["file-3", "mine too"],
    ]);
    expect((await closed)?.version).toBe(4);
  });

  it("saves nothing after the person drops their text", async () => {
    const { autosave, saves, type } = setup();
    type("mine");
    autosave.discard();
    await vi.advanceTimersByTimeAsync(20_000);
    await autosave.close();
    expect(saves).toHaveLength(0);
  });
});
