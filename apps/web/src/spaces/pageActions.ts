import { m } from "~/i18n/messages";
import { msg } from "gt-react";
import { copyTitle, type SpacePageNavigationTarget } from "@t2code/client-runtime/spaces";
import { executeAtomQuery, runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId } from "@t2code/contracts";
import {
  SpaceMutationId,
  type SpaceCapability,
  type SpaceId,
  type SpacePageSummary,
} from "@t2code/contracts/spaces";
import * as Cause from "effect/Cause";
import type { AtomRegistry } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { toastManager } from "../components/ui/toast";
import { useEnvironment } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { spacesEnvironment } from "../state/spaces";
import { randomUUID } from "../lib/utils";
import { spaceDocuments } from "./sessionRuntime";

type SpacesFeatures = NonNullable<SpaceCapability["features"]>;
const NO_FEATURES: SpacesFeatures = {};

/** The feature flags the environment's server advertises; empty for an older server. */
export function useSpacesFeatures(environmentId: EnvironmentId | null): SpacesFeatures {
  const capability = useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces;
  return capability?.version === 2 ? (capability.features ?? NO_FEATURES) : NO_FEATURES;
}

/**
 * Sends edits still waiting on the autosave, so a copy, export or restore reads the saved revision.
 * False when edits are still unsaved afterwards.
 */
export async function saveOpenDocument(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  pageId: SpacePageSummary["id"],
): Promise<boolean> {
  try {
    const document = spaceDocuments(registry).open({ environmentId, pageId });
    try {
      const controller = await document.ready;
      if (controller.session.getSnapshot().dirty) await controller.save();
      const state = controller.session.getSnapshot();
      return !state.dirty && !state.pending;
    } finally {
      document.release();
    }
  } catch {
    return false;
  }
}

const failure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : "";
};

/**
 * Copies a page right after itself and opens the copy through `open`, which knows whether this
 * page sits in the full-page route or a side panel.
 */
export async function duplicateSpacePage(input: {
  readonly environmentId: EnvironmentId;
  readonly page: Pick<SpacePageSummary, "id" | "title">;
  readonly includeSubpages: boolean;
  readonly title?: string;
  readonly destination?: { readonly spaceId: SpaceId };
  readonly open: (target: SpacePageNavigationTarget) => void;
  readonly registry?: AtomRegistry.AtomRegistry;
}): Promise<boolean> {
  const { environmentId, page } = input;
  const registry = input.registry ?? appAtomRegistry;
  const capability = registry.get(environmentPresentations.presentationAtom(environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const title =
    input.title ??
    copyTitle(
      page.title || m(msg("Untitled")),
      (base) => m(msg`${{ title: base }} (copy)`),
      capability?.limits.maxTitleBytes ?? 512,
    );
  const fail = (description: string) => {
    toastManager.add({
      type: "error",
      title: m(msg("Couldn't duplicate the page")),
      ...(description ? { description } : {}),
    });
    return false;
  };
  const read = await executeAtomQuery(
    registry,
    spacesEnvironment.page({ environmentId, input: { environmentId, pageId: page.id } }),
    { refresh: true, reportFailure: false },
  );
  if (read._tag !== "Success") return fail(failure(read.cause));
  const result = await runAtomCommand(registry, spacesEnvironment.duplicatePage, {
    environmentId,
    input: {
      environmentId,
      mutationId: SpaceMutationId.make(randomUUID()),
      receiptEpoch: read.value.mutationAdmission.epoch,
      pageId: page.id,
      includeSubpages: input.includeSubpages,
      title,
      ...(input.destination ? { destination: input.destination } : {}),
    },
  });
  if (result._tag !== "Success") return fail(failure(result.cause));
  if (result.value.status !== "saved")
    return fail(m(msg("The page changed while copying. Try again.")));
  toastManager.add({ type: "success", title: m(msg("Page duplicated")) });
  input.open({
    environmentId,
    spaceId: result.value.page.spaceId,
    pageId: result.value.page.id,
  });
  return true;
}

/** Marks or unmarks a page as a template; the library and the template list refresh on success. */
export async function setSpacePageTemplate(input: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageSummary["id"];
  readonly template: boolean;
  readonly registry?: AtomRegistry.AtomRegistry;
}): Promise<boolean> {
  const { environmentId, pageId, template } = input;
  const result = await runAtomCommand(
    input.registry ?? appAtomRegistry,
    spacesEnvironment.setPageTemplate,
    { environmentId, input: { environmentId, pageId, template } },
  );
  if (result._tag === "Success") {
    toastManager.add({
      type: "success",
      title: template ? m(msg("Marked as a template")) : m(msg("Removed from templates")),
    });
    return true;
  }
  toastManager.add({
    type: "error",
    title: template
      ? m(msg("Couldn't mark the page as a template"))
      : m(msg("Couldn't remove the page from templates")),
    description: failure(result.cause),
  });
  return false;
}
