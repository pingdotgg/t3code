import { SpacePageCreateInput } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { STARTER_TEMPLATES, buildStarterBlocks } from "./starterTemplates";

const input = (blocks: ReturnType<typeof buildStarterBlocks>) => ({
  environmentId: "environment",
  mutationId: "mutation",
  receiptEpoch: "epoch",
  spaceId: "space",
  baseRootOrderRevision: 0,
  title: "Starter",
  blocks,
});

const decodeInput = Schema.decodeSync(SpacePageCreateInput);

it("builds valid, bounded core blocks for every starter", () => {
  for (const starter of STARTER_TEMPLATES) {
    let next = 0;
    const blocks = buildStarterBlocks(starter, () => `block-${++next}`);
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.length).toBeLessThanOrEqual(30);
    expect(new Set(blocks.map((block) => block.id)).size).toBe(blocks.length);
    expect(blocks.map((block) => block.order)).toEqual(
      blocks.map((block) => block.order).toSorted(),
    );
    expect(blocks.every((block) => block.parentId === null && block.version === 1)).toBe(true);
    expect(() => decodeInput(input(blocks))).not.toThrow();
  }
});

it("mints fresh block ids for every creation from the same starter", () => {
  const [starter] = STARTER_TEMPLATES;
  let next = 0;
  const first = buildStarterBlocks(starter!, () => `block-${++next}`);
  const second = buildStarterBlocks(starter!, () => `block-${++next}`);
  expect(first.some((block) => second.some((other) => other.id === block.id))).toBe(false);
});

it("writes the translated copy into the blocks", () => {
  const decisions = STARTER_TEMPLATES.find((starter) => starter.id === "decision-log");
  let next = 0;
  const blocks = buildStarterBlocks(
    decisions!,
    () => `block-${++next}`,
    (message) => `<${message}>`,
  );
  expect(blocks.some((block) => block.type === "callout")).toBe(true);
  const texts = blocks.flatMap(
    (block) => JSON.stringify(block.content).match(/"text":"[^"]*"/g) ?? [],
  );
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.every((text) => text.startsWith('"text":"<'))).toBe(true);
});
