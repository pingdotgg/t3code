import { watchSlowAttachment } from "@t3tools/client-runtime/state/attachments";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";

interface AttachmentLoad {
  /** Read on every publish: an import follows its draft's content to another draft. */
  readonly draftKey: () => string;
  readonly abandon: () => void;
}

const slowLoads = new Set<AttachmentLoad>();

/** Drafts with an accepted attachment load that has run long enough to need explaining. */
export const slowAttachmentLoadsAtom = Atom.make<Record<string, true>>({}).pipe(Atom.keepAlive);

export function publishSlowAttachmentLoads(): void {
  const shown = Object.keys(appAtomRegistry.get(slowAttachmentLoadsAtom));
  const keys = new Set([...slowLoads].map((load) => load.draftKey()));
  if (shown.length === keys.size && shown.every((key) => keys.has(key))) return;
  appAtomRegistry.set(
    slowAttachmentLoadsAtom,
    Object.fromEntries([...keys].map((key) => [key, true as const])),
  );
}

/**
 * Call once the user has accepted an attachment (a paste, a picker selection), never for a picker
 * that is still open. The returned function ends the watch: call it when the load settles or its
 * draft is discarded. `abandon` runs if the user stops waiting, and must drop the load's result.
 */
export function watchAttachmentLoad(draftKey: () => string, abandon: () => void): () => void {
  const load = { draftKey, abandon };
  const stopWatch = watchSlowAttachment(() => {
    slowLoads.add(load);
    publishSlowAttachmentLoads();
  });
  return () => {
    stopWatch();
    if (slowLoads.delete(load)) publishSlowAttachmentLoads();
  };
}

function takeSlowLoads(draftKey: string) {
  const taken = [...slowLoads].filter((load) => load.draftKey() === draftKey);
  for (const load of taken) slowLoads.delete(load);
  publishSlowAttachmentLoads();
  return taken;
}

/** The loads keep running and attach when they finish; they are not announced again. */
export function keepWaitingForAttachments(draftKey: string): void {
  takeSlowLoads(draftKey);
}

export function stopWaitingForAttachments(draftKey: string): void {
  for (const load of takeSlowLoads(draftKey)) load.abandon();
}
