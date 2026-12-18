// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test reads its fixture from disk.
import * as NodeFSP from "node:fs/promises";

import { render } from "@coldtea/pr-lens-renderer";
import { parseGraphDoc, type GraphDoc } from "@coldtea/pr-lens-schema";
import { expect, it } from "vite-plus/test";

import { diagramBands, renderDiagramTargets } from "./diagram.ts";

const fixture = JSON.parse(
  await NodeFSP.readFile(new URL("../examples/review.graph.json", import.meta.url), "utf8"),
) as GraphDoc;

function targets(doc: GraphDoc, lens: "architecture" | "data-flow" | "data-model") {
  return renderDiagramTargets(parseGraphDoc(doc), lens);
}

function withEdgeFiles(labelled: boolean): GraphDoc {
  const doc = structuredClone(fixture);
  doc.edges[0]!.files = [{ path: "src/queue.ts", startLine: 20 }];
  if (!labelled) delete doc.edges[0]!.label;
  return doc;
}

it("places a click target exactly where the renderer drew each citable shape", () => {
  const doc = withEdgeFiles(true);
  const diagram = targets(doc, "architecture");
  expect(diagram.targets.map(({ key, label }) => [key, label])).toEqual([
    ["node:invoice-handler", "Invoice handler"],
    ["node:delivery-worker", "Delivery worker"],
    ["node:legacy-mailer", "Inline mailer"],
    ["edge:enqueue", "Queue delivery"],
  ]);
  const { atlas } = render(parseGraphDoc(doc), { lens: "architecture", theme: "neutral" });
  for (const target of diagram.targets) {
    const drawn = target.key.startsWith("node:")
      ? atlas.nodes[target.key.slice(5)]
      : atlas.routes[target.key.slice(5)]?.label;
    expect(target.box).toEqual(drawn);
  }
  expect(diagram.targets[0]?.anchors).toEqual([
    { label: "Invoice handler", path: "src/invoice.ts", position: { side: "right", line: 12 } },
  ]);
  expect(diagram.src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
});

it("targets an edge by its label pill, never by the box that spans the cards it crosses", () => {
  const labelled = targets(withEdgeFiles(true), "architecture");
  const pill = labelled.targets.find((target) => target.key === "edge:enqueue")?.box;
  expect(pill).toMatchObject({ width: 83.72, height: 15 });
  const unlabelled = targets(withEdgeFiles(false), "architecture");
  expect(unlabelled.targets.map((target) => target.key)).not.toContain("edge:enqueue");
  expect(unlabelled.targets).toHaveLength(3);
  expect(unlabelled.anchors.some((anchor) => anchor.path === "src/queue.ts")).toBe(true);
});

it("splits a shape citing several files into bands that tile the shape", () => {
  const doc = structuredClone(fixture);
  doc.nodes[0]!.files.push({ path: "src/invoice.test.ts" });
  const diagram = targets(doc, "architecture");
  const handler = diagram.targets.find((target) => target.key === "node:invoice-handler");
  expect(handler?.anchors.map((anchor) => anchor.path)).toEqual([
    "src/invoice.ts",
    "src/invoice.test.ts",
  ]);
  const bands = diagramBands(handler!, diagram);
  expect(bands.map((band) => band.label)).toEqual([
    "Invoice handler: src/invoice.ts (1 of 2)",
    "Invoice handler: src/invoice.test.ts (2 of 2)",
  ]);
  const [first, second] = bands;
  expect(first!.rect.left).toBe(second!.rect.left);
  expect(first!.rect.width).toBe(second!.rect.width);
  expect(first!.rect.height).toBe(second!.rect.height);
  const top = (rect: { readonly top: string }) => Number.parseFloat(rect.top);
  const height = (rect: { readonly height: string }) => Number.parseFloat(rect.height);
  expect(top(first!.rect) + height(first!.rect)).toBeCloseTo(top(second!.rect), 6);
  expect(top(second!.rect) + height(second!.rect)).toBeCloseTo(
    ((handler!.box.y + handler!.box.height) / diagram.height) * 100,
    6,
  );
  const single = diagramBands(diagram.targets[1]!, diagram);
  expect(single).toHaveLength(1);
  expect(single[0]!.label).toBe("Delivery worker");
});

it("uses each lens's own atlas and skips shapes that cite no file", () => {
  expect(targets(fixture, "data-flow").targets.map(({ key, label }) => [key, label])).toEqual([
    ["message:deliver:send", "Delivery requested"],
  ]);
  expect(targets(fixture, "data-model").targets.map(({ key, label }) => [key, label])).toEqual([
    ["table:delivery-attempts", "Delivery attempts"],
  ]);
  const noFiles = structuredClone(fixture);
  for (const node of noFiles.nodes) node.files = [];
  for (const flow of noFiles.flows) for (const message of flow.messages) message.files = [];
  for (const table of noFiles.dataModel!.tables) table.files = [];
  expect(targets(noFiles, "architecture").targets).toEqual([]);
  expect(targets(noFiles, "data-flow").targets).toEqual([]);
  expect(targets(noFiles, "data-model").targets).toEqual([]);

  const scoped = parseGraphDoc({
    ...fixture,
    views: [
      {
        id: "handler-only",
        title: "Handler",
        lens: "architecture",
        scope: { kind: "selection", nodes: ["invoice-handler"] },
      },
    ],
  });
  const diagram = renderDiagramTargets(scoped, "architecture", {
    kind: "view",
    view: "handler-only",
  });
  expect(diagram.anchors.map((anchor) => anchor.path)).toEqual(["src/invoice.ts"]);
  expect(diagram.targets.map((target) => target.key)).toEqual(["node:invoice-handler"]);
});
