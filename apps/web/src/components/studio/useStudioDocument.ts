import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  atomCommandFailureMessage,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { studioAppForPath, type StudioAppId } from "@t3tools/contracts/studio";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useStableCallback } from "../../hooks/useStableCallback";
import { assetEnvironment } from "../../state/assets";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import type { StudioHostConnection, StudioHostEvents, StudioSaveFile } from "./studioHost";
import {
  postStudioSave,
  resolveStudioSaveTarget,
  studioAgentExport,
  studioBasename,
  studioHandoffDocument,
  studioReason,
  studioSaveNeedsConfirmation,
  type StudioSaveTarget,
  type StudioWrite,
} from "./studioDocumentLogic";
import {
  studioWriteFailureReason,
  type StudioFileSource,
  type StudioFileWriteOutcome,
} from "./studioAutomationDispatch";
import {
  registerStudioFileReader,
  registerStudioFileWriter,
  studioAgentCallActive,
} from "./studioConnections";
import { studioSession, useStudioStore, type StudioDocument } from "./studioStore";

interface PendingHandoff {
  readonly name: string;
  readonly bytes: ArrayBuffer;
  readonly appId: StudioAppId;
  /** The workspace file it opens as, beside the document it came from; null when none. */
  readonly document: StudioDocument | null;
  /** The app that handed the file off, which must not get it back. */
  readonly source: StudioHostConnection;
  /** The panel dropped `ready` since the hand-off, so the next ready is the new app's. */
  armed: boolean;
}

/** A hand-off waits here, by scope, while the app it belongs to loads. */
const pendingHandoffs = new Map<string, PendingHandoff>();

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error ?? "");

async function fetchBytes(url: string | null, signal: AbortSignal): Promise<ArrayBuffer> {
  if (url === null) throw new Error("The environment returned an invalid file URL.");
  const response = await fetch(url, { signal });
  if (!response.ok)
    throw new Error((await response.text().catch(() => "")) || `HTTP ${response.status}`);
  return response.arrayBuffer();
}

/**
 * Opens the session's workspace file in the Studio app once it is ready, and writes the app's
 * saves back into the workspace.
 */
export function useStudioDocument(input: {
  scope: string;
  environmentId: EnvironmentId;
  threadId: string | null;
  connection: StudioHostConnection | null;
  ready: boolean;
  /** The thread's workspace root; a new file's Save lands there when no document is open. */
  workspaceRoot?: string | null;
}): {
  events: Pick<StudioHostEvents, "save" | "handoff" | "failed">;
  documentName: string | null;
  notice: string | null;
} {
  const { scope, environmentId, connection, ready } = input;
  const workspaceRoot = input.workspaceRoot ?? null;
  const gt = useGT();
  const session = useStudioStore((state) => studioSession(state.sessions, scope));
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const createSaveUrl = useAtomCommand(serverEnvironment.createStudioSaveUrl, {
    reportFailure: false,
  });
  const getMetadata = useAtomQueryRunner(filesystemEnvironment.getMetadata, {
    reportFailure: false,
    refresh: true,
  });
  const [notice, setNotice] = useState<string | null>(null);
  const delivered = useRef<{
    readonly connection: StudioHostConnection;
    readonly openRequestId: number;
  } | null>(null);

  const { appId, document, openRequestId } = session;
  const loadFailed = (name: string, reason: string) =>
    setNotice(gt`Couldn't open ${{ name }} from the project: ${{ reason }}.`);

  /**
   * A workspace file's or chat attachment's bytes, read through a short-lived asset URL; an
   * installed pack's from its public pack route.
   */
  const readWorkspaceFile = useStableCallback(
    async (file: StudioFileSource, signal: AbortSignal): Promise<ArrayBuffer> => {
      if (httpBaseUrl === null) throw new Error("The environment is not connected.");
      if ("packPath" in file)
        return fetchBytes(resolveAssetUrl(httpBaseUrl, file.packPath), signal);
      const minted = await createAssetUrl(
        {
          environmentId,
          input: {
            resource:
              "attachmentId" in file
                ? {
                    _tag: "attachment",
                    attachmentId: file.attachmentId,
                    fileName: file.name,
                    disposition: "attachment",
                  }
                : {
                    _tag: "draft-workspace-file",
                    cwd: file.cwd,
                    path: file.relativePath,
                    disposition: "attachment",
                  },
          },
        },
        { signal },
      );
      if (minted._tag !== "Success") throw squashAtomCommandFailure(minted);
      return fetchBytes(resolveAssetUrl(httpBaseUrl, minted.value.relativeUrl), signal);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets agent control read project files to import through this scope
  useEffect(
    () => registerStudioFileReader(scope, (file, signal) => readWorkspaceFile(file, signal)),
    [scope, readWorkspaceFile],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the session's document (or a hand-off) into the app's iframe once the app says it is ready
  useEffect(() => {
    const handoff = pendingHandoffs.get(scope);
    if (!ready || connection === null) {
      delivered.current = null;
      if (handoff !== undefined) handoff.armed = true;
      return;
    }
    if (handoff !== undefined && handoff.appId !== appId) pendingHandoffs.delete(scope);
    else if (handoff !== undefined) {
      if (!handoff.armed && handoff.source === connection) return;
      pendingHandoffs.delete(scope);
      // Marked delivered before the document changes, so this effect does not load it from disk
      // over the handed-off bytes.
      delivered.current = { connection, openRequestId };
      if (handoff.document !== null) useStudioStore.getState().setDocument(scope, handoff.document);
      connection.open(handoff.name, handoff.bytes);
      return;
    }
    if (document === null || httpBaseUrl === null) return;
    const last = delivered.current;
    if (last?.connection === connection && last.openRequestId === openRequestId) return;
    const marker = { connection, openRequestId };
    delivered.current = marker;
    const name = studioBasename(document.relativePath);
    const controller = new AbortController();
    let settled = false;
    void readWorkspaceFile(document, controller.signal).then(
      (bytes) => {
        settled = true;
        if (controller.signal.aborted) return;
        setNotice(null);
        connection.open(name, bytes);
      },
      (error: unknown) => {
        settled = true;
        if (controller.signal.aborted) return;
        // The app does not show this file, so a later Save must not write over it.
        useStudioStore.getState().clearDocument(scope);
        loadFailed(name, studioReason(errorText(error)));
      },
    );
    return () => {
      controller.abort();
      // A load cut short by a re-run is not a delivery; the next run loads again.
      if (!settled && delivered.current === marker) delivered.current = null;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the load runs per document request and connection; the mint and notice helpers are read fresh each run
  }, [ready, connection, appId, document, openRequestId, httpBaseUrl, scope]);

  /** Asks before a write that is not a plain Save of the open document; false means declined. */
  const confirmSave = async (target: StudioSaveTarget): Promise<boolean> => {
    const path = target.relativePath;
    const metadata = await getMetadata({
      environmentId,
      input: { paths: [`${target.cwd.replace(/[\\/]+$/u, "")}/${path}`] },
    });
    const exists = metadata._tag === "Success" ? metadata.value.entries[0] != null : null;
    const message =
      exists === true
        ? gt`Replace ${{ path }} in the project? A file with that name is already there.`
        : exists === false
          ? gt`Save ${{ path }} to the project?`
          : gt`Save ${{ path }} to the project? A file with that name there is replaced.`;
    const options = { variant: exists === false ? "default" : "destructive" } as const;
    return (await requestConfirmDialog(message, options)) ?? window.confirm(message);
  };

  /** Confirms when asked to, then writes through a signed save URL. Never rejects. */
  const write = useStableCallback(
    async (
      target: StudioSaveTarget,
      bytes: ArrayBuffer,
      confirm: boolean,
      signal?: AbortSignal,
      keepExisting = false,
    ): Promise<StudioWrite> => {
      if (confirm && !(await confirmSave(target))) return { status: "declined" };
      if (signal?.aborted) return { status: "failed", cause: "late" };
      if (httpBaseUrl === null) return { status: "failed", cause: "offline" };
      const issued = await createSaveUrl({
        environmentId,
        input: {
          cwd: target.cwd,
          relativePath: target.relativePath,
          sizeBytes: bytes.byteLength,
          ...(keepExisting ? { keepExisting: true } : {}),
        },
      });
      if (issued._tag !== "Success") {
        return {
          status: "failed",
          cause: "server",
          detail: studioReason(atomCommandFailureMessage(issued)),
        };
      }
      const url = resolveAssetUrl(httpBaseUrl, issued.value.relativeUrl);
      if (url === null) return { status: "failed", cause: "bad-url" };
      const posted = await postStudioSave({ url, bytes, fetch }).catch((error: unknown) => ({
        ok: false as const,
        status: 0,
        detail: errorText(error),
      }));
      if (!posted.ok) {
        return {
          status: "failed",
          cause: "server",
          detail: studioReason(posted.detail || `HTTP ${posted.status}`),
        };
      }
      return posted.relativePath === undefined
        ? { status: "saved" }
        : { status: "saved", relativePath: posted.relativePath };
    },
  );

  const writeForAgent = useStableCallback(
    async (
      target: StudioSaveTarget,
      bytes: ArrayBuffer,
      signal?: AbortSignal,
    ): Promise<StudioFileWriteOutcome> => {
      const written: StudioWrite = signal?.aborted
        ? { status: "failed", cause: "late" }
        : // Agents save plain output files; the server keeps the path in the workspace and caps the size.
          await write(target, bytes, false, signal);
      if (written.status !== "failed") return written;
      if (written.cause === "late") {
        const path = target.relativePath;
        setNotice(gt`${{ path }} wasn't saved: the agent's request had already timed out.`);
      }
      return { status: "failed", reason: studioWriteFailureReason(written) };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets agent control write files through this scope's signed-save flow
  useEffect(() => registerStudioFileWriter(scope, writeForAgent), [scope, writeForAgent]);

  const save = useStableCallback(async (file: StudioSaveFile) => {
    const current = studioSession(useStudioStore.getState().sessions, scope);
    // An agent's export goes straight into the project, beside the document, under a free name.
    const agentExport = studioAgentExport({
      document: current.document,
      file,
      agentCall: studioAgentCallActive(scope),
    });
    const target = resolveStudioSaveTarget({
      document: current.document,
      workspaceRoot,
      file: agentExport ? { ...file, export: true } : file,
    });
    const fileName = studioBasename(file.name);
    if (target === null) {
      setNotice(gt`There is no project folder to save ${{ fileName }} in.`);
      return;
    }
    const name = studioBasename(target.relativePath);
    const written = await write(
      target,
      file.bytes,
      !agentExport && studioSaveNeedsConfirmation({ document: current.document, file }),
      undefined,
      agentExport,
    );
    // Declined: nothing is written and the app is not told `saved`, so it keeps its unsaved state.
    if (written.status === "declined") return;
    if (written.status === "failed") {
      if (written.cause === "offline") {
        setNotice(gt`Couldn't save ${{ name }}: the environment is not connected.`);
      } else if (written.cause === "bad-url") {
        setNotice(gt`Couldn't save ${{ name }}: the environment returned an invalid save URL.`);
      } else {
        const reason = written.detail ?? "";
        setNotice(gt`Couldn't save ${{ name }} to the project: ${{ reason }}.`);
      }
      return;
    }
    setNotice(null);
    const after = studioSession(useStudioStore.getState().sessions, scope);
    // Adopt only if the session still shows what was saved; another open may have landed meanwhile.
    const unchanged =
      after.appId === current.appId &&
      after.openRequestId === current.openRequestId &&
      after.document === current.document;
    if (target.becomesDocument && unchanged) {
      useStudioStore.getState().setDocument(scope, {
        environmentId,
        cwd: target.cwd,
        relativePath: target.relativePath,
      });
      // The app already shows this file; keep the new document from being opened into it again.
      if (connection !== null)
        delivered.current = { connection, openRequestId: current.openRequestId };
    }
    if (file.id !== undefined) connection?.saved(file.id);
  });

  const handoff = useStableCallback(
    (file: { readonly name: string; readonly bytes: ArrayBuffer }) => {
      const name = studioBasename(file.name);
      const app = studioAppForPath(name);
      const store = useStudioStore.getState();
      // The app that handed it off already said it cannot open it.
      if (app === null || app.id === studioSession(store.sessions, scope).appId) {
        setNotice(gt`No Studio app opens ${{ name }}.`);
        return;
      }
      if (connection === null) return;
      setNotice(null);
      pendingHandoffs.set(scope, {
        name,
        bytes: file.bytes,
        appId: app.id,
        // Read before selectApp, which drops the document.
        document: studioHandoffDocument({
          source: studioSession(store.sessions, scope).document,
          name,
        }),
        source: connection,
        armed: false,
      });
      store.selectApp(scope, app.id);
    },
  );

  const failed = useStableCallback((error: string, id: string | number | undefined) => {
    if (id === undefined) return;
    const reason = studioReason(error);
    setNotice(gt`The app couldn't save: ${{ reason }}.`);
  });

  const [events] = useState<Pick<StudioHostEvents, "save" | "handoff" | "failed">>(() => ({
    save: (file) => void save(file),
    handoff,
    failed,
  }));

  return {
    events,
    documentName: document === null ? null : studioBasename(document.relativePath),
    notice,
  };
}
