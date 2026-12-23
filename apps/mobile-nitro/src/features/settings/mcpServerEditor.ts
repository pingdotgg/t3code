import {
  draftProblem,
  initialDraft,
  isBlankVariable,
  type McpServerDraft,
  type McpServerFormMode,
  saveServerDraft,
  takenServerNames,
} from "@t3tools/client-runtime/mcp-server-form";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { mcpStartupChoice } from "@t3tools/client-runtime/tools-settings";
import type { McpServerConfig } from "@t3tools/contracts/agentTools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";

interface McpServerEditorTarget {
  readonly environmentId: EnvironmentId;
  readonly mode: McpServerFormMode;
  /** After a server is added, by hand or from an agent's config. */
  readonly onAdded: (name: string, config: McpServerConfig) => void;
}

interface McpServerEditor extends McpServerEditorTarget {
  /** Tells a save that finishes late from the form opened after it. */
  readonly id: number;
  readonly draft: McpServerDraft;
  readonly edited: boolean;
  readonly attempted: boolean;
  readonly saving: boolean;
}

/** The open form's draft, which the form and the variable page pushed over it both edit. */
export const mcpServerEditorAtom = Atom.make<McpServerEditor | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:mcp-server-editor"),
);

let editors = 0;

/** Starts a draft; the caller then opens the McpServer route. */
export function startMcpServerEditor(target: McpServerEditorTarget): void {
  appAtomRegistry.set(mcpServerEditorAtom, {
    ...target,
    id: ++editors,
    draft: initialDraft(
      target.mode,
      appAtomRegistry.get(serverEnvironment.settingsValueAtom(target.environmentId))
        ?.eagerMcpServers ?? [],
    ),
    edited: false,
    attempted: false,
    saving: false,
  });
}

const read = (id: number) => {
  const editor = appAtomRegistry.get(mcpServerEditorAtom);
  return editor?.id === id ? editor : null;
};

export function patchMcpServerEditor(
  id: number,
  patch: Partial<Pick<McpServerEditor, "attempted" | "saving">>,
): void {
  const editor = read(id);
  if (editor !== null) appAtomRegistry.set(mcpServerEditorAtom, { ...editor, ...patch });
}

export function updateMcpServerDraft(
  id: number,
  update: (draft: McpServerDraft) => Partial<McpServerDraft>,
): void {
  const editor = read(id);
  if (editor === null) return;
  appAtomRegistry.set(mcpServerEditorAtom, {
    ...editor,
    draft: { ...editor.draft, ...update(editor.draft) },
    edited: true,
  });
}

/** Drops the draft, and any secret typed into it, once its form has closed. */
export function closeMcpServerEditor(id: number): void {
  if (read(id) !== null) appAtomRegistry.set(mcpServerEditorAtom, null);
}

export function dropBlankVariable(id: number, variableId: number): void {
  const editor = read(id);
  const variable = editor?.draft.variables.find((entry) => entry.id === variableId);
  if (variable === undefined || !isBlankVariable(variable)) return;
  updateMcpServerDraft(id, (draft) => ({
    variables: draft.variables.filter((entry) => entry.id !== variableId),
  }));
}

/** What stops a save, once one was tried. */
export function editorProblem(editor: McpServerEditor, names: Iterable<string>) {
  return draftProblem(editor.draft, takenServerNames(editor.mode, names));
}

const quiet = { reportFailure: false, reportDefect: false } as const;

/** Saves the draft. A failure's cause can hold what was typed, so it isn't logged. */
export function saveMcpServerEditor({ environmentId, mode, draft }: McpServerEditor) {
  return saveServerDraft(mode, draft, {
    signOut: (input) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.mcpGatewaySignOut,
        { environmentId, input },
        quiet,
      ),
    save: (patch) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        quiet,
      ),
    hasServer: (server) =>
      Object.hasOwn(
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.mcpServers ?? {},
        server,
      ),
    canSetStartup:
      mcpStartupChoice(
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.managedPolicy,
      ) === "editable",
  });
}
