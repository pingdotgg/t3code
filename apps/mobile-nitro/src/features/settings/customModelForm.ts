import {
  type customModelCloseQuestion,
  type CustomModelDraft,
  customModelDraft,
  type CustomModelMode,
  type SettledCustomModel,
} from "@t3tools/client-runtime/custom-model-editor";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import * as Atom from "effect/reactivity/Atom";
import type { Msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { showAlert } from "../../ui/uikit.ts";
import type { useProviderInstanceEditor } from "./useProviderInstanceEditor.ts";

/** What the models page under the form knows now, which the form saves through. */
export interface CustomModelPage {
  /** The provider the page is about. */
  readonly key: string;
  readonly connected: boolean;
  readonly driver: ProviderDriverKind;
  readonly environmentLabel: string;
  /** Why custom models can't be changed, which can start while the form is open. */
  readonly lock: string | Msg | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
  readonly save: (
    customModels: ReadonlyArray<CustomModelDefinition>,
  ) => ReturnType<ReturnType<typeof useProviderInstanceEditor>["save"]>;
  readonly removed: (slug: string) => void;
}

/** A route of the sheet with its params, as `push` takes them. */
type FormPage = Parameters<StackNavigationProp<SettingsRoutes>["push"]>;

export interface CustomModelForm {
  /** Tells a save that finishes late from the form opened after it. */
  readonly id: number;
  readonly mode: CustomModelMode;
  readonly draft: CustomModelDraft;
  readonly problem: Extract<SettledCustomModel, { kind: "problem" }> | null;
  /** The last try, which can have arrived although its reply was lost. */
  readonly sent: CustomModelDefinition | null;
  readonly saving: boolean;
  /** Pushes pages of the sheet, the first of which presents it. */
  readonly open: (pages: ReadonlyArray<FormPage>) => void;
}

export const customModelPageAtom = Atom.make<CustomModelPage | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:custom-model-page"),
);

export const customModelFormAtom = Atom.make<CustomModelForm | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:custom-model-form"),
);

let forms = 0;

/** Starts a draft and opens its sheet. */
export function startCustomModel(mode: CustomModelMode, open: CustomModelForm["open"]): void {
  appAtomRegistry.set(customModelFormAtom, {
    id: ++forms,
    mode,
    draft: customModelDraft(mode),
    problem: null,
    sent: null,
    saving: false,
    open,
  });
  open([["CustomModel"]]);
}

export const readCustomModelForm = (id: number) => {
  const form = appAtomRegistry.get(customModelFormAtom);
  return form?.id === id ? form : null;
};

export function patchCustomModelForm(
  id: number,
  patch: Partial<Pick<CustomModelForm, "problem" | "sent" | "saving">>,
): void {
  const form = readCustomModelForm(id);
  if (form !== null) appAtomRegistry.set(customModelFormAtom, { ...form, ...patch });
}

export function changeCustomModel(
  id: number,
  update: (draft: CustomModelDraft) => CustomModelDraft,
): void {
  const form = readCustomModelForm(id);
  if (form !== null) {
    appAtomRegistry.set(customModelFormAtom, {
      ...form,
      draft: update(form.draft),
      problem: null,
    });
  }
}

export function closeCustomModel(id: number): void {
  if (readCustomModelForm(id) !== null) appAtomRegistry.set(customModelFormAtom, null);
}

/**
 * Asks before a closed sheet's draft is dropped. The system reports a swipe and Back only once the
 * sheet is gone, so staying presents it again.
 */
export async function askToCloseCustomModel(
  id: number,
  pages: ReadonlyArray<FormPage>,
  question: NonNullable<ReturnType<typeof customModelCloseQuestion>>,
  m: MessageResolver,
): Promise<void> {
  const choice = await showAlert(m(question.title), m(question.message), [
    { title: m(question.stay), style: "cancel" },
    { title: m(question.leave), style: "destructive" },
  ]);
  if (choice === 1) closeCustomModel(id);
  else readCustomModelForm(id)?.open(pages);
}
