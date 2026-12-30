import { useAtomValue } from "@effect/atom-react";
import {
  tokenmaxxingPanel,
  tokenmaxxingState,
  type TokenmaxxingUsage,
} from "@t3tools/client-runtime/state/tokenmaxxing";
import { useMessages } from "gt-react";
import { ChevronDownIcon, CloudUploadIcon } from "lucide-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

export function Tokenmaxxing(usage: TokenmaxxingUsage) {
  const m = useMessages();
  const state = useAtomValue(tokenmaxxingState);
  const reporters = useAtomValue(serverEnvironment.tokenmaxxingReporters(usage.environments));
  if (!reporters.length) return null;
  const panel = tokenmaxxingPanel(
    appAtomRegistry,
    serverEnvironment.tokenmaxxing,
    reporters,
    state,
    usage,
    m,
  );
  return (
    <section className="rounded-xl border bg-card text-sm" aria-busy={panel.busy}>
      <Button
        variant="ghost"
        className="w-full justify-start"
        aria-expanded={panel.expanded}
        disabled={panel.busy}
        onClick={panel.toggle}
      >
        <CloudUploadIcon />
        {panel.title}
        {panel.account && <span className="truncate text-muted-foreground">{panel.account}</span>}
        <span className="ms-auto">
          <ChevronDownIcon className="in-aria-expanded:rotate-180" />
        </span>
      </Button>
      {panel.expanded && (
        <div className="flex flex-col gap-3 px-4 pb-4">
          <p className="text-muted-foreground">{panel.prompt}</p>
          <div className="flex flex-wrap gap-2">
            {panel.targets.map((host) => (
              <Button
                key={host.environmentId}
                size="sm"
                className="max-w-full"
                variant={host.selected ? "default" : "outline"}
                aria-pressed={host.selected}
                disabled={panel.busy}
                onClick={host.choose}
              >
                <span className="truncate">{host.label}</span>
              </Button>
            ))}
          </div>
          {panel.preview && (
            <div className="space-y-1 rounded-lg bg-muted/50 px-3 py-2">
              <div className="font-medium tabular-nums">{panel.preview}</div>
              <div className="break-words text-xs text-muted-foreground">{panel.machines}</div>
              <div className="max-h-24 overflow-auto break-words text-xs text-muted-foreground">
                {panel.models}
              </div>
            </div>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground">{panel.disclosure}</p>
          {panel.problem && (
            <p role="alert" className="text-destructive-foreground">
              {panel.problem}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {panel.actions.map((action) => (
              <Button
                size="sm"
                key={action.label}
                variant={action.primary ? "default" : "outline"}
                onClick={action.execute}
              >
                {action.label}
              </Button>
            ))}
            {panel.synced && (
              <span role="status" className="text-xs text-muted-foreground">
                {panel.synced}
              </span>
            )}
            {panel.busy && <span role="status">…</span>}
          </div>
        </div>
      )}
    </section>
  );
}
