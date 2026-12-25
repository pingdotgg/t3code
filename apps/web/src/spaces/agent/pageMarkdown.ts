import { mSource as m, msg } from "gt-react";

import { thrownErrorMessage } from "@t2code/client-runtime/errors";
import {
  readSpacePageMarkdown,
  spaceBlocksToMarkdown,
  spacePageMarkdownFileName,
} from "@t2code/client-runtime/spaces-markdown";
import { executeAtomQuery, squashAtomCommandFailure } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlock, SpacePageId } from "@t2code/contracts/spaces";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { toastManager } from "~/components/ui/toast";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { downloadPlanAsTextFile } from "~/proposedPlan";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { spacesEnvironment } from "~/state/spaces";

export interface SpacePageMarkdownTarget {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly registry?: AtomRegistry.AtomRegistry;
}

async function settled<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
): Promise<A> {
  const result = await executeAtomQuery(registry, atom, { refresh: true, reportFailure: false });
  if (result._tag === "Success") return result.value;
  throw squashAtomCommandFailure(result);
}

/** The page's saved content: callers send edits still waiting on the autosave first. */
function readPageMarkdown(target: SpacePageMarkdownTarget) {
  const { environmentId } = target;
  const registry = target.registry ?? appAtomRegistry;
  const capability = registry.get(environmentPresentations.presentationAtom(environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const limits = capability?.version === 2 ? capability.limits : undefined;
  return readSpacePageMarkdown(target, {
    getPage: (input) => settled(registry, spacesEnvironment.page({ environmentId, input })),
    readBlocks: (input) => settled(registry, spacesEnvironment.blocks({ environmentId, input })),
    listChildren: (input) => settled(registry, spacesEnvironment.pages({ environmentId, input })),
    ...(limits === undefined
      ? {}
      : {
          limits: {
            maxPageBlocks: limits.maxPageBlocks,
            maxBlockWindowBlocks: limits.maxBlockWindowBlocks,
          },
        }),
  });
}

async function copyMarkdown(read: () => Promise<string> | string, failureTitle: string) {
  try {
    const copied = await writeTextToClipboard(await read());
    if (copied) toastManager.add({ type: "success", title: m(msg("Copied as Markdown")) });
    return copied;
  } catch (error) {
    toastManager.add({
      type: "error",
      title: failureTitle,
      description: thrownErrorMessage(error, m) ?? "",
    });
    return false;
  }
}

export function copySpaceBlocksMarkdown(blocks: readonly SpaceBlock[]): Promise<boolean> {
  return copyMarkdown(() => spaceBlocksToMarkdown(blocks), m(msg("Couldn't copy as Markdown")));
}

export function copySpacePageMarkdown(target: SpacePageMarkdownTarget): Promise<boolean> {
  return copyMarkdown(
    async () => (await readPageMarkdown(target)).markdown,
    m(msg("Couldn't copy as Markdown")),
  );
}

export async function exportSpacePageMarkdown(target: SpacePageMarkdownTarget): Promise<boolean> {
  try {
    const { title, markdown } = await readPageMarkdown(target);
    downloadPlanAsTextFile(spacePageMarkdownFileName(title), `${markdown.trimEnd()}\n`);
    return true;
  } catch (error) {
    toastManager.add({
      type: "error",
      title: m(msg("Couldn't export the page")),
      description: thrownErrorMessage(error, m) ?? "",
    });
    return false;
  }
}
