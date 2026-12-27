// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  createEnvironmentDoctor,
  doctorFilters,
  doctorLabels,
  doctorStatus,
  doctorSummary,
  groupDoctorChecks,
  type DoctorFilter,
} from "@t3tools/client-runtime/environment-doctor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DoctorCheckResult, DoctorFixAction } from "@t3tools/contracts/environmentDoctor";
import { useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  CircleCheckIcon,
  CircleXIcon,
  CopyIcon,
  MinusCircleIcon,
  RefreshCwIcon,
  SettingsIcon,
  StethoscopeIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from "lucide-react";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const appearance = {
  error: { variant: "error", Icon: CircleXIcon, color: "text-destructive-foreground" },
  warning: { variant: "warning", Icon: TriangleAlertIcon, color: "text-warning-foreground" },
  ok: { variant: "success", Icon: CircleCheckIcon, color: "text-success-foreground" },
  skipped: { variant: "secondary", Icon: MinusCircleIcon, color: "text-muted-foreground" },
} as const;

export function EnvironmentDoctor({ environmentId }: { environmentId: EnvironmentId }) {
  const registry = useContext(RegistryContext);
  const canRun = useAtomValue(serverEnvironment.runDoctor.permissionAtom(environmentId));
  const canFix = useAtomValue(serverEnvironment.applyDoctorFix.permissionAtom(environmentId));
  const [doctor] = useState(() =>
    createEnvironmentDoctor(registry, environmentId, serverEnvironment),
  );
  const state = useSyncExternalStore(doctor.subscribe, doctor.getSnapshot);
  const m = useMessages();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opening the Doctor tab or palette action requests a fresh host report.
  useEffect(() => {
    if (canRun) void doctor.run(m);
  }, [canRun, doctor, m]);
  const { report, busy, error } = state;
  const { run } = doctor;
  const gt = useGT();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const [filter, setFilter] = useState<DoctorFilter>("all");
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: gt`Command copied` }),
    onError: () => toastManager.add({ type: "error", title: gt`Could not copy command` }),
  });
  const act = async (check: DoctorCheckResult, fix: DoctorFixAction) => {
    if (fix.kind === "copy-command") return copyToClipboard(fix.command);
    if (fix.kind === "open-settings")
      return navigate({ to: "/settings/providers", search: { machine: environmentId } });
    if (!canFix || busy) return;
    if (
      fix.requiresConfirmation &&
      !(await requestConfirmDialog(fix.description + "\n\n" + fix.command))
    )
      return;
    await run(m, { checkId: check.id, fixId: fix.id });
  };
  const summary = report && doctorSummary(report, m);
  return (
    <div className="space-y-5">
      <SettingsSection
        {...setting("environment-doctor")}
        title={gt`Environment Doctor`}
        icon={<StethoscopeIcon className="size-4" />}
        headerAction={
          <Button size="sm" disabled={busy || !canRun} onClick={() => void run(m)}>
            <RefreshCwIcon />
            {busy ? gt`Checking…` : gt`Run Diagnostics`}
          </Button>
        }
      >
        {!canRun || error ? (
          <p role="alert" className="px-4 py-3 text-sm text-destructive-foreground">
            {error ?? gt`You don’t have permission to check this environment.`}
          </p>
        ) : null}
        {summary && report ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="space-y-1">
              <div className="flex items-baseline gap-2">
                <span className="text-2xl font-semibold tracking-tight tabular-nums">
                  {summary.score === null ? "–" : summary.score + "%"}
                </span>
                <span className="text-sm font-medium">{gt`Health score`}</span>
              </div>
              <div className="text-xs text-muted-foreground">
                {report.platform} · {report.arch} ·{" "}
                {new Date(report.checkedAt).toLocaleTimeString()}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {summary.badges.map(({ status, count, label }) => (
                <Badge key={status} size="lg" variant={appearance[status].variant}>
                  {count} {label}
                </Badge>
              ))}
            </div>
          </div>
        ) : busy ? (
          <p className="p-4 text-sm text-muted-foreground">{gt`Checking tools and services on this environment…`}</p>
        ) : null}
      </SettingsSection>
      {report ? (
        <>
          <div className="flex flex-wrap gap-1.5 px-1">
            {doctorFilters.map((key) => (
              <Button
                key={key}
                size="sm-pill"
                aria-pressed={filter === key}
                variant={filter === key ? "default" : "outline"}
                onClick={() => setFilter(key)}
              >
                {m(doctorLabels[key])}
              </Button>
            ))}
          </div>
          {groupDoctorChecks(report.checks, filter).map((group) => (
            <SettingsSection key={group.category} title={m(doctorLabels[group.category])}>
              {group.rows.map((check) => {
                const { Icon, color, variant } = appearance[check.status];
                return (
                  <details key={check.id} className="group">
                    <summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg px-4 py-3 hover:bg-muted/40">
                      <Icon className={"size-4 shrink-0 " + color} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
                          {check.title}
                          <span className="font-mono text-xs text-muted-foreground">
                            {check.version}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground">{check.summary}</p>
                      </div>
                      <Badge variant={variant}>{m(doctorStatus[check.status])}</Badge>
                      <ChevronRightIcon className="size-4 text-muted-foreground group-open:rotate-90" />
                    </summary>
                    <div className="space-y-2 pe-4 pb-3 ps-11 text-xs text-muted-foreground">
                      <p>{check.detail}</p>
                      {check.fixActions.map((fix) => (
                        <div key={fix.id} className="flex flex-wrap items-center gap-2">
                          {fix.command ? (
                            <code className="rounded-md bg-muted px-2 py-1.5 text-foreground">
                              {fix.command}
                            </code>
                          ) : null}
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={fix.kind === "run-command" && (!canFix || busy)}
                            onClick={() => void act(check, fix)}
                          >
                            {fix.kind === "open-settings" ? (
                              <SettingsIcon />
                            ) : fix.kind === "copy-command" ? (
                              <CopyIcon />
                            ) : (
                              <WrenchIcon />
                            )}
                            {fix.label}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </details>
                );
              })}
            </SettingsSection>
          ))}
        </>
      ) : null}
    </div>
  );
}
