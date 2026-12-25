import { mSource as m } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  createSpacesEnvironmentAtoms,
  spacesAvailability,
  canBrowseSpaces,
} from "@t2code/client-runtime/state/spaces";
import { executeAtomQuery, runAtomCommand } from "@t2code/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t2code/contracts/auth";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceCapability } from "@t2code/contracts/spaces";
import {
  SpaceDocumentSession,
  mediaAssetId,
  type SpaceReferenceController,
  createSpaceServiceSessionAdapter,
  type SpacePageNavigationTarget,
  type SpaceRootReorder,
} from "@t2code/client-runtime/spaces";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useMemo, useState } from "react";

import { createMobileSpaceUploads, type MobileSpaceUploads } from "../features/spaces/uploads";
import { createMobileSpaceMediaStore } from "../features/spaces/originalStore";
import { createExpoSpaceOriginalFileIO } from "../features/spaces/expoOriginalFiles";
import { createSpacesMediaReads, createSpacesReferenceRead } from "../rpc/spacesMedia";
import { MobileSpaceImageBudget, MobileSpaceImageViewer } from "../features/spaces/media";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { environmentSession } from "./session";
import * as Runtime from "../lib/runtime";
import { uuidv4 } from "../lib/uuid";
import {
  MobileSpaceDocuments,
  acquireHydratedSpacesPageReader,
} from "../features/spaces/documents";
import {
  createMobileSpaceDraftStore,
  createMobileSpaceStructureStore,
} from "../features/spaces/draftStore";
import { createMobileSpaceStructure } from "../features/spaces/structure";
import { createMobileSpaceReferenceController } from "../features/spaces/references";
import { SpacesPageReader, type SpacesReadAccess } from "../features/spaces/reader";

const capabilityAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(
    environmentPresentations.presentationAtom(environmentId),
    (value) => value?.serverConfig?.environment.capabilities.spaces,
  ),
);
export const spacesEnvironment = createSpacesEnvironmentAtoms(connectionAtomRuntime, {
  capabilityAtom,
});
const blocks = spacesEnvironment.blocks;
const reference = createSpacesReferenceRead(
  connectionAtomRuntime,
  appAtomRegistry,
  (environmentId) => {
    const access = requireAccess(environmentId);
    if (access.capability.version !== 2 || access.capability.features?.referenceResolution !== true)
      throw new Error("Current reference resolution is unavailable");
  },
);

interface AccessState {
  readonly session: AuthSessionState | null;
  readonly connection: { readonly phase: string } | null;
  readonly capability: SpaceCapability | undefined;
}

function captureAccess(environmentId: EnvironmentId, original: AccessState): SpacesReadAccess {
  const availability = spacesAvailability({
    connected: original.connection?.phase === "connected",
    capability: original.capability,
    canRead:
      original.session !== null && sessionGrantsScope(original.session, AuthOrchestrationReadScope),
    canOperate:
      original.session !== null &&
      sessionGrantsScope(original.session, AuthOrchestrationOperateScope),
  });
  return {
    availability,
    capability: original.capability,
    current: () => {
      const result = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
      const session =
        result._tag === "Failure" ? null : Option.getOrNull(AsyncResult.value(result));
      const connection = Option.getOrNull(
        AsyncResult.value(appAtomRegistry.get(environmentCatalog.stateAtom(environmentId))),
      );
      const capability = appAtomRegistry.get(
        environmentPresentations.presentationAtom(environmentId),
      )?.serverConfig?.environment.capabilities.spaces;
      return (
        canBrowseSpaces(availability) &&
        session === original.session &&
        connection === original.connection &&
        capability === original.capability
      );
    },
  };
}

export function useSpacesReadAccess(environmentId: EnvironmentId) {
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const connection = useAtomValue(environmentCatalog.stateAtom(environmentId));
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  return useMemo(
    () =>
      captureAccess(environmentId, {
        session: session._tag === "Failure" ? null : Option.getOrNull(AsyncResult.value(session)),
        connection: Option.getOrNull(AsyncResult.value(connection)),
        capability: presentation?.serverConfig?.environment.capabilities.spaces,
      }),
    [environmentId, session, connection, presentation],
  );
}

function liveAccess(environmentId: EnvironmentId) {
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
  return captureAccess(environmentId, {
    session: session._tag === "Failure" ? null : Option.getOrNull(AsyncResult.value(session)),
    connection: Option.getOrNull(
      AsyncResult.value(appAtomRegistry.get(environmentCatalog.stateAtom(environmentId))),
    ),
    capability: appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))
      ?.serverConfig?.environment.capabilities.spaces,
  });
}

/** True while this connection and grant can still write Spaces: checked again right before a send. */
export function spacesWritable(environmentId: EnvironmentId): boolean {
  const access = liveAccess(environmentId);
  return access.availability === "writable" && access.current();
}

function requireAccess(environmentId: EnvironmentId, write = false, library = false) {
  const access = liveAccess(environmentId);
  if (
    !canBrowseSpaces(access.availability) ||
    !access.current() ||
    !access.capability ||
    (write && (access.availability !== "writable" || (!library && access.capability.version !== 2)))
  )
    throw new Error("Spaces is unavailable for this connection or permission.");
  return { ...access, capability: access.capability };
}

const receipts = spacesEnvironment.receipt;
const apply = spacesEnvironment.apply;
const drafts = createMobileSpaceDraftStore(() => Runtime.runtime.context());

async function query<A, E>(
  atom: import("effect/reactivity").Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  signal?: AbortSignal,
) {
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    refresh: true,
    reportFailure: false,
    ...(signal ? { signal } : {}),
  });
  if (result._tag === "Failure") throw Cause.squash(result.cause);
  return result.value;
}

export function createSpacesPageReader(
  target: SpacePageNavigationTarget,
  access?: SpacesReadAccess,
) {
  if (target.blockId) throw new Error("Resolve a block link before creating its page session.");
  const key = { environmentId: target.environmentId, pageId: target.pageId };
  let reader: SpacesPageReader | undefined;
  const adapter = createSpaceServiceSessionAdapter(key, {
    limits: () => requireAccess(key.environmentId, true).capability.limits,
    validateNewRequest: (request) =>
      request.mutations.some((m) => m.kind !== "delete" && mediaAssetId(m.block))
        ? getMobileSpaceUploads().owner.validateNewRequest(request)
        : undefined,
    getPage: async (input) => {
      const owner = requireAccess(key.environmentId);
      const result = await query(
        spacesEnvironment.page({ environmentId: key.environmentId, input }),
      );
      if (!owner.current())
        throw new Error("Spaces connection changed; retain the pending request.");
      return result;
    },
    lookupMutationReceipt: async (input) => {
      const owner = requireAccess(key.environmentId);
      const result = await query(receipts({ environmentId: key.environmentId, input }));
      if (!owner.current())
        throw new Error("Spaces connection changed; retain the pending request.");
      return result;
    },
    applyBlockBatch: async (input) => {
      const owner = requireAccess(key.environmentId, true);
      const result = await runAtomCommand(appAtomRegistry, apply, {
        environmentId: key.environmentId,
        input,
      });
      if (!owner.current())
        throw new Error("Spaces connection changed; recover the exact receipt.");
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
  });
  const session = new SpaceDocumentSession(key, {
    resolve: m,
    adapter,
    drafts,
    createMutationId: uuidv4,
    assertMutable: () => {
      requireAccess(key.environmentId, true);
      getMobileSpaceStructure(key.environmentId).assertReady();
      getMobileSpaceUploads().owner.assertMutable(key);
      documents.assertUnreserved(key);
      reader?.assertContentReady();
    },
    maxLoadedBlocks: 100,
    maxMutations: 100,
  });
  reader = new SpacesPageReader(target, {
    session,
    beforeRead: async () => {
      await getMobileSpaceStructure(key.environmentId).hydrate();
      await getMobileSpaceUploads().owner.hydrate();
    },
    mediaBlocked: () => getMobileSpaceUploads().owner.isBlocked(key),
    get access() {
      return access ?? liveAccess(key.environmentId);
    },
    locate: (signal) =>
      query(
        spacesEnvironment.location({
          environmentId: key.environmentId,
          input: {
            ...key,
            version: requireAccess(key.environmentId).capability.version === 1 ? 1 : 2,
          },
        }),
        signal,
      ),
    blocks: (input, signal) => query(blocks({ environmentId: key.environmentId, input }), signal),
    confirmDeleted: async (signal) => {
      const owner = requireAccess(key.environmentId);
      if (owner.capability.version !== 2 || owner.capability.features?.referenceResolution !== true)
        return false;
      const result = await reference(
        { environmentId: key.environmentId, target: { kind: "page", pageId: key.pageId } },
        signal,
      );
      if (!owner.current())
        throw new Error("The connection changed while confirming page deletion");
      if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 16384)
        throw new Error("The deletion result exceeds its read limit");
      return result.status === "deleted";
    },
  });
  return reader;
}

const documents = new MobileSpaceDocuments((target) => createSpacesPageReader(target));
const structures = new Map<EnvironmentId, SpaceRootReorder>();

export function getMobileSpaceStructure(environmentId: EnvironmentId) {
  const existing = structures.get(environmentId);
  if (existing) return existing;
  if (structures.size >= 8)
    throw new Error("Mobile Spaces supports eight environment journals on this device");
  const access = (write: boolean, library = false) => {
    const owner = requireAccess(environmentId, write, library);
    if (!library && owner.capability.version !== 2)
      throw new Error("Page structure requires a current Spaces environment");
    return owner;
  };
  const read = async <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) => {
    const owner = access(false, true);
    try {
      const result = await query(atom);
      if (!owner.current())
        throw new Error("The connection changed; ignore the old structural result");
      return result;
    } catch (error) {
      if (!owner.current())
        throw new Error("The connection changed; retain the structural operation", {
          cause: error,
        });
      throw error;
    }
  };
  const mutate = async <A, E>(
    work: () => Promise<
      | { readonly _tag: "Success"; readonly value: A }
      | { readonly _tag: "Failure"; readonly cause: Cause.Cause<E> }
    >,
    library = false,
  ) => {
    const owner = access(true, library);
    const result = await work();
    if (!owner.current())
      throw new Error("The connection changed; recover the exact structural receipt");
    if (result._tag === "Failure") throw Cause.squash(result.cause);
    return result.value;
  };
  const coordinator = createMobileSpaceStructure(environmentId, {
    store: createMobileSpaceStructureStore(() => Runtime.runtime.context()),
    drafts,
    documents,
    media: getMobileSpaceUploads().owner,
    newId: uuidv4,
    capability: () => liveAccess(environmentId).capability,
    assertAccess: (write) => {
      access(write);
    },
    libraryAccess: (write) => {
      access(write, true);
    },
    maxRows: () => access(false, true).capability.limits.maxListRows,
    maxMutationBytes: () => access(true).capability.limits.maxMutationBytes,
    spaces: (input) => read(spacesEnvironment.list({ environmentId, input })),
    list: (input) => read(spacesEnvironment.pages({ environmentId, input })),
    getPage: (pageId) =>
      read(spacesEnvironment.page({ environmentId, input: { environmentId, pageId } })),
    blocks: (input) =>
      read(
        blocks({
          environmentId,
          input: {
            ...input,
            limit: Math.min(
              input.limit ?? 100,
              access(false).capability.limits.maxBlockWindowBlocks,
            ),
          },
        }),
      ),
    inspect: (input) => read(spacesEnvironment.inspect({ environmentId, input })),
    receipt: (input) => read(receipts({ environmentId, input })),
    library: async (request) => {
      switch (request.operation) {
        case "createSpace":
          return {
            operation: request.operation,
            result: await mutate(
              () =>
                runAtomCommand(appAtomRegistry, spacesEnvironment.createSpace, {
                  environmentId,
                  input: request.input,
                }),
              true,
            ),
          };
        case "renameSpace":
          return {
            operation: request.operation,
            result: await mutate(
              () =>
                runAtomCommand(appAtomRegistry, spacesEnvironment.renameSpace, {
                  environmentId,
                  input: request.input,
                }),
              true,
            ),
          };
        case "setDefaultSpace":
          return {
            operation: request.operation,
            result: await mutate(
              () =>
                runAtomCommand(appAtomRegistry, spacesEnvironment.setDefaultSpace, {
                  environmentId,
                  input: request.input,
                }),
              true,
            ),
          };
        case "createPage":
          return {
            operation: request.operation,
            result: await mutate(
              () =>
                runAtomCommand(appAtomRegistry, spacesEnvironment.createPage, {
                  environmentId,
                  input: request.input,
                }),
              true,
            ),
          };
        case "updatePage":
          return {
            operation: request.operation,
            result: await mutate(
              () =>
                runAtomCommand(appAtomRegistry, spacesEnvironment.updatePage, {
                  environmentId,
                  input: request.input,
                }),
              true,
            ),
          };
      }
    },
    createChild: (input) =>
      mutate(() =>
        runAtomCommand(appAtomRegistry, spacesEnvironment.createChild, { environmentId, input }),
      ),
    move: (input) =>
      mutate(() =>
        runAtomCommand(appAtomRegistry, spacesEnvironment.movePage, { environmentId, input }),
      ),
    recovery: (operation, input) =>
      mutate(() =>
        runAtomCommand(
          appAtomRegistry,
          operation === "trashPage" ? spacesEnvironment.trashPage : spacesEnvironment.restorePage,
          { environmentId, input },
        ),
      ),
    trashList: (input) => read(spacesEnvironment.trash({ environmentId, input })),
    purge: (input) =>
      mutate(() =>
        runAtomCommand(appAtomRegistry, spacesEnvironment.permanentlyDeletePage, {
          environmentId,
          input,
        }),
      ),
    moveBlocks: (input) =>
      mutate(() =>
        runAtomCommand(appAtomRegistry, spacesEnvironment.moveBlocks, { environmentId, input }),
      ),
    changed: () =>
      appAtomRegistry.update(spacesEnvironment.changed(environmentId), (value) => value + 1),
  });
  structures.set(environmentId, coordinator);
  // Hydration belongs to the owner, not to each view; a failure lands in the owner's snapshot.
  void coordinator.hydrate().catch(() => {});
  return coordinator;
}

export async function acquireSpacesPageReader(
  target: SpacePageNavigationTarget,
  access: SpacesReadAccess,
  signal: AbortSignal,
) {
  let resolved = target;
  if (
    target.blockId &&
    access.capability?.version === 2 &&
    access.capability.features?.referenceResolution === true
  ) {
    const result = await reference(
      { environmentId: target.environmentId, target: { kind: "block", blockId: target.blockId } },
      signal,
    );
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 16384)
      throw new Error("The linked block exceeds its read limit.");
    if (result.status !== "resolved" && result.status !== "merged")
      throw new Error("The linked block is unavailable or in trash.");
    resolved = {
      environmentId: target.environmentId,
      spaceId: result.page.spaceId,
      pageId: result.page.id,
      ...(result.blockId ? { blockId: result.blockId } : {}),
    };
  }
  return acquireHydratedSpacesPageReader(resolved, access, signal, {
    documents,
    hydrate: () => getMobileSpaceStructure(resolved.environmentId).hydrate(),
  });
}

export async function createSpacesReferenceController(environmentId: EnvironmentId) {
  return createMobileSpaceReferenceController({
    environmentId,
    captureSession: async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        spacesEnvironment.captureSession,
        { environmentId, input: undefined },
        { reportFailure: false },
      );
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    access: () => {
      const access = liveAccess(environmentId);
      return {
        sourceVersion: appAtomRegistry.get(spacesEnvironment.changed(environmentId)),
        canRead: canBrowseSpaces(access.availability) && access.current(),
        capability: access.capability,
        inlineContext:
          appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))
            ?.serverConfig?.environment.capabilities.inlineMessageContext === true,
      };
    },
    search: async (input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        spacesEnvironment.search,
        { environmentId, input },
        { reportFailure: false },
      );
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    resolve: async (input) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        spacesEnvironment.resolve,
        { environmentId, input },
        { reportFailure: false },
      );
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
  });
}

export function useSpacesReferenceController(environmentId: EnvironmentId, attempt = 0) {
  const access = useSpacesReadAccess(environmentId);
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const inlineContext =
    presentation?.serverConfig?.environment.capabilities.inlineMessageContext === true;
  const sourceVersion = useAtomValue(spacesEnvironment.changed(environmentId));
  const stamp = useMemo(
    () => ({ environmentId, access, sourceVersion, inlineContext, attempt }),
    [environmentId, access, sourceVersion, inlineContext, attempt],
  );
  const [state, setState] = useState<{
    stamp: typeof stamp;
    owner: SpaceReferenceController;
  } | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Own source queries by connection, grant and actual Spaces change generations; never remount the durable document.
  useEffect(() => {
    if (!access.current() || !canBrowseSpaces(access.availability)) return;
    let active = true;
    let owner: SpaceReferenceController | undefined;
    void createSpacesReferenceController(environmentId).then(
      (created) => {
        if (
          !active ||
          !access.current() ||
          appAtomRegistry.get(spacesEnvironment.changed(environmentId)) !== sourceVersion
        ) {
          created.dispose();
          return;
        }
        owner = created;
        setState({ stamp, owner });
      },
      () => {},
    );
    return () => {
      active = false;
      owner?.dispose();
    };
  }, [stamp, environmentId, access, sourceVersion]);
  return state?.stamp === stamp ? state.owner : null;
}

let uploads: MobileSpaceUploads | undefined;
export function getMobileSpaceUploads(): MobileSpaceUploads {
  if (uploads) return uploads;
  const sessions = new Map<EnvironmentId, () => object | null>();
  const connect = async (environmentId: EnvironmentId) => {
    if (sessions.get(environmentId)?.()) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      spacesEnvironment.captureSession,
      { environmentId, input: undefined },
      { reportFailure: false },
    );
    if (result._tag === "Failure") throw Cause.squash(result.cause);
    sessions.set(environmentId, result.value);
  };
  const access = (environmentId: EnvironmentId, write: boolean) => {
    const current = requireAccess(environmentId, write);
    const session = sessions.get(environmentId)?.();
    if (
      !session ||
      current.capability.version !== 2 ||
      current.capability.features?.assets !== true ||
      !current.capability.limits.assets
    )
      throw new Error("Image uploads need current assets support and read/operate permission");
    return { session, limits: current.capability.limits.assets };
  };
  const command = async <A, E>(
    result: Promise<
      | { readonly _tag: "Success"; readonly value: A }
      | { readonly _tag: "Failure"; readonly cause: Cause.Cause<E> }
    >,
  ) => {
    const value = await result;
    if (value._tag === "Failure") throw Cause.squash(value.cause);
    return value.value;
  };
  uploads = createMobileSpaceUploads({
    store: createMobileSpaceMediaStore(() => Runtime.runtime.context()),
    io: createExpoSpaceOriginalFileIO(),
    newId: uuidv4,
    connect,
    access,
    origin: (environmentId) => {
      const value = appAtomRegistry.get(
        environmentSession.preparedConnectionValueAtom(environmentId),
      );
      if (Option.isNone(value)) throw new Error("Image upload environment disconnected");
      return value.value.httpBaseUrl;
    },
    mint: (input) => {
      access(input.environmentId, true);
      return command(
        runAtomCommand(appAtomRegistry, spacesEnvironment.createImageUpload, {
          environmentId: input.environmentId,
          input,
        }),
      );
    },
    finalize: (input) => {
      access(input.environmentId, true);
      return command(
        runAtomCommand(appAtomRegistry, spacesEnvironment.finalizeImageUpload, {
          environmentId: input.environmentId,
          input,
        }),
      );
    },
    status: (input) => {
      access(input.environmentId, false);
      return query(spacesEnvironment.imageUpload({ environmentId: input.environmentId, input }));
    },
    metadata: (input) => {
      access(input.environmentId, false);
      return query(spacesEnvironment.imageMetadata({ environmentId: input.environmentId, input }));
    },
    draft: (key) => drafts.load(key),
    saved: async (key, blockId, assetId) => {
      await connect(key.environmentId);
      const initial = access(key.environmentId, false).session;
      const page = await query(
        spacesEnvironment.page({ environmentId: key.environmentId, input: key }),
      );
      const window = await query(
        spacesEnvironment.blocks({
          environmentId: key.environmentId,
          input: { ...key, revision: page.page.revision, limit: 100 },
        }),
      );
      return (
        access(key.environmentId, false).session === initial &&
        window.revision === page.page.revision &&
        window.blocks.some((block) => block.id === blockId && mediaAssetId(block) === assetId)
      );
    },
    changed: () => documents.refreshAccess(),
  });
  return uploads;
}

const imageViewBudget = new MobileSpaceImageBudget();
const heavyViewBudget = new MobileSpaceImageBudget("PDF or video");
export function createSpacesImageViewer(
  environmentId: EnvironmentId,
  kind: "image" | "pdf" | "video" = "image",
) {
  const reads = createSpacesMediaReads(
    connectionAtomRuntime,
    appAtomRegistry,
    environmentId,
    () => {
      const access = requireAccess(environmentId);
      if (
        access.capability.version !== 2 ||
        access.capability.features?.assets !== true ||
        !access.capability.limits.assets
      )
        throw new Error("Images require current assets support and destination read permission.");
    },
  );
  return new MobileSpaceImageViewer(
    {
      budget: kind === "image" ? imageViewBudget : heavyViewBudget,
      now: Date.now,
      access: () => {
        const access = liveAccess(environmentId);
        const connection = appAtomRegistry.get(
          environmentSession.preparedConnectionValueAtom(environmentId),
        );
        const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : "";
        return {
          capability: access.capability,
          httpBaseUrl,
          current: () => {
            const current = appAtomRegistry.get(
              environmentSession.preparedConnectionValueAtom(environmentId),
            );
            return (
              access.current() &&
              canBrowseSpaces(access.availability) &&
              Option.isSome(current) &&
              current.value.httpBaseUrl === httpBaseUrl
            );
          },
        };
      },
      ...reads,
      share: async (input) => {
        const { downloadAttachmentForPreview } = await import("../lib/attachmentDownload");
        if (!input.current() || input.signal.aborted) return;
        const file = await downloadAttachmentForPreview({
          url: input.url,
          attachment: input.metadata,
          signal: input.signal,
        });
        if (!file) return;
        try {
          if (input.current() && !input.signal.aborted) await file.share(input.signal);
        } finally {
          file.dispose();
        }
      },
    },
    kind,
  );
}

export { prepareMobileComposerContext } from "./prepare-mobile-composer-context";
