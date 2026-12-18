// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test reads its fixture from disk.
import * as NodeFSP from "node:fs/promises";

import { expect, it } from "vite-plus/test";
import { renderDiagramTargets } from "./diagram.ts";

import {
  anchorPathSide,
  anchorTrust,
  decodeReviewGraph,
  graphProvenance,
  reviewAnchorPosition,
  sourceAnchors,
} from "./graph.ts";

const fixture = await NodeFSP.readFile(
  new URL("../examples/review.graph.json", import.meta.url),
  "utf8",
);
const reviewUrl = "https://github.com/example/billing/pull/42";

function fixtureGraph() {
  const result = decodeReviewGraph(fixture);
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error("unreachable");
  return result.graph;
}

it("draws the available lenses using the upstream GraphDoc renderer", () => {
  const { doc, lenses } = fixtureGraph();
  expect(lenses).toEqual(["architecture", "data-flow", "data-model"]);
  const labels = ["Invoice handler", "Delivery requested", "Delivery attempts"];
  for (const [index, lens] of lenses.entries()) {
    const { height, width, src } = renderDiagramTargets(doc, lens);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    const svg = decodeURIComponent(src.slice(src.indexOf(",") + 1));
    const label = labels[index];
    expect(label).toBeDefined();
    expect(svg).toContain(label);
    expect(svg).not.toContain("<animateMotion");
  }
});

it("refuses invalid graph references and distinguishes unsupported versions", () => {
  const invalid = fixture.replace('"to": "delivery-worker"', '"to": "unknown-worker"');
  expect(decodeReviewGraph(invalid).status).toBe("invalid");
  expect(decodeReviewGraph(fixture.replace('"0.3.1"', '"9.0.0"')).status).toBe("unsupported");
  expect(decodeReviewGraph("{").status).toBe("invalid");
});

it("uses the public file references and keeps line jumps bound to graph provenance", () => {
  const { doc } = fixtureGraph();
  expect(sourceAnchors(doc, "architecture").map(({ path, position }) => [path, position])).toEqual([
    ["src/invoice.ts", { side: "right", line: 12 }],
    ["src/worker.ts", { side: "right", line: 3 }],
    ["src/legacy-mailer.ts", { side: "left", line: 7 }],
  ]);
  expect(sourceAnchors(doc, "data-flow")[0]?.path).toBe("src/invoice.ts");
  expect(sourceAnchors(doc, "data-model")[0]?.path).toBe("db/0042_delivery_attempts.sql");
  expect(graphProvenance(doc, reviewUrl, doc.provenance.head.sha)).toBe("matched");
  expect(graphProvenance(doc, reviewUrl, doc.provenance.base.sha)).toBe("stale");
  expect(graphProvenance(doc, reviewUrl.replace("42", "43"), doc.provenance.head.sha)).toBe(
    "different-review",
  );
});

const headSha = "2222222222222222222222222222222222222222";
const baseSha = "1111111111111111111111111111111111111111";

function architectureAnchors(text: string) {
  const result = decodeReviewGraph(text);
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error("unreachable");
  return { doc: result.graph.doc, anchors: sourceAnchors(result.graph.doc, "architecture") };
}

it("keeps exact head lines on a matched head and degrades base lines to file-only", () => {
  const { doc, anchors } = architectureAnchors(fixture);
  const trust = anchorTrust(doc, headSha);
  expect(trust).toEqual({ headMatches: true, baseMatches: false });
  expect(anchors.map((anchor) => reviewAnchorPosition(anchor, trust))).toEqual([
    { side: "right", line: 12 },
    { side: "right", line: 3 },
    undefined,
  ]);
});

it("keeps base lines only when the base revision is proven", () => {
  const { doc, anchors } = architectureAnchors(fixture);
  const trust = anchorTrust(doc, headSha, baseSha);
  expect(trust).toEqual({ headMatches: true, baseMatches: true });
  expect(anchors.map((anchor) => reviewAnchorPosition(anchor, trust))).toEqual([
    { side: "right", line: 12 },
    { side: "right", line: 3 },
    { side: "left", line: 7 },
  ]);
  expect(anchorTrust(doc, headSha, "3333333333333333333333333333333333333333")).toEqual({
    headMatches: true,
    baseMatches: false,
  });
});

it("drops head lines on a stale head while a proven base keeps its own lines", () => {
  const { doc, anchors } = architectureAnchors(fixture);
  const trust = anchorTrust(doc, "3333333333333333333333333333333333333333", baseSha);
  expect(trust).toEqual({ headMatches: false, baseMatches: true });
  expect(anchors.map((anchor) => reviewAnchorPosition(anchor, trust))).toEqual([
    undefined,
    undefined,
    { side: "left", line: 7 },
  ]);
});

it("keeps file-only anchors file-only and reports the side their path resolves to", () => {
  const fileOnly = fixture.replace(
    '"files": [{ "path": "src/invoice.ts", "startLine": 12 }]',
    '"files": [{ "path": "src/invoice.ts" }]',
  );
  const { doc, anchors } = architectureAnchors(fileOnly);
  expect(anchors[0]).toEqual({ label: "Invoice handler", path: "src/invoice.ts" });
  expect(reviewAnchorPosition(anchors[0]!, anchorTrust(doc, headSha))).toBeUndefined();
  expect(anchorPathSide(anchors[0]!)).toBe("right");
});

it("resolves renamed-file base anchors to the previous path on the left side", () => {
  const renamed = fixture.replace(
    '"files": [{ "path": "src/legacy-mailer.ts", "startLine": 7 }]',
    '"files": [{ "path": "src/legacy-mailer.ts", "startLine": 7, "revision": "base" }]',
  );
  const { doc, anchors } = architectureAnchors(renamed);
  const base = anchors.find((anchor) => anchor.path === "src/legacy-mailer.ts");
  expect(base).toEqual({
    label: "Inline mailer",
    path: "src/legacy-mailer.ts",
    position: { side: "left", line: 7 },
  });
  expect(anchorPathSide(base!)).toBe("left");
  expect(reviewAnchorPosition(base!, anchorTrust(doc, headSha))).toBeUndefined();
  expect(reviewAnchorPosition(base!, anchorTrust(doc, headSha, baseSha))).toEqual({
    side: "left",
    line: 7,
  });
  const fileOnly = architectureAnchors(renamed.replace('"startLine": 7, ', "")).anchors.find(
    (anchor) => anchor.path === "src/legacy-mailer.ts",
  );
  expect(fileOnly).toEqual({
    label: "Inline mailer",
    path: "src/legacy-mailer.ts",
    pathSide: "left",
  });
  expect(anchorPathSide(fileOnly!)).toBe("left");
  expect(reviewAnchorPosition(fileOnly!, anchorTrust(doc, headSha, baseSha))).toBeUndefined();
});
