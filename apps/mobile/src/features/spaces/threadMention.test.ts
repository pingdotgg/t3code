import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlock, SpaceKnownMark } from "@t2code/contracts/spaces";
import { SpaceBlockId } from "@t2code/contracts/spaces";
import { expect, it } from "vite-plus/test";
import { nativeDocumentForSpaceBlock } from "./nativeSpacesAdapter";
import { openableThreadMention } from "./threadMention";

const target = { environmentId: EnvironmentId.make("env-a"), threadId: ThreadId.make("thread-1") };
const mark: SpaceKnownMark = { type: "thread_mention", version: 1, target };

it("opens a mentioned session only when its environment is connected", () => {
  expect(openableThreadMention([mark], new Set([target.environmentId]))).toEqual(target);
  expect(openableThreadMention([mark], new Set([EnvironmentId.make("env-b")]))).toBeNull();
  expect(openableThreadMention([mark], new Set())).toBeNull();
});

it("leaves runs without a thread mention as plain text", () => {
  const bold: SpaceKnownMark = { type: "bold", version: 1 };
  expect(openableThreadMention([bold], new Set([target.environmentId]))).toBeNull();
  expect(openableThreadMention([], new Set([target.environmentId]))).toBeNull();
});

it("keeps blocks with a session mention read-only on mobile", () => {
  const block: SpaceBlock = {
    id: SpaceBlockId.make("block"),
    type: "paragraph",
    version: 1,
    parentId: null,
    order: "40000000000000000000000000000000",
    content: { runs: [{ text: "Session", marks: [mark] }] },
  };
  expect(nativeDocumentForSpaceBlock(block)).toBeNull();
});
