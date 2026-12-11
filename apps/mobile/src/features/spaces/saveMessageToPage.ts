import { msg } from "gt-react-native";
import { errorDisplayMessage } from "@t2code/client-runtime/errors";
import { spaceSaveToPageModes } from "@t2code/client-runtime/spaces";
import type { SpaceSavePageRef } from "@t2code/client-runtime/spaces-markdown";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts";
import { SpaceId, SpacePageId, type SpaceSummary } from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";

import { m } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { getMobileSpaceStructure, spacesEnvironment } from "../../state/spaces";

export type SaveToPageTarget =
  | { readonly kind: "page"; readonly page: SpaceSavePageRef }
  | { readonly kind: "new"; readonly space: SpaceSummary; readonly title: string };

export type SaveToPageResult =
  | { readonly status: "saved"; readonly page: SpaceSavePageRef; readonly truncated: boolean }
  | { readonly status: "partial"; readonly page: SpaceSavePageRef; readonly message: string }
  | { readonly status: "failed"; readonly message: string };

const isPartialSave = Schema.is(
  Schema.TaggedStruct("SpaceSaveToPageError", {
    page: Schema.Struct({ id: SpacePageId, spaceId: SpaceId, title: Schema.String }),
  }),
);

const failed = (error: unknown): SaveToPageResult => ({
  status: "failed",
  message: errorDisplayMessage(error, m) ?? m(msg("Couldn't save to the page.")),
});

/** Saves a chat message's Markdown at the end of a page or as a new page, and reports what reached the page. */
export async function saveMessageToPage(input: {
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly target: SaveToPageTarget;
}): Promise<SaveToPageResult> {
  const { environmentId, target } = input;
  const capability = appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const modes = spaceSaveToPageModes(capability);
  if (capability === undefined || !(target.kind === "new" ? modes.create : modes.append))
    return failed(null);
  try {
    const { saveMarkdownToSpacePage } = await import("@t2code/client-runtime/spaces-markdown");
    const owner = getMobileSpaceStructure(environmentId);
    const saved = await saveMarkdownToSpacePage(
      {
        environmentId,
        markdown: input.markdown,
        target:
          target.kind === "page"
            ? target
            : { kind: "new", ...(target.title === "" ? {} : { title: target.title }) },
      },
      {
        newId: uuidv4,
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
            appAtomRegistry,
            spacesEnvironment.page({ environmentId, input: pageInput }),
            { refresh: true, reportFailure: false },
          );
          if (result._tag === "Success") return result.value;
          throw squashAtomCommandFailure(result);
        },
        appendBlocks: async (appendInput) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            spacesEnvironment.appendBlocks,
            { environmentId, input: appendInput },
            { reportFailure: false },
          );
          if (result._tag === "Success") return result.value;
          throw squashAtomCommandFailure(result);
        },
      },
    );
    return { status: "saved", page: saved.page, truncated: saved.truncated };
  } catch (error) {
    if (isPartialSave(error))
      return {
        status: "partial",
        page: error.page,
        message: errorDisplayMessage(error, m) ?? m(msg("Couldn't save everything to the page.")),
      };
    return failed(error);
  }
}

/** The title a new page gets from a message: its first heading or line. */
export async function suggestedPageTitle(markdown: string, maxTitleBytes: number) {
  const { markdownTitle } = await import("@t2code/client-runtime/spaces-markdown");
  return markdownTitle(markdown, maxTitleBytes);
}
