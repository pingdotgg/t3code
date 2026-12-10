import { SpaceKnownBlock } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildStarterBlocks, STARTER_TEMPLATES } from "./starterTemplates";

const decodeKnownBlock = Schema.decodeUnknownSync(SpaceKnownBlock);

describe("starter templates", () => {
  it.each(STARTER_TEMPLATES)("builds valid, ordered blocks for $id", (starter) => {
    const blocks = buildStarterBlocks(starter);
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.length).toBeLessThanOrEqual(30);
    for (const block of blocks) decodeKnownBlock(block);
    const orders = blocks.map((block) => block.order);
    expect(orders).toEqual(orders.toSorted());
    expect(new Set(orders).size).toBe(orders.length);
  });

  it("mints new block ids on every build so a second page from one starter does not collide", () => {
    const [starter] = STARTER_TEMPLATES;
    if (!starter) throw new Error("no starters");
    const first = buildStarterBlocks(starter).map((block) => block.id);
    const second = buildStarterBlocks(starter).map((block) => block.id);
    expect(new Set([...first, ...second]).size).toBe(first.length * 2);
  });
});
