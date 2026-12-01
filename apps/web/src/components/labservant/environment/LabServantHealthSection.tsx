import type { EnvironmentId, LabServantHealthSummary } from "@t3tools/contracts";
import {
  BugIcon,
  CircleDotIcon,
  DatabaseIcon,
  FileWarningIcon,
  GitBranchIcon,
  MoreHorizontalIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  ZapIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type ComponentType, type ReactNode, useState } from "react";

import { formatBytes } from "../../../lib/formatBytes";
import { cn } from "../../../lib/utils";
import { RelativeTime } from "../../RelativeTime";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import {
  LABSERVANT_DISABLED_REASONS,
  type LabServantHealthCheck,
  labservantHealthChecks,
  type LabServantHealthFix,
  labservantHealthFixState,
  type LabServantHealthTone,
  type LabServantMenuContext,
} from "./labservantEnvironment.logic";
import { LabServantHerdRow } from "./LabServantHerdRow";

const TONE_CLASS: Record<LabServantHealthTone, string> = {
  ok: "text-success-foreground",
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
  neutral: "text-muted-foreground",
};

const FIX_LABELS: Record<LabServantHealthFix, string> = {
  migrate: msg("Run migrations"),
  viewLogs: msg("View logs"),
  startDev: msg("Start dev stack"),
  syncEnv: msg("Add missing keys"),
  changeClient: msg("Change client…"),
  refresh: msg("Check again"),
};

function checkPresentation(
  check: LabServantHealthCheck,
  health: LabServantHealthSummary,
  devRunning: boolean,
  gt: ReturnType<typeof useGT>,
): { icon: ComponentType<{ className?: string }>; title: string; detail: ReactNode } {
  switch (check.id) {
    case "migrations":
      return {
        icon: CircleDotIcon,
        title:
          health.pendingMigrations > 0
            ? gt("{count, plural, one {# pending migration} other {# pending migrations}}", {
                count: health.pendingMigrations,
              })
            : gt("Database schema is up to date"),
        detail:
          health.pendingMigrations > 0
            ? null
            : gt("All migration files in this checkout have run."),
      };
    case "unknownMigrations":
      return {
        icon: GitBranchIcon,
        title: gt(
          "{count, plural, one {# migration} other {# migrations}} from other commits in the database",
          { count: health.unknownMigrations },
        ),
        detail: (
          <>
            <span className="block break-all font-mono">
              {health.unknownNames.join(", ")}
              {health.unknownMigrations > health.unknownNames.length ? ", …" : ""}
            </span>
            <T>
              They usually come from a branch checked out for a browser check; Back to master
              doesn't roll migrations back. If master breaks, Change client gives a fresh copy.
            </T>
          </>
        ),
      };
    case "errors":
      return {
        icon: BugIcon,
        title:
          health.errorsLastHour > 0
            ? gt("{count, plural, one {# error} other {# errors}} logged in the last hour", {
                count: health.errorsLastHour,
              })
            : gt("No errors in the last hour"),
        detail: null,
      };
    case "dev":
      return {
        icon: ZapIcon,
        title: devRunning
          ? gt("Dev stack is running")
          : health.vite !== null
            ? gt("Vite is running")
            : gt("Using built frontend assets"),
        detail:
          health.vite !== null ? (
            <span className="break-all font-mono">{health.vite}</span>
          ) : devRunning ? null : (
            gt("Start the dev stack for hot reload, logs and background services.")
          ),
      };
    case "env":
      return {
        icon: FileWarningIcon,
        title: gt("{count, plural, one {# key} other {# keys}} in .env.example missing from .env", {
          count: health.envMissing,
        }),
        detail: null,
      };
    case "anonymized":
      return {
        icon: ShieldCheckIcon,
        title:
          health.anonymized === false
            ? gt("This database is not anonymised")
            : health.anonymized === true
              ? gt("Personal data is anonymised")
              : gt("Anonymisation not verified"),
        detail:
          health.anonymized === false
            ? gt("Run labservant:users:anonymize before sharing screenshots or data.")
            : health.anonymized === true
              ? null
              : gt("Check anonymisation before sharing screenshots or data."),
      };
    default: {
      const index = Number(check.id.slice("problem:".length));
      return { icon: TriangleAlertIcon, title: health.problems[index] ?? "", detail: null };
    }
  }
}

function HealthFixMenu(props: {
  readonly title: string;
  readonly fixes: ReadonlyArray<LabServantHealthFix>;
  readonly context: LabServantMenuContext;
  readonly onFix: (fix: LabServantHealthFix) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-micro"
            aria-label={gt("Fixes for {check}", { check: props.title })}
          >
            <MoreHorizontalIcon className="size-3.5" />
          </Button>
        }
      />
      <MenuPopup align="end" side="bottom">
        {props.fixes.map((fix) => {
          const state = labservantHealthFixState(fix, props.context);
          const item = (
            <MenuItem
              key={fix}
              className={state !== null ? "data-disabled:pointer-events-auto" : undefined}
              disabled={state !== null}
              onClick={() => props.onFix(fix)}
            >
              {resolve(FIX_LABELS[fix])}
            </MenuItem>
          );
          return state === null ? (
            item
          ) : (
            <SharedTooltipTrigger
              key={fix}
              render={item}
              label={resolve(LABSERVANT_DISABLED_REASONS[state])}
            />
          );
        })}
      </MenuPopup>
    </Menu>
  );
}

/** Health checks with each check's fix in its row menu, then the database sizes. */
export function LabServantHealthSection(props: {
  readonly environmentId: EnvironmentId;
  readonly context: LabServantMenuContext;
  readonly devRunning: boolean;
  readonly canViewLogs: boolean;
  readonly onFix: (fix: LabServantHealthFix) => void;
}) {
  const gt = useGT();
  const { view } = props.context;
  const health = view.health;
  const [herdRevision, setHerdRevision] = useState(0);
  if (health === undefined) {
    return (
      <p className="px-2 py-1.5 text-muted-foreground text-xs">
        <T>Checking health…</T>
      </p>
    );
  }
  const checks = labservantHealthChecks(view);
  return (
    <div className="flex flex-col">
      <ul className="flex flex-col">
        {checks.map((check) => {
          const fixes = props.canViewLogs
            ? check.fixes
            : check.fixes.filter((fix) => fix !== "viewLogs");
          const {
            icon: Icon,
            title,
            detail,
          } = checkPresentation(check, health, props.devRunning, gt);
          return (
            <li
              key={check.id}
              className="group/health-row flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60"
            >
              <Icon className={cn("mt-0.5 size-3.5 shrink-0", TONE_CLASS[check.tone])} />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-xs">{title}</span>
                {detail !== null ? (
                  <span className="text-2xs text-muted-foreground">{detail}</span>
                ) : null}
              </div>
              {fixes.length > 0 ? (
                <HealthFixMenu
                  title={title}
                  fixes={fixes}
                  context={props.context}
                  onFix={props.onFix}
                />
              ) : null}
            </li>
          );
        })}
        {view.environment?.status === "ready" ? (
          // Check now asks Herd again by mounting a fresh row.
          <LabServantHerdRow
            key={herdRevision}
            environmentId={props.environmentId}
            target={view.environment.id}
            available={props.context.capabilities.herd}
          />
        ) : null}
        {view.environment !== null ? (
          <li className="flex items-start gap-2 px-2 py-1.5">
            <DatabaseIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <span className="text-xs">
              {gt("Application database {app} · tests {tests}", {
                app: formatBytes(health.databaseBytes),
                tests: formatBytes(health.testDatabaseBytes),
              })}
            </span>
          </li>
        ) : null}
      </ul>
      <footer className="flex items-center justify-between px-2 pt-1 text-2xs text-muted-foreground">
        <span>
          <T context="followed by a relative time such as 5m ago or just now">
            Checked{" "}
            <Var>
              <RelativeTime timestamp={health.checkedAt} />
            </Var>
          </T>
        </span>
        <Button
          size="xs"
          variant="ghost"
          disabled={!props.context.canAct}
          onClick={() => {
            setHerdRevision((revision) => revision + 1);
            props.onFix("refresh");
          }}
        >
          <T context="verb, button">Check now</T>
        </Button>
      </footer>
    </div>
  );
}
