import type { ProviderInstanceDraft } from "@t3tools/client-runtime/provider-instance-draft";
import type { ProviderInstanceDescription } from "@t3tools/client-runtime/provider-instance-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useLayoutEffect } from "react";

import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import type { useProviderInstanceEditor } from "./useProviderInstanceEditor.ts";

interface ProviderEditor {
  readonly environment: SettingsTarget;
  readonly description: ProviderInstanceDescription;
  readonly save: ReturnType<typeof useProviderInstanceEditor>["save"];
}

/**
 * The provider pages on screen. A form opened over one is a route of its own, and saves through
 * the page so both start from the same saved instance.
 */
const editors = new Map<string, ProviderEditor>();
const keyOf = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) =>
  `${environmentId}:${instanceId}`;

/** Undefined while the page has no connection. */
export const readProviderEditor = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) =>
  editors.get(keyOf(environmentId, instanceId));

/** Text of a page that has closed, for the page about to be opened in its place. */
const heldDrafts = new Map<string, ProviderInstanceDraft>();

export const holdProviderDraft = (
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  draft: ProviderInstanceDraft,
) => {
  heldDrafts.set(keyOf(environmentId, instanceId), draft);
};

export const readHeldProviderDraft = (
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
) => heldDrafts.get(keyOf(environmentId, instanceId));

export const dropHeldProviderDraft = (
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
) => {
  heldDrafts.delete(keyOf(environmentId, instanceId));
};

export function ProviderEditorScope(props: ProviderEditor) {
  const { environment, description, save } = props;
  const key = keyOf(environment.environmentId, description.row.instanceId);
  useLayoutEffect(() => {
    const editor = { environment, description, save };
    editors.set(key, editor);
    return () => {
      if (editors.get(key) === editor) editors.delete(key);
    };
  });
  return null;
}
