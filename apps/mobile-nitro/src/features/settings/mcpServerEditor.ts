import {
  draftProblem,
  isBlankVariable,
  type McpServerDraft,
  type McpServerFormMode,
  takenServerNames,
} from "@t3tools/client-runtime/mcp-server-form";
import { environmentFormChoice } from "@t3tools/client-runtime/environment-form";
import {
  saveServerDraftTo,
  type ToolFormChoice,
  toolFormDraft,
  toolFormTargets,
  toolNames,
  type ToolsEnvironment,
} from "@t3tools/client-runtime/tools-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { readToolsEnvironments, toolCommands } from "./tools.ts";

interface McpServerEditorTarget {
  readonly mode: McpServerFormMode;
  /** The environments it saves to until the user picks others. An edit stays within them. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** After a server was added everywhere it was meant to go. */
  readonly onAdded: (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => void;
}

interface McpServerEditor extends McpServerEditorTarget {
  /** Tells a save that finishes late from the form opened after it. */
  readonly id: number;
  readonly initialDraft: McpServerDraft;
  readonly draft: McpServerDraft;
  readonly initialChoice: ToolFormChoice;
  readonly attempted: boolean;
  readonly choice: ToolFormChoice;
}

/** The open form's draft, which the form and the variable page pushed over it both edit. */
export const mcpServerEditorAtom = Atom.make<McpServerEditor | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:mcp-server-editor"),
);

let editors = 0;

/** Starts a draft; the caller then opens the McpServer route. */
export function startMcpServerEditor(target: McpServerEditorTarget): void {
  const initialDraft = toolFormDraft(target.mode, readToolsEnvironments(), target.environmentIds);
  const initialChoice = environmentFormChoice(target.environmentIds);
  appAtomRegistry.set(mcpServerEditorAtom, {
    ...target,
    id: ++editors,
    initialDraft,
    draft: initialDraft,
    initialChoice,
    attempted: false,
    choice: initialChoice,
  });
}

const read = (id: number) => {
  const editor = appAtomRegistry.get(mcpServerEditorAtom);
  return editor?.id === id ? editor : null;
};

export function patchMcpServerEditor(
  id: number,
  patch: Partial<Pick<McpServerEditor, "attempted" | "choice">>,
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

/** The environments the form lists, and what stops a save on the chosen ones. */
export function editorTargets(
  editor: McpServerEditor,
  environments: ReadonlyArray<ToolsEnvironment>,
) {
  const targets = toolFormTargets(
    editor.mode,
    environments,
    editor.environmentIds,
    editor.draft,
    editor.choice,
  );
  return {
    ...targets,
    problem: draftProblem(editor.draft, takenServerNames(editor.mode, toolNames(targets.chosen))),
  };
}

export const saveMcpServerEditor = (
  { mode, draft }: McpServerEditor,
  environments: ReadonlyArray<ToolsEnvironment>,
) =>
  saveServerDraftTo(environments, mode, draft, toolCommands, (environmentId) =>
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
  );
