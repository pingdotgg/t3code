import type { NodeViewRendererProps } from "@tiptap/core";
import { EnvironmentId, type EnvironmentMachineKind } from "@t3tools/contracts";
import { environmentContextRecord } from "@t3tools/shared/composerContextReferences";
import { assert, it } from "@effect/vitest";
import { Laptop, Server, type IconNode } from "lucide";

import { LINUX_PATH } from "../../../lib/machineGlyphs.ts";
import { chipView, type ChipContext } from "./chips.ts";

const record = environmentContextRecord(EnvironmentId.make("env-laptop"), "Laptop");

const drawn = (machine: EnvironmentMachineKind) => {
  const context: ChipContext = {
    state: () => ({
      skills: [],
      models: [],
      records: [{ contextId: record.contextId, title: null, previewUrl: null, machine }],
      locale: undefined,
    }),
    emit: () => undefined,
    citationStart: () => null,
    removeChip: () => undefined,
    isEditable: () => true,
    views: new Set(),
  };
  // A node view reads only the node's type name, attributes and size.
  const node = {
    type: { name: "composer-context-reference" },
    attrs: { kind: "environment", contextId: record.contextId, label: record.label },
    nodeSize: 1,
  };
  const props = { node, getPos: () => 0 } as unknown as NodeViewRendererProps;
  const dom = chipView(props, context).dom;
  if (!(dom instanceof HTMLElement)) throw new Error("chip view without an element");
  return dom.querySelector("svg");
};

it("a machine chip draws its machine kind's glyph, as apps/web's EnvironmentMachineIcon", () => {
  // Each lucide glyph is told apart by its shapes.
  const shapes = (svg: SVGElement | null) =>
    Array.from(svg?.children ?? [], (child) => child.getAttribute("d") ?? child.tagName);
  const lucideShapes = (node: IconNode) =>
    node.map(([tag, attrs]) => (typeof attrs.d === "string" ? attrs.d : tag));
  assert.deepStrictEqual(shapes(drawn("laptop")), lucideShapes(Laptop));
  assert.deepStrictEqual(shapes(drawn("server")), lucideShapes(Server));
  const linux = drawn("linux");
  assert.strictEqual(linux?.getAttribute("viewBox"), "-2 -2 28 28");
  assert.strictEqual(linux?.querySelector("path")?.getAttribute("d"), LINUX_PATH);
  assert.strictEqual(drawn("mac-mini")?.getAttribute("stroke-width"), "1.75");
});
