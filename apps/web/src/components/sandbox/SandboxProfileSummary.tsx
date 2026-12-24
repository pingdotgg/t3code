import {
  partitionVisibleSandboxPlugins,
  sandboxProfileSummary,
} from "@t3tools/client-runtime/state/sandbox-marks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SandboxProfileInfo } from "@t3tools/contracts/sandbox";
import { T, useGT } from "gt-react";
import { useState } from "react";
import {
  ArrowUpRightIcon,
  CpuIcon,
  GitForkIcon,
  MemoryStickIcon,
  SlidersHorizontalIcon,
} from "lucide-react";

import { githubSlug } from "../BranchToolbarSandboxSelector.logic";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxEnvironment } from "../../state/sandbox";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { composerFloatingLayerProps } from "../chat/composerEventScope";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SandboxMark, useSandboxMarks } from "./SandboxMark";
import { Skeleton } from "../ui/skeleton";

function Repository({ repo }: { readonly repo: string }) {
  const marks = useSandboxMarks();
  const [source, branch] = repo.split("#");
  const slug = githubSlug(source ?? "");
  if (!slug) {
    return (
      <span className="flex min-w-0 items-center gap-2">
        <GitForkIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{repo}</span>
      </span>
    );
  }
  return (
    <a
      href={`https://github.com/${slug}`}
      target="_blank"
      rel="noreferrer"
      className="inline-flex max-w-full items-center gap-1.5 self-start rounded-sm font-medium hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <SandboxMark mark={marks.get("github")} />
      <span className="truncate">{slug}</span>
      {branch ? (
        <span className="truncate font-mono text-2xs text-muted-foreground">{branch}</span>
      ) : null}
      <ArrowUpRightIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
    </a>
  );
}

export function SandboxProfileSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: SandboxProfileInfo;
  readonly projectRepo: string | undefined;
  readonly hasControlPlane: boolean;
  readonly launchBusy: boolean;
  readonly waitSetup: boolean;
  readonly skipStart: boolean;
  readonly onLaunchOptionsChange: (options: { waitSetup?: boolean; skipStart?: boolean }) => void;
}) {
  const { profile, waitSetup, skipStart, onLaunchOptionsChange } = props;
  const gt = useGT();
  const narrow = useMediaQuery("max-sm");
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const details = useEnvironmentQuery(
    props.hasControlPlane
      ? sandboxEnvironment.profileSettings({
          environmentId: props.environmentId,
          input: { profile: profile.name },
        })
      : null,
  );
  const settings = details.data?.settings;
  const marks = useSandboxMarks();
  const { repos, cpu, memory, idleLabel, agents, tools } = sandboxProfileSummary(
    profile,
    props.projectRepo,
    settings,
    marks,
  );
  const pluginIcon = ({ id, mark, name, fields }: (typeof agents)[number], stacked: boolean) => {
    const tooltip = (
      <span className="flex flex-col gap-0.5">
        <strong className="font-medium">{name}</strong>
        {fields.length
          ? fields.map(({ key, value }) => (
              <span key={key} className="font-mono text-2xs [overflow-wrap:anywhere]">
                {key} = {value}
              </span>
            ))
          : gt`Enabled`}
      </span>
    );
    return (
      <SharedTooltipTrigger
        key={id}
        disabled={stacked && pluginsOpen}
        label={tooltip}
        render={<span aria-label={name} className="relative inline-flex shrink-0 hover:z-10" />}
      >
        <SandboxMark mark={mark} className={stacked ? "size-4" : "size-3.5"} />
      </SharedTooltipTrigger>
    );
  };
  const { visibleAgents, visibleTools, overflow } = partitionVisibleSandboxPlugins(
    agents,
    tools,
    narrow ? 4 : 5,
  );
  const simpleTools = tools.filter(({ detail }) => !detail);
  const overrides = Number(waitSetup) + Number(skipStart);
  if (!repos.size && !profile.plugins.length && !cpu && !memory && !details.isPending) return null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5 text-xs">
      {repos.size > 0 ? (
        <div className="flex max-h-20 flex-col gap-1 overflow-y-auto">
          {[...repos].map((name) => (
            <Repository key={name} repo={name} />
          ))}
        </div>
      ) : null}
      {!settings && details.isPending ? (
        <Skeleton className="h-4 w-40" />
      ) : typeof cpu === "number" || typeof memory === "number" || idleLabel ? (
        <div className="flex items-center gap-4 text-muted-foreground tabular-nums">
          {typeof cpu === "number" && cpu > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <CpuIcon className="size-3.5" aria-hidden />
              {cpu} vCPU
            </span>
          ) : null}
          {typeof memory === "number" && memory > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <MemoryStickIcon className="size-3.5" aria-hidden />
              {memory / 1024} GiB
            </span>
          ) : null}
          {idleLabel ? (
            <span className="inline-flex items-center gap-1.5">
              <SandboxMark mark={marks.get("sleep")} className="opacity-70" />
              {idleLabel}
            </span>
          ) : null}
        </div>
      ) : null}
      {profile.plugins.length ? (
        <Popover onOpenChange={setPluginsOpen}>
          <PopoverTrigger
            aria-label={gt`Plugins`}
            render={<Button size="xs" variant="ghost" className="-mx-2 -my-1" />}
          >
            <span className="flex w-full min-w-0 items-center gap-2 text-2xs font-normal">
              {visibleAgents.length ? (
                <span className="flex shrink-0 items-center gap-1.5">
                  {visibleAgents.map((plugin) => pluginIcon(plugin, true))}
                </span>
              ) : null}
              {visibleAgents.length && visibleTools.length ? (
                <span className="h-3.5 w-px shrink-0 bg-border" />
              ) : null}
              {visibleTools.length ? (
                <span className="flex shrink-0 items-center gap-1.5">
                  {visibleTools.map((plugin) => pluginIcon(plugin, true))}
                </span>
              ) : null}
              {overflow.length ? (
                <SharedTooltipTrigger
                  disabled={pluginsOpen}
                  label={overflow.map(({ name }) => name).join(" · ")}
                  render={<Badge size="sm" variant="secondary" />}
                >
                  +{overflow.length}
                </SharedTooltipTrigger>
              ) : null}
              <span
                className={
                  overrides
                    ? "ml-auto inline-flex items-center gap-1 font-medium text-primary"
                    : "ml-auto text-muted-foreground"
                }
              >
                <SlidersHorizontalIcon className="size-3.5" aria-hidden />
                {overrides || null}
              </span>
            </span>
          </PopoverTrigger>
          <PopoverPopup
            {...composerFloatingLayerProps}
            side={narrow ? "bottom" : "right"}
            sideOffset={narrow ? 6 : 30}
            align="start"
            width="md"
            padding="compact"
          >
            <div className="flex flex-col gap-2 py-1 text-xs">
              <PopoverTitle>
                <T>This launch only</T>
              </PopoverTitle>
              <label className="flex min-h-6 cursor-pointer items-center justify-between gap-3">
                <SharedTooltipTrigger
                  render={<span />}
                  label={
                    <span className="flex flex-col gap-0.5">
                      <code>--wait-setup</code>
                      {gt`Wait for setup to finish before connecting.`}
                    </span>
                  }
                >
                  <T>Wait for setup scripts</T>
                </SharedTooltipTrigger>
                <Switch
                  size="sm"
                  checked={waitSetup}
                  disabled={props.launchBusy}
                  onCheckedChange={(checked) => onLaunchOptionsChange({ waitSetup: checked })}
                />
              </label>
              {profile.plugins.includes("start") ? (
                <label className="flex min-h-6 cursor-pointer items-center justify-between gap-3">
                  <SharedTooltipTrigger
                    render={<span />}
                    label={
                      <span className="flex flex-col gap-0.5">
                        <code>--no-start</code>
                        {gt`Skip the profile’s start command for this launch.`}
                      </span>
                    }
                  >
                    <T>Skip start command</T>
                  </SharedTooltipTrigger>
                  <Switch
                    size="sm"
                    checked={skipStart}
                    disabled={props.launchBusy}
                    onCheckedChange={(checked) => onLaunchOptionsChange({ skipStart: checked })}
                  />
                </label>
              ) : null}
              <div className="flex items-center justify-between border-t border-border/60 pt-2.5 text-muted-foreground">
                <span className="font-medium">
                  <T>Plugins</T>
                </span>
                <span className="truncate pl-2 text-2xs">{profile.name}</span>
              </div>
              {[...agents, ...tools.filter(({ detail }) => detail)].map((plugin) => (
                <div key={plugin.id} className="flex min-w-0 items-center gap-1.5">
                  {pluginIcon(plugin, false)}
                  <span className="shrink-0">{plugin.name}</span>
                  {plugin.detail ? (
                    <span className="ml-auto min-w-0 text-right text-2xs text-muted-foreground [overflow-wrap:anywhere]">
                      {plugin.detail}
                    </span>
                  ) : null}
                </div>
              ))}
              {simpleTools.length ? (
                <div className="grid grid-cols-3 gap-x-2 gap-y-2 border-t border-border/60 pt-2.5">
                  {simpleTools.map((plugin) => (
                    <span key={plugin.id} className="flex min-w-0 items-center gap-1.5 text-2xs">
                      {pluginIcon(plugin, false)}
                      <span className="truncate">{plugin.name}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}
