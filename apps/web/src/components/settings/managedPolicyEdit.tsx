import type { ManagedPolicyDocument, UnifiedSettings } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EyeOffIcon } from "lucide-react";
import { createContext, useContext } from "react";

import { Toggle } from "../ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  policyEntry,
  withPolicyEntry,
  type ManagedSettingRef,
} from "../../plana/companyPolicy.logic";
import {
  policyRule,
  withHiddenSetting,
  withPolicyValues,
  type PolicyRule,
} from "./managedPolicyEdit.logic";

/**
 * Settings in "edit policy" mode: rows read and write a managed policy draft instead of the
 * user's settings, and each row the policy can manage offers default and lock controls.
 */
export interface ManagedPolicyEditor {
  readonly document: ManagedPolicyDocument;
  /** Built-in defaults under the draft's values, what a new user starts with. */
  readonly settings: UnifiedSettings;
  readonly update: (change: (document: ManagedPolicyDocument) => ManagedPolicyDocument) => void;
  /** The setting a Settings row (by search id) edits, or null when the policy can't set it there. */
  readonly settingForRow: (rowId: string | undefined) => ManagedSettingRef | null;
  readonly settingForKey: (key: string) => ManagedSettingRef | null;
}

const ManagedPolicyEditorContext = createContext<ManagedPolicyEditor | null>(null);

export const ManagedPolicyEditorProvider = ManagedPolicyEditorContext.Provider;

export function useManagedPolicyEditor(): ManagedPolicyEditor | null {
  return useContext(ManagedPolicyEditorContext);
}

/** While a policy is edited, writes a Settings patch into it instead of the user's settings. */
export function useManagedPolicyWrite():
  | ((patch: Readonly<Record<string, unknown>>) => void)
  | null {
  const editor = useManagedPolicyEditor();
  if (editor === null) return null;
  return (patch) => editor.update((doc) => withPolicyValues(doc, patch, editor.settingForKey));
}

export function ManagedPolicyRowControls(props: {
  readonly editor: ManagedPolicyEditor;
  readonly setting: ManagedSettingRef;
}) {
  const { editor, setting } = props;
  const gt = useGT();
  const choice = policyRule(editor.document, setting);
  const hidden = editor.document.ui?.hiddenSettings?.includes(setting.key) === true;
  const choose = (picked: PolicyRule) =>
    editor.update((doc) => {
      if (picked === "user") return withPolicyEntry(doc, setting, undefined);
      // Seed the displayed value, including any nested overrides this whole-row rule replaces.
      const seeded =
        policyEntry(doc, setting) === undefined ||
        Object.keys(doc[setting.scope === "server" ? "settings" : "clientSettings"] ?? {}).some(
          (key) => key.startsWith(`${setting.key}.`),
        )
          ? withPolicyValues(
              doc,
              {
                [setting.key]: (editor.settings as Readonly<Record<string, unknown>>)[setting.key],
              },
              () => setting,
            )
          : doc;
      const value = policyEntry(seeded, setting)?.value;
      return value === undefined
        ? doc
        : withPolicyEntry(seeded, setting, { value, locked: picked === "locked" });
    });
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <ToggleGroup
        aria-label={gt`Policy rule`}
        value={[choice]}
        onValueChange={(next) => {
          const picked = next[0];
          if (picked === "user" || picked === "default" || picked === "locked") choose(picked);
        }}
      >
        <ToggleGroupItem value="user">{gt`Users choose`}</ToggleGroupItem>
        <ToggleGroupItem value="default">{gt({ context: "policy rule" })`Default`}</ToggleGroupItem>
        <ToggleGroupItem value="locked">{gt({ context: "policy rule" })`Locked`}</ToggleGroupItem>
      </ToggleGroup>
      <Toggle
        size="compact"
        variant="outline"
        aria-label={gt`Hide from users`}
        pressed={hidden}
        onPressedChange={(pressed) =>
          editor.update((doc) => withHiddenSetting(doc, setting.key, pressed))
        }
      >
        <EyeOffIcon className="size-3" />
        {gt`Hide from users`}
      </Toggle>
    </div>
  );
}
