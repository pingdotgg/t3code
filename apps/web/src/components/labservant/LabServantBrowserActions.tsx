import {
  LABSERVANT_SOURCE_TARGET,
  type LabServantAction,
  type LabServantBrowser,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, LogInIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  LABSERVANT_DISABLED_REASONS,
  type ItemState,
} from "./environment/labservantEnvironment.logic";
import { LABSERVANT_BROWSER_NAMES } from "./labservantBrowser";

export function LabServantBrowserActions({
  target,
  name,
  siteUrl,
  ready,
  browser,
  canAct,
  finderAvailable,
  act,
  compact = false,
}: {
  readonly target: string;
  readonly name: string;
  readonly siteUrl: string | null;
  readonly ready: boolean;
  readonly browser: LabServantBrowser;
  readonly canAct: boolean;
  readonly finderAvailable: boolean;
  readonly act: (action: LabServantAction) => void;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const baseState: ItemState = !canAct ? "permission" : finderAvailable ? null : "unavailable";
  const loginState: ItemState =
    baseState ??
    (ready ? null : target === LABSERVANT_SOURCE_TARGET ? "sourceNotReady" : "notReady");
  const browserName = browser === "default" ? null : LABSERVANT_BROWSER_NAMES[browser];
  const openSite =
    browserName === null ? gt("Open site") : gt("Open in {browser}", { browser: browserName });
  const logIn = gt("Log in");
  const launch = (login: boolean) => act({ _tag: "openInBrowser", target, login });

  return (
    <>
      {siteUrl !== null ? (
        <LaunchButton
          size={compact ? "icon-xs" : "xs"}
          variant={compact ? "ghost-muted" : "default"}
          state={baseState}
          {...(compact
            ? {
                label:
                  browserName === null
                    ? gt("Open {name} site", { name })
                    : gt("Open {name} in {browser}", { name, browser: browserName }),
                tooltip: openSite,
              }
            : {})}
          onClick={() => launch(false)}
        >
          <ExternalLinkIcon />
          {compact ? null : openSite}
        </LaunchButton>
      ) : null}
      {!compact || ready ? (
        <LaunchButton
          size={compact ? "icon-xs" : "xs"}
          variant={compact ? "ghost-muted" : "outline"}
          state={loginState}
          {...(compact ? { label: gt("Log in to {name}", { name }), tooltip: logIn } : {})}
          onClick={() => launch(true)}
        >
          <LogInIcon />
          {compact ? null : logIn}
        </LaunchButton>
      ) : null}
    </>
  );
}

export function LaunchButton(props: {
  readonly size: ButtonSize;
  readonly variant?: ButtonVariant;
  readonly state: ItemState;
  readonly label?: string;
  readonly tooltip?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const resolve = useMessages();
  const button = (
    <Button
      size={props.size}
      variant={props.variant ?? "default"}
      aria-label={props.label}
      aria-disabled={props.state === null ? undefined : true}
      onClick={props.state === null ? props.onClick : undefined}
    >
      {props.children}
    </Button>
  );
  const tooltip =
    props.state === null
      ? (props.tooltip ?? props.label)
      : resolve(LABSERVANT_DISABLED_REASONS[props.state]);
  return tooltip === undefined ? button : <SharedTooltipTrigger render={button} label={tooltip} />;
}
