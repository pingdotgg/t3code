import { useAtomValue } from "@effect/atom-react";
import { useGT, useLocale } from "gt-react";

import { usageArchiveControls } from "../../state/UsageArchiveCoordinator";
import { Button } from "../ui/button";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsSection } from "./settingsLayout";

export function UsageSynchronizationSettings() {
  const gt = useGT();
  const locale = useLocale();
  const searchableSetting = useSearchableSetting();
  const environments = useAtomValue(usageArchiveControls.environments);
  const candidates = useAtomValue(usageArchiveControls.candidates);
  const receipts = useAtomValue(usageArchiveControls.receipts);
  const statuses = useAtomValue(usageArchiveControls.status);
  const labels = {
    pending: gt("Synchronizing…"),
    failed: gt("Usage synchronization failed."),
    partial: gt("Some copies could not be synchronized. Try again."),
    success: gt("Usage synchronization confirmed."),
  };

  return (
    <SettingsSection {...searchableSetting("usage-synchronization")}>
      <p className="px-4 py-3 text-sm text-muted-foreground">
        {gt(
          "Connected environments save usage after a turn ends. Saved copies are available when the source is offline.",
        )}
      </p>
      {environments.map(({ id, label, connected }) => {
        const pending = statuses.get(id) === "pending";
        const status = statuses.get(id);
        const canSync = candidates.length > 1 && candidates.includes(id);
        return (
          <div
            key={id}
            className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-2 text-sm">
                <strong className="font-medium">{label}</strong>
                <span className="text-xs text-muted-foreground">
                  {connected ? gt("Online") : gt("Offline")}
                </span>
              </div>
              {receipts
                .filter((row) => row.environmentId === id && row.destinationId !== id)
                .map((row) => (
                  <p key={row.destinationId} className="text-xs text-muted-foreground">
                    {gt("Saved on {environment} · {date}", {
                      environment: row.destination,
                      date: new Date(row.readAt).toLocaleString(locale),
                    })}
                  </p>
                ))}
              {status && !pending && (
                <p role="status" className="text-xs text-muted-foreground">
                  {labels[status]}
                </p>
              )}
            </div>
            {canSync && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                aria-busy={pending}
                onClick={() => usageArchiveControls.request(id)}
              >
                {pending ? labels.pending : gt("Synchronize now")}
              </Button>
            )}
          </div>
        );
      })}
    </SettingsSection>
  );
}
