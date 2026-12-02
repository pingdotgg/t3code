import type { EnvironmentId, LabServantHerdDiagnostics } from "@t3tools/contracts";
import { ServerIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { cn } from "../../../lib/utils";
import { useLabServantRead } from "./useLabServantCommands";

/** Herd's view of one environment's site, as LS Manager's Herd diagnostics showed it. */
export function LabServantHerdRow(props: {
  readonly environmentId: EnvironmentId;
  readonly target: string;
  /** False off macOS: nothing is asked and the row says so. */
  readonly available: boolean;
}) {
  const gt = useGT();
  const { canRead, read } = useLabServantRead(props.environmentId, true);
  const [diagnostics, setDiagnostics] = useState<LabServantHerdDiagnostics | null>(null);
  const fetchHerd = useEffectEvent((target: string) =>
    read({ _tag: "herd", environmentId: target }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks Herd on the server for this site's diagnostics
  useEffect(() => {
    if (!props.available || !canRead) return;
    let active = true;
    void fetchHerd(props.target).then((result) => {
      if (active) setDiagnostics(result?.diagnostics ?? null);
    });
    return () => {
      active = false;
    };
  }, [props.available, canRead, props.target]);

  if (!props.available) {
    return (
      <Row tone="neutral" title={gt("Herd isn't available on this machine")}>
        <T>The site isn't linked. Use the dev stack to run the app.</T>
      </Row>
    );
  }
  if (diagnostics === null) {
    return <Row tone="neutral" title={gt("Checking Herd…")} />;
  }
  const { runtime, site } = diagnostics;
  const node = site?.node.trim();
  const showNode = node !== undefined && node !== "" && node.toLowerCase() !== "unknown";
  const facts = [
    diagnostics.isolatedPhp === null
      ? null
      : gt("PHP {version}", { version: diagnostics.isolatedPhp }),
    showNode ? gt("Node {version}", { version: node }) : null,
    diagnostics.linked ? (diagnostics.secured ? "HTTPS" : "HTTP") : null,
  ].filter((fact) => fact !== null);
  return (
    <Row
      tone={diagnostics.problems.length > 0 ? "warning" : diagnostics.linked ? "ok" : "neutral"}
      title={
        diagnostics.linked
          ? gt("Herd site {facts}", { facts: facts.join(" · ") })
          : gt("Herd doesn't know this site")
      }
    >
      {runtime !== undefined ? (
        <span className="block">
          {gt("Herd {version} · PHP-FPM {fpm}", { version: runtime.version, fpm: runtime.fpm })}
          {site?.artisanDev === true ? ` · ${gt("artisan dev detected")}` : ""}
        </span>
      ) : null}
      {diagnostics.problems.map((problem) => (
        <span key={problem} className="block text-warning-foreground">
          {problem}
        </span>
      ))}
    </Row>
  );
}

const TONE_CLASS = {
  ok: "text-success-foreground",
  warning: "text-warning-foreground",
  neutral: "text-muted-foreground",
} as const;

function Row(props: {
  readonly tone: keyof typeof TONE_CLASS;
  readonly title: string;
  readonly children?: ReactNode;
}) {
  return (
    <li className="flex items-start gap-2.5 px-3 py-2">
      <ServerIcon aria-hidden className={cn("mt-0.5 size-3.5 shrink-0", TONE_CLASS[props.tone])} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-xs">{props.title}</span>
        {props.children === undefined ? null : (
          <span className="text-2xs text-muted-foreground">{props.children}</span>
        )}
      </div>
    </li>
  );
}
