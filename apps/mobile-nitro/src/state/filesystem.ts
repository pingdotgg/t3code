import { useAtomValue } from "@effect/atom-react";
import {
  createFilesystemEnvironmentAtoms,
  resolveFilesystemReadAccess,
} from "@t3tools/client-runtime/state/filesystem";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useMessages } from "../i18n/messages.ts";
import { formatQueryError } from "./forge.ts";
import { environmentCatalog, environmentPresentations } from "./environments.ts";
import { environmentSession } from "./server.ts";

/** Folders on an environment's disk: a project's tracked folders and its workspace file's. */
export const filesystemEnvironment = createFilesystemEnvironmentAtoms(connectionAtomRuntime);

/** Whether this session may read the environment's files, as apps/mobile checks it. */
export function useFilesystemReadAccess(environmentId: EnvironmentId) {
  const isCatalogReady = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.isReady,
  );
  const connection = useAtomValue(
    environmentPresentations.presentationAtom(environmentId),
    (presentation) => presentation?.connection ?? null,
  );
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const m = useMessages();
  return resolveFilesystemReadAccess(
    {
      isCatalogReady,
      connection,
      session: AsyncResult.getOrElse(session, () => null),
      sessionError: session._tag === "Failure" ? formatQueryError(session.cause, m) : null,
    },
    m,
  );
}
