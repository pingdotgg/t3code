import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderPluginManagementInput,
  ProviderPluginManagementResult,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { useId, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

export function ProviderPluginsDialog({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const command = serverEnvironment.manageProviderPlugins;
  const canManage = useAtomValue(command.permissionAtom(environmentId));
  const manage = useAtomCommand(command, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [selection, setSelection] = useState<ProviderPluginManagementResult>();
  const [pending, setPending] = useState<ProviderPluginManagementInput["action"]>();
  const [error, setError] = useState<string>();
  const [changed, setChanged] = useState(false);

  if (!canManage) return null;

  const run = async (input: ProviderPluginManagementInput) => {
    if (pending) return;
    setPending(input.action);
    setError(undefined);
    const result = await manage({ environmentId, input });
    setPending(undefined);
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      setError(errorDisplayMessage(cause, m) ?? gt`Could not manage provider plugins.`);
      return;
    }
    setSelection(result.value);
    if (input.action !== "status") setChanged(true);
    if (input.action === "add") setUrl("");
  };

  const busy = pending !== undefined;
  return (
    <>
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={busy}
        onClick={() => {
          setUrl("");
          setOpen(true);
          setSelection(undefined);
          void run({ action: "status" });
        }}
      >
        <PuzzleIcon />
        <T>Plugins</T>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <T>Provider plugins</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Only add publishers you trust. Their code runs on <Var>{environmentLabel}</Var> and
                in its app, and can change at any time.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <form
              className="grid gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                if (url.trim()) void run({ action: "add", url: url.trim() });
              }}
            >
              <Label htmlFor={id}>
                <T>Plugin URL</T>
              </Label>
              <div className="flex gap-2">
                <Input
                  id={id}
                  type="url"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://example.com/provider.json"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  readOnly={busy}
                  required
                />
                <Button type="submit" disabled={busy || !url.trim()}>
                  {pending === "add" ? gt`Adding…` : gt`Add plugin`}
                </Button>
              </div>
            </form>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {pending === "status" ? <p role="status">{gt`Loading…`}</p> : null}
            {selection ? (
              <div className="grid gap-2">
                {selection.plugins.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{gt`No plugins installed.`}</p>
                ) : (
                  <ul className="divide-y rounded-lg border px-3">
                    {selection.plugins.map((plugin) => (
                      <li
                        key={plugin.pluginId}
                        className="flex items-start justify-between gap-3 py-2.5 text-sm"
                      >
                        <div className="grid min-w-0 gap-0.5">
                          <p className="break-words font-medium">
                            {plugin.title ?? plugin.pluginId}
                          </p>
                          {plugin.description ? (
                            <p className="break-words text-xs text-muted-foreground">
                              {plugin.description}
                            </p>
                          ) : null}
                          <p className="break-all text-xs text-muted-foreground">
                            {plugin.title ? `${plugin.pluginId} · ` : ""}
                            {plugin.releaseId} · {plugin.origin ?? gt`Local`}
                          </p>
                          {plugin.unavailable ? (
                            <p className="text-xs text-destructive">{plugin.unavailable}</p>
                          ) : null}
                        </div>
                        {plugin.unavailable ? (
                          <Badge variant="error">{gt`Unavailable`}</Badge>
                        ) : plugin.enabled ? (
                          <Badge variant="success">{gt`Enabled`}</Badge>
                        ) : (
                          <Badge variant="outline">{gt`Disabled`}</Badge>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {selection.overridden || changed ? (
                  <p role="status" className="text-sm text-muted-foreground">
                    {selection.overridden
                      ? gt`T3CODE_PROVIDER_PLUGINS overrides these saved plugins.`
                      : gt`Saved. Restart T3 Code on ${{ environment: environmentLabel }} to apply changes.`}
                  </p>
                ) : null}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            {selection?.plugins.some((plugin) => plugin.enabled) ? (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void run({ action: "disable" })}
              >
                <T>Disable all</T>
              </Button>
            ) : null}
            {selection?.canRollback ? (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void run({ action: "rollback" })}
              >
                <T>Roll back</T>
              </Button>
            ) : null}
            <Button variant="outline" onClick={() => setOpen(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
