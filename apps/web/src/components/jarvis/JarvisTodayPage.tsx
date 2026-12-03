import { useAtomValue } from "@effect/atom-react";
import { Navigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { startJarvisToday } from "../../rpc/jarvis";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { jarvisTodayView } from "./jarvisToday.logic";
import { useJarvisToday } from "./useJarvisToday";

function JarvisThreadRedirect({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  return (
    <Navigate
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
      replace
    />
  );
}

function JarvisTodayEmpty({
  message,
  detail,
  loading,
  children,
}: {
  message: string;
  detail?: string | null;
  loading?: boolean;
  children?: ReactNode;
}) {
  return (
    <SidebarInset>
      <Empty size="compact">
        <EmptyHeader>
          {loading ? (
            <EmptyDescription role="status">{message}</EmptyDescription>
          ) : (
            <EmptyTitle>{message}</EmptyTitle>
          )}
          {detail && <EmptyDescription className="wrap-anywhere">{detail}</EmptyDescription>}
        </EmptyHeader>
        {children && <EmptyContent>{children}</EmptyContent>}
      </Empty>
    </SidebarInset>
  );
}

type StartState =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "started"; threadId: ThreadId }
  | { kind: "failed"; message: string };

function JarvisStartOffer({
  environmentId,
  detail,
}: {
  environmentId: EnvironmentId;
  detail: string | null;
}) {
  const gt = useGT();
  const canStart = useAtomValue(startJarvisToday.permissionAtom(environmentId));
  const start = useAtomCommand(startJarvisToday, { reportFailure: false });
  const permissionTooltipId = useId();
  const inFlight = useRef(false);
  const [state, setState] = useState<StartState>({ kind: "idle" });
  const label = gt("Open today's thread");

  async function openToday() {
    if (!canStart || inFlight.current) return;
    inFlight.current = true;
    setState({ kind: "pending" });
    const result = await start({ environmentId, input: {} });
    inFlight.current = false;
    if (result._tag === "Success") {
      setState({ kind: "started", threadId: result.value.threadId });
    } else if (isAtomCommandInterrupted(result)) {
      setState({ kind: "idle" });
    } else {
      setState({
        kind: "failed",
        message:
          errorDisplayMessage(squashAtomCommandFailure(result)) ??
          gt("Today's Jarvis thread couldn't be started."),
      });
    }
  }

  if (state.kind === "started") {
    return <JarvisThreadRedirect environmentId={environmentId} threadId={state.threadId} />;
  }

  return (
    <JarvisTodayEmpty message={gt("Today's thread isn't open yet.")} detail={detail}>
      {state.kind === "failed" && (
        <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
          {state.message}
        </p>
      )}
      {canStart ? (
        <Button size="sm-multiline" disabled={state.kind === "pending"} onClick={openToday}>
          {label}
        </Button>
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="sm-multiline"
                aria-disabled="true"
                aria-describedby={permissionTooltipId}
              />
            }
          >
            {label}
          </TooltipTrigger>
          <TooltipPopup id={permissionTooltipId} role="tooltip">
            {gt("You need permission to operate this environment.")}
          </TooltipPopup>
        </Tooltip>
      )}
    </JarvisTodayEmpty>
  );
}

export function JarvisTodayPage() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const { data, error, refresh } = useJarvisToday(environmentId);
  const view = jarvisTodayView({ environmentId, data, error });

  if (environmentId === null || view.kind === "no-environment") {
    return <JarvisTodayEmpty message={gt("Connect an environment to open Jarvis.")} />;
  }

  switch (view.kind) {
    case "open":
      return <JarvisThreadRedirect environmentId={environmentId} threadId={view.threadId} />;
    case "loading":
      return <JarvisTodayEmpty loading message={gt("Loading Jarvis…")} />;
    case "can-start":
      return (
        <JarvisStartOffer key={environmentId} environmentId={environmentId} detail={view.detail} />
      );
    case "unavailable": {
      const messages = {
        disabled: gt("Jarvis is off in this environment's settings."),
        "not-installed": gt("Jarvis isn't installed where this environment expects it."),
        "needs-update": gt("Jarvis needs updating before RuCode can use it."),
      };
      const message = messages[view.availability];
      return (
        <JarvisTodayEmpty message={message} detail={view.detail === message ? null : view.detail} />
      );
    }
    case "failed":
      return (
        <JarvisTodayEmpty message={gt("I can't reach this environment right now.")}>
          <Button size="sm-multiline" onClick={refresh}>
            {gt("Try again")}
          </Button>
        </JarvisTodayEmpty>
      );
  }
}
