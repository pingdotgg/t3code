import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { useQuoteBookmarkSync } from "~/hooks/useQuoteBookmarkSync";
import { persistClientSettingsUpdate } from "~/hooks/useSettings";
import { bookmarksToCopy, useSelectionQuoteStore } from "~/lib/selectionQuotes";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function QuoteBookmarkSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const { entries } = useSelectionQuoteStore();
  const { environmentId, bookmarks, canEdit, write } = useQuoteBookmarkSync();
  const [pending, setPending] = useState(false);
  const current = environments.find((env) => env.environmentId === environmentId);
  const missing = bookmarks ? bookmarksToCopy(entries, bookmarks) : [];
  const localLabel = gt`This device only`;
  const choose = async (target: EnvironmentId | null) => {
    if (pending || target === environmentId) return;
    setPending(true);
    try {
      if (target && !(await write(target, []))) return;
      await persistClientSettingsUpdate((settings) => ({
        ...settings,
        quoteBookmarkSyncEnvironmentId: target,
      }));
    } catch {
      toastManager.add({ type: "error", title: gt`Setting not saved` });
    } finally {
      setPending(false);
    }
  };
  const copy = async () => {
    if (!environmentId || pending || !canEdit) return;
    setPending(true);
    try {
      await write(
        environmentId,
        missing.map((next) => ({ next })),
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <SettingsRow
      {...setting("quote-bookmarks")}
      devicePreference
      description={gt`Choose the same environment on each device. Anyone with access to it can see shared bookmarks. History and favorites stay on this device.`}
      control={
        <Select<string>
          value={environmentId ?? ""}
          disabled={pending}
          onValueChange={(value) => {
            if (value === "") void choose(null);
            else {
              const target = environments.find((env) => env.environmentId === value);
              if (target && writable.has(target.environmentId)) void choose(target.environmentId);
            }
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto min-w-0 max-w-full"
            aria-label={gt`Sync quote bookmarks`}
          >
            <SelectValue>
              {environmentId ? (current?.label ?? gt`Unavailable`) : localLabel}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="">{localLabel}</SelectItem>
            {environments.map((env) => (
              <SelectItem
                key={env.environmentId}
                value={env.environmentId}
                disabled={!writable.has(env.environmentId) || env.connection.phase !== "connected"}
              >
                {env.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {!canEdit ? (
        <p className="text-sm text-muted-foreground">{gt`Reconnect with settings access to edit synced bookmarks.`}</p>
      ) : missing.length > 0 ? (
        <div className="py-2">
          <Button size="sm" variant="outline" disabled={pending} onClick={() => void copy()}>
            {gt`Copy local bookmarks`}
          </Button>
        </div>
      ) : null}
    </SettingsRow>
  );
}
