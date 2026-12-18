import { render, renderFlow, type Box, type RenderAtlas } from "@coldtea/pr-lens-renderer";
import type { GraphDoc, Lens } from "@coldtea/pr-lens-schema";

import { anchorPathSide, sourceAnchors, type Anchor } from "./graph.ts";

/** One clickable shape on a diagram: where it landed and every source location it cites. */
export interface DiagramTarget {
  readonly key: string;
  readonly label: string;
  readonly box: Box;
  readonly anchors: readonly Anchor[];
}

export interface Diagram {
  readonly src: string;
  readonly width: number;
  readonly height: number;
  readonly anchors: readonly Anchor[];
  /** Shapes the renderer placed that cite at least one file, in document order. */
  readonly targets: readonly DiagramTarget[];
}

export { findView } from "@coldtea/pr-lens-renderer";

interface Placed {
  readonly key: string;
  readonly label: string;
  readonly box: Box | undefined;
  readonly rendered: boolean;
  /** A document holding only this source, so its anchors come from the same rule as the list. */
  readonly doc: GraphDoc;
}

/**
 * The shapes a lens draws that can cite files, each paired with its atlas box.
 *
 * An edge's atlas box spans every card a bent arrow passes, so an edge is only
 * a target where the renderer placed its label pill; otherwise it has no honest
 * click target and the Source locations list covers it instead.
 */
function placedSources(doc: GraphDoc, lens: Lens, atlas: RenderAtlas): readonly Placed[] {
  if (lens === "architecture") {
    return [
      ...doc.nodes.map((node) => ({
        key: `node:${node.id}`,
        label: node.label,
        box: atlas.nodes[node.id],
        rendered: atlas.nodes[node.id] !== undefined,
        doc: { ...doc, nodes: [node], edges: [] },
      })),
      ...doc.edges.map((edge) => ({
        key: `edge:${edge.id}`,
        label: edge.label ?? edge.id,
        box: atlas.routes[edge.id]?.label,
        rendered: atlas.routes[edge.id] !== undefined,
        doc: { ...doc, nodes: [], edges: [edge] },
      })),
    ];
  }
  if (lens === "data-flow") {
    return doc.flows.flatMap((flow) =>
      flow.messages.map((message) => ({
        key: `message:${flow.id}:${message.id}`,
        label: message.label,
        box: atlas.messages[flow.id]?.[message.id],
        rendered: atlas.messages[flow.id]?.[message.id] !== undefined,
        doc: { ...doc, flows: [{ ...flow, messages: [message] }] },
      })),
    );
  }
  const tables = doc.dataModel?.tables ?? [];
  return tables.map((table) => ({
    key: `table:${table.id}`,
    label: table.label,
    box: atlas.tables[table.id],
    rendered: atlas.tables[table.id] !== undefined,
    doc: { ...doc, dataModel: { ...doc.dataModel!, tables: [table] } },
  }));
}

function onCanvas(box: Box, width: number, height: number): boolean {
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.x >= 0 &&
    box.y >= 0 &&
    box.x + box.width <= width &&
    box.y + box.height <= height
  );
}

/** Draws a lens with the upstream renderer and reports where its citable shapes landed. */
export function renderDiagramTargets(
  doc: GraphDoc,
  lens: Lens,
  stage?: import("@coldtea/pr-lens-schema").StepStage,
): Diagram {
  const staticDoc = {
    ...doc,
    edges: doc.edges.map((edge) => ({ ...edge, animated: false })),
    flows: doc.flows.map((flow) => ({
      ...flow,
      messages: flow.messages.map((message) => ({ ...message, animated: false })),
    })),
  };
  const flow =
    stage?.kind === "flow" ? staticDoc.flows.find((entry) => entry.id === stage.flow) : undefined;
  const { svg, width, height, atlas } = flow
    ? renderFlow(staticDoc, flow, "neutral")
    : render(staticDoc, {
        lens,
        theme: "neutral",
        ...(stage?.kind === "view" ? { view: stage.view } : {}),
      });
  const targets: DiagramTarget[] = [];
  const anchors = new Map<string, Anchor>();
  for (const placed of placedSources(staticDoc, lens, atlas)) {
    if (!placed.rendered) continue;
    const source = sourceAnchors(placed.doc, lens);
    for (const anchor of source) {
      const key = JSON.stringify([anchor.path, anchorPathSide(anchor), anchor.position?.line]);
      if (!anchors.has(key)) anchors.set(key, anchor);
    }
    if (placed.box === undefined || !onCanvas(placed.box, width, height)) continue;
    if (source.length === 0) continue;
    targets.push({ key: placed.key, label: placed.label, box: placed.box, anchors: source });
  }
  return {
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.toWellFormed())}`,
    width,
    height,
    anchors: [...anchors.values()],
    targets,
  };
}

export interface Rect {
  readonly left: string;
  readonly top: string;
  readonly width: string;
  readonly height: string;
}

/** Atlas units to percentages of the picture, so the overlay tracks however the image scales. */
function toRect(box: Box, width: number, height: number): Rect {
  const percent = (part: number, whole: number) => `${(part / whole) * 100}%`;
  return {
    left: percent(box.x, width),
    top: percent(box.y, height),
    width: percent(box.width, width),
    height: percent(box.height, height),
  };
}

/** One click target on the overlay: a rectangle of the picture and the anchor it reveals. */
export interface DiagramBand {
  readonly key: string;
  readonly label: string;
  readonly rect: Rect;
  readonly anchor: Anchor;
}

/**
 * Lays a target's anchors over its shape. A shape citing one file is one target
 * covering the whole shape; one citing several is split into equal horizontal
 * bands so every file keeps a target inside the shape it belongs to.
 */
export function diagramBands(target: DiagramTarget, diagram: Diagram): readonly DiagramBand[] {
  const { anchors, box } = target;
  return anchors.map((anchor, index) => {
    const bandHeight = box.height / anchors.length;
    return {
      key: `${target.key}:${index}`,
      label:
        anchors.length === 1
          ? target.label
          : `${target.label}: ${anchor.path} (${index + 1} of ${anchors.length})`,
      rect: toRect(
        { x: box.x, y: box.y + bandHeight * index, width: box.width, height: bandHeight },
        diagram.width,
        diagram.height,
      ),
      anchor,
    };
  });
}
