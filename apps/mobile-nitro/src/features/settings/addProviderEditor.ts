import { settleFormSave, startFormSave } from "@t3tools/client-runtime/environment-form";
import {
  addProviderTo,
  type NewProviderForm,
  type newProviderCloseQuestion,
  newProviderForm,
  newProviderLateFailure,
  type NewProviderView,
  sameSentProvider,
} from "@t3tools/client-runtime/new-provider";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { StackNavigationProp } from "nitro-ui-navigation";
import * as Atom from "effect/reactivity/Atom";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { showAlert } from "../../ui/uikit.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";

/** Opens the new account once the sheet that added it has gone. */
type OnAdded = (
  instanceId: ProviderInstanceId,
  environmentIds: ReadonlyArray<EnvironmentId>,
) => void;

interface AddProviderEditor {
  /** Tells a save that finishes late from the form opened after it. */
  readonly id: number;
  readonly form: NewProviderForm;
  readonly onAdded: OnAdded;
  /** Pushes pages of the sheet, the first of which presents it. */
  readonly open: (pages: ReadonlyArray<AddProviderPage>) => void;
}

/** A route of the sheet with its params, as `push` takes them. */
export type AddProviderPage = Parameters<StackNavigationProp<SettingsRoutes>["push"]>;

/** What is entered for a new provider, which each page of the Add provider sheet edits. */
export const addProviderEditorAtom = Atom.make<AddProviderEditor | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:add-provider-editor"),
);

let editors = 0;

/** Starts a form; the caller then opens the AddProvider route. */
export function startAddProvider(
  environments: ReadonlyArray<ProvidersEnvironment>,
  onAdded: OnAdded,
  open: AddProviderEditor["open"],
): void {
  appAtomRegistry.set(addProviderEditorAtom, {
    id: ++editors,
    form: newProviderForm(environments),
    onAdded,
    open,
  });
}

const read = (id: number) => {
  const editor = appAtomRegistry.get(addProviderEditorAtom);
  return editor?.id === id ? editor : null;
};

export function updateAddProvider(
  id: number,
  update: (form: NewProviderForm) => NewProviderForm,
): void {
  const editor = read(id);
  if (editor !== null) {
    appAtomRegistry.set(addProviderEditorAtom, { ...editor, form: update(editor.form) });
  }
}

/** Drops the form, and any secret typed into it, once its sheet has closed. */
export function closeAddProvider(id: number): void {
  if (read(id) !== null) appAtomRegistry.set(addProviderEditorAtom, null);
}

/**
 * Asks before a closed sheet's form is dropped. The system reports a swipe and Back only once the
 * sheet is gone, so staying presents it again.
 */
export async function askToCloseAddProvider(
  id: number,
  pages: ReadonlyArray<AddProviderPage>,
  question: NonNullable<ReturnType<typeof newProviderCloseQuestion>>,
  title: string,
  m: MessageResolver,
): Promise<void> {
  const saving = (read(id)?.form.choice.saving.size ?? 0) > 0;
  const choice = await showAlert(m(question.title), m(question.message), [
    { title: m(question.stay), style: "cancel" },
    { title: m(question.leave), style: "destructive" },
  ]);
  const editor = read(id);
  if (choice !== 1) {
    editor?.open(pages);
    return;
  }
  closeAddProvider(id);
  const settled = editor?.form.choice;
  if (!saving || !settled || settled.saving.size > 0 || settled.attempt === null) return;
  // The save failed while the question was open, so nothing has shown that yet.
  const failure = newProviderLateFailure(settled.attempt.outcome, title, m);
  if (failure !== null) void showAlert(failure.title, failure.message);
}

/** Moves on to sign-in, also when the user went back a page while the provider was saved. */
export function showAddProviderSignIn(id: number, pages: ReadonlyArray<string>): void {
  // Both a reply and the environment's own report can say it was added.
  if (!pages.includes("AddProvider") || pages.includes("AddProviderSignIn")) return;
  read(id)?.open([
    ...(pages.includes("AddProviderDetails") ? [] : [["AddProviderDetails"] as AddProviderPage]),
    ["AddProviderSignIn"],
  ]);
}

/** Adds the provider where it is still missing. True once every chosen environment has it. */
export async function saveAddProvider(
  id: number,
  { sent, targets: { chosen, reached, waiting }, title }: NewProviderView,
  m: MessageResolver,
): Promise<boolean> {
  if (sent === null) return false;
  updateAddProvider(id, (form) => ({
    ...form,
    attempted: true,
    choice: startFormSave(form.choice, chosen),
  }));
  const outcome = await addProviderTo(
    chosen,
    sent,
    (environmentId) =>
      appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.providerInstances,
    (environmentId, providerInstanceMutation) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.mutateProviderInstance,
        { environmentId, input: { patch: {}, providerInstanceMutation } },
        // A failure's cause can hold what was typed, so it's shown and not logged.
        { reportFailure: false, reportDefect: false },
      ),
    (environmentId, agentId) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.prepareAcpRegistryAgent,
        { environmentId, input: { agentId } },
        { reportFailure: false, reportDefect: false },
      ),
  );
  if (read(id) === null) {
    // The sheet that would say so was closed meanwhile.
    const failure = newProviderLateFailure(outcome, title, m);
    if (failure !== null) void showAlert(failure.title, failure.message);
    return false;
  }
  updateAddProvider(id, (form) => ({
    ...form,
    choice: settleFormSave(form.choice, sent, reached, outcome, sameSentProvider),
  }));
  return outcome.failed.length === 0 && waiting.length === 0;
}
