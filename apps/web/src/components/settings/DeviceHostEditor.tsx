import { toAsciiDigits } from "@t3tools/client-runtime/ascii-digits";
import { T, useGT, plural, part } from "gt-react";
import { useState } from "react";
import * as Option from "effect/Option";
import type { SshDeviceHostConfig } from "@t3tools/contracts/device";
import { CheckIcon, ChevronDownIcon, MonitorIcon, XIcon } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { DeviceHostAvailability } from "../device/DeviceHostAvailability";
import { useHostConnectionChecks } from "./useHostConnectionChecks";
import {
  deviceHostConnectionKey,
  parseDeviceHostDraft,
  type DeviceHostCheckTarget,
} from "./deviceHostConnectionChecks";

const EXAMPLE_HOST_NAME = "Mac mini";

export function DeviceHostEditor({
  host,
  isNew,
  removed,
  targets,
  busy,
  onSave,
  onClose,
}: {
  host: SshDeviceHostConfig;
  isNew: boolean;
  /** Another client or an agent removed the host being edited, and saving would add it back. */
  removed: boolean;
  targets: ReadonlyArray<DeviceHostCheckTarget>;
  busy: boolean;
  onSave: (host: SshDeviceHostConfig) => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      {/* The form owns the draft so a keystroke re-renders it, not the dialog chrome. */}
      <DialogPopup showCloseButton={!busy}>
        <DeviceHostEditorForm
          host={host}
          isNew={isNew}
          removed={removed}
          targets={targets}
          busy={busy}
          onSave={onSave}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

function DeviceHostEditorForm({
  host,
  isNew,
  removed,
  targets,
  busy,
  onSave,
  onClose,
}: {
  host: SshDeviceHostConfig;
  isNew: boolean;
  removed: boolean;
  targets: ReadonlyArray<DeviceHostCheckTarget>;
  busy: boolean;
  onSave: (host: SshDeviceHostConfig) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(host);
  const [portInput, setPortInput] = useState(String(host.port ?? ""));
  const [expandedChecks, setExpandedChecks] = useState<{ key: string; open: boolean } | null>(null);
  const { checks, testConnection } = useHostConnectionChecks(targets);
  const connectionKey = deviceHostConnectionKey(draft);
  const results = checks[connectionKey];
  const checking = Object.values(results ?? {}).some((check) => check.status === "pending");
  const input = parseDeviceHostDraft({ ...draft, label: draft.label.trim() || draft.target });
  const valid = Option.isSome(input);
  const failed = Object.values(results ?? {}).filter((check) => check.status === "failed").length;
  const checksOpen =
    targets.length === 1 ||
    (expandedChecks?.key === connectionKey ? expandedChecks.open : failed > 0);
  const checkSummary = checking
    ? gt`Checking environments…`
    : results
      ? failed
        ? gt`${plural(
            { failed },
            {
              other: part`${{ failed }} of ${{ total: targets.length }} failed`,
            },
          )}`
        : gt`Connection checks passed`
      : gt`Check access before saving`;
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (Option.isSome(input) && draft.label.trim() && !busy && !checking && !removed)
          onSave(input.value);
      }}
    >
      <DialogHeader>
        <DialogTitle>{isNew ? gt`Add device host` : gt`Edit device host`}</DialogTitle>
        <DialogDescription>
          {targets.length === 1
            ? gt`Connect from ${{ environment: targets[0]?.label }}.`
            : gt`${plural(
                { count: targets.length },
                {
                  other: part`Connect from ${{ count: targets.length }} selected environments.`,
                },
              )}`}{" "}
          <T>Hosts on the same machine are skipped.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="block space-y-1.5 text-sm">
          <span>
            <T>Name</T>
          </span>
          <Input
            autoFocus
            required
            value={draft.label}
            disabled={busy}
            onChange={(event) => {
              const label = event.target.value;
              setDraft((current) => ({ ...current, label }));
            }}
            placeholder={EXAMPLE_HOST_NAME}
          />
        </label>
        <label className="block space-y-1.5 text-sm">
          <span>
            <T>SSH target</T>
          </span>
          <Input
            dir="ltr"
            required
            value={draft.target}
            disabled={busy}
            onChange={(event) => {
              const target = event.target.value;
              setDraft((current) => ({ ...current, target }));
            }}
            placeholder={gt`user@host or SSH alias`}
          />
        </label>
        <details
          open={host.port !== undefined || host.identityFile !== undefined || undefined}
          className="text-sm"
        >
          <summary className="cursor-pointer text-muted-foreground">
            <T>SSH options</T>
          </summary>
          <div className="mt-3 grid grid-cols-[minmax(0,1fr)_7rem] gap-3">
            <label className="block space-y-1.5">
              <span>
                <T>Identity file</T>
              </span>
              <Input
                dir="ltr"
                value={draft.identityFile ?? ""}
                disabled={busy}
                onChange={(event) => {
                  const identityFile = event.target.value;
                  setDraft((current) => {
                    const { identityFile: _, ...rest } = current;
                    return identityFile ? { ...rest, identityFile } : rest;
                  });
                }}
                placeholder={gt`SSH config default`}
              />
            </label>
            <label className="block space-y-1.5">
              <span>
                <T>Port</T>
              </span>
              <Input
                inputMode="numeric"
                value={portInput}
                disabled={busy}
                onChange={(event) => {
                  setPortInput(event.target.value);
                  const port = toAsciiDigits(event.target.value.trim());
                  setDraft((current) => {
                    const { port: _, ...rest } = current;
                    // 0 is out of range, so text that is not a number keeps Save disabled.
                    return port ? { ...rest, port: /^\d+$/.test(port) ? Number(port) : 0 } : rest;
                  });
                }}
                placeholder={gt({ context: "uses the default SSH port" })`Default`}
              />
            </label>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            <T>Optional. Resolved separately on each environment.</T>
          </p>
        </details>
        <Collapsible
          open={checksOpen}
          onOpenChange={(open) => setExpandedChecks({ key: connectionKey, open })}
          render={<div className="rounded-lg border border-border/60" />}
        >
          <div className="flex items-center justify-between gap-3 px-3 py-2.5">
            {targets.length === 1 ? (
              <p role="status" className="text-xs text-muted-foreground">
                {checkSummary}
              </p>
            ) : (
              <div className="min-w-0 text-xs [--inline-button-white-space:normal]">
                <CollapsibleTrigger
                  disabled={!results}
                  aria-label={gt`${{ summary: checkSummary }}. Per-machine results`}
                  render={<InlineButton tone="muted" />}
                >
                  <span role="status" className="text-left">
                    {checkSummary}
                  </span>
                  {results ? (
                    <ChevronDownIcon
                      className={`size-3 shrink-0 ${checksOpen ? "rotate-180" : ""}`}
                    />
                  ) : null}
                </CollapsibleTrigger>
              </div>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || checking || !valid}
              onClick={() => {
                if (Option.isSome(input)) void testConnection(input.value);
              }}
            >
              {checking ? <Spinner size="xs" /> : null} <T>Test connection</T>
            </Button>
          </div>
          {results ? (
            <CollapsiblePanel
              render={<ul className="border-t border-border/60 divide-y divide-border/40" />}
            >
              {targets.map((target) => {
                const result = results[target.environmentId];
                if (!result) return null;
                return (
                  <li key={target.environmentId} className="px-3 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-3">
                      <span dir="auto" className="truncate font-medium">
                        {target.label}
                      </span>
                      <span
                        className={`flex shrink-0 items-center gap-1.5 ${result.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
                      >
                        {result.status === "pending" ? (
                          <>
                            <Spinner size="xs" /> <T>Checking…</T>
                          </>
                        ) : result.status === "local" ? (
                          <>
                            <MonitorIcon className="size-3" /> <T>Already available locally</T>
                          </>
                        ) : result.status === "failed" ? (
                          <>
                            <XIcon className="size-3" />{" "}
                            {gt({ context: "connection check status" })`Failed`}
                          </>
                        ) : (
                          <>
                            <CheckIcon className="size-3" /> <T>Connected</T>
                          </>
                        )}
                      </span>
                    </div>
                    {result.status === "connected" ? (
                      <div className="mt-1.5">
                        <DeviceHostAvailability platforms={result.platforms} />
                      </div>
                    ) : null}
                    {result.status === "failed" ? (
                      <details className="mt-1.5 text-muted-foreground">
                        <summary className="cursor-pointer">
                          <T>Show error</T>
                        </summary>
                        <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words">
                          {result.error}
                        </p>
                      </details>
                    ) : null}
                  </li>
                );
              })}
            </CollapsiblePanel>
          ) : null}
        </Collapsible>
        {removed ? (
          <p className="text-xs text-destructive" role="alert">
            <T>This device host no longer exists.</T>
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="submit"
          disabled={busy || checking || !valid || !draft.label.trim() || removed}
        >
          {busy ? <Spinner size="xs" /> : null} <T>Save host</T>
        </Button>
      </DialogFooter>
    </form>
  );
}
