import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import { useGT, useMessages } from "gt-react";

import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";

export function useSettingsCommandError(id: SettingsSearchItemId) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  return (failure: Parameters<typeof atomCommandFailureMessage>[0]) =>
    isUnknownRequestTag(failure.cause)
      ? gt`${{ title: setting(id).title }} requires a supporting environment. Connect or update an environment to continue.`
      : atomCommandFailureMessage(failure, m);
}
