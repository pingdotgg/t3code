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

import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { sheetForm } from "./sheetForm.ts";
import { readToolsEnvironments, toolCommands } from "./tools.ts";

interface McpServerEditorTarget {
  readonly mode: McpServerFormMode;
  /** The environments it saves to until the user picks others. An edit stays within them. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** After a server was added everywhere it was meant to go. */
  readonly onAdded: (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => void;
}

interface McpServerEditor extends McpServerEditorTarget {
  /** The draft the form opened with, to tell whether closing it would lose anything. */
  readonly opened: McpServerDraft;
  readonly draft: McpServerDraft;
  readonly attempted: boolean;
  readonly choice: ToolFormChoice;
  /** Saved everywhere it was meant to go, so its sheet closes without asking. */
  readonly finished: boolean;
  /** The server it edits went away. Stays set, also once another takes its name. */
  readonly removed: boolean;
}

/** The open form's draft, which the form and the variable page pushed over it both edit. */
export const mcpServerEditor = sheetForm<McpServerEditor>("nitro:mcp-server-editor");

/** Starts a draft; the caller then opens the McpServer route. */
export function startMcpServerEditor(target: McpServerEditorTarget): void {
  const draft = toolFormDraft(target.mode, readToolsEnvironments(), target.environmentIds);
  mcpServerEditor.start({
    ...target,
    opened: draft,
    draft,
    attempted: false,
    choice: environmentFormChoice(target.environmentIds),
    finished: false,
    removed: false,
  });
}

export const patchMcpServerEditor = (
  id: number,
  patch: Partial<Pick<McpServerEditor, "attempted" | "choice" | "finished" | "removed">>,
): void => mcpServerEditor.update(id, (editor) => ({ ...editor, ...patch }));

export const updateMcpServerDraft = (
  id: number,
  update: (draft: McpServerDraft) => Partial<McpServerDraft>,
): void =>
  mcpServerEditor.update(id, (editor) => ({
    ...editor,
    draft: { ...editor.draft, ...update(editor.draft) },
  }));

export function dropBlankVariable(id: number, variableId: number): void {
  const editor = mcpServerEditor.read(id);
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
