import { mSource as m, msg } from "gt-react";

import { errorDisplayMessage } from "@t2code/client-runtime/errors";
import {
  spaceSaveToPageModes,
  type SpacePageNavigationTarget,
} from "@t2code/client-runtime/spaces";
import type { SpaceSavePageRef } from "@t2code/client-runtime/spaces-markdown";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceId, SpacePageId, type SpaceSummary } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { toastManager } from "~/components/ui/toast";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { spacesEnvironment } from "~/state/spaces";
import { spaceRootReorder } from "../sessionRuntime";

const isPartialSave = Schema.is(
  Schema.TaggedStruct("SpaceSaveToPageError", {
    page: Schema.Struct({ id: SpacePageId, spaceId: SpaceId, title: Schema.String }),
  }),
);

/**
 * Saves a chat message's Markdown at the end of a page or as a new page in `space`, and says what
 * happened in a toast. A save that stops partway keeps what reached the page and links to it.
 */
export async function saveMessageToSpacePage(input: {
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly target:
    | { readonly kind: "page"; readonly page: SpaceSavePageRef }
    | { readonly kind: "new"; readonly space: SpaceSummary; readonly title?: string };
  readonly open: (target: SpacePageNavigationTarget) => void;
  readonly registry?: AtomRegistry.AtomRegistry;
}): Promise<boolean> {
  const { environmentId, target } = input;
  const registry = input.registry ?? appAtomRegistry;
  const capability = registry.get(environmentPresentations.presentationAtom(environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const action = (page: SpaceSavePageRef) => ({
    children: m(msg("Open page")),
    onClick: () => input.open({ environmentId, spaceId: page.spaceId, pageId: page.id }),
  });
  const untitled = (title: string) => (title === "" ? m(msg("Untitled page")) : title);
  const fail = (description: string) => {
    toastManager.add({
      type: "error",
      title: m(msg("Couldn't save to the page")),
      ...(description ? { description } : {}),
    });
    return false;
  };
  const modes = spaceSaveToPageModes(capability);
  if (capability === undefined || !(target.kind === "new" ? modes.create : modes.append))
    return fail("");
  const { saveMarkdownToSpacePage } = await import("@t2code/client-runtime/spaces-markdown");
  const owner = spaceRootReorder(registry, environmentId);
  try {
    const saved = await saveMarkdownToSpacePage(
      {
        environmentId,
        markdown: input.markdown,
        target:
          target.kind === "page"
            ? target
            : { kind: "new", ...(target.title === undefined ? {} : { title: target.title }) },
      },
      {
        newId: randomUUID,
        canAppend: modes.append,
        tables: modes.tables,
        limits: capability.limits,
        createPage: async (title, blocks) => {
          if (target.kind !== "new") throw new Error("A new page needs a space.");
          await owner.createRootPage(target.space, title, blocks);
          const page = owner.getSnapshot().libraryResult?.page;
          if (page === undefined) throw new Error("The page was not created.");
          return { id: page.id, spaceId: page.spaceId, title: page.title };
        },
        getPage: async (pageInput) => {
          const result = await executeAtomQuery(
            registry,
            spacesEnvironment.page({ environmentId, input: pageInput }),
            { refresh: true, reportFailure: false },
          );
          if (result._tag === "Success") return result.value;
          throw squashAtomCommandFailure(result);
        },
        appendBlocks: async (appendInput) => {
          const result = await runAtomCommand(
            registry,
            spacesEnvironment.appendBlocks,
            { environmentId, input: appendInput },
            { reportFailure: false },
          );
          if (result._tag === "Success") return result.value;
          throw squashAtomCommandFailure(result);
        },
      },
    );
    toastManager.add({
      type: saved.truncated ? "warning" : "success",
      title: m(msg`Saved to ${{ page: untitled(saved.page.title) }}`),
      ...(saved.truncated
        ? { description: m(msg("Only part of the message fit on the page.")) }
        : {}),
      actionProps: action(saved.page),
    });
    return true;
  } catch (error) {
    if (isPartialSave(error)) {
      toastManager.add({
        type: "error",
        title: m(msg("Couldn't save everything to the page")),
        description: errorDisplayMessage(error, m) ?? "",
        actionProps: action(error.page),
      });
      return false;
    }
    return fail(errorDisplayMessage(error, m) ?? "");
  }
}
