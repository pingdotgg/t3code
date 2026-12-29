import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { threadLinkMatcher } from "@t3tools/client-runtime/thread-link-picker";
import { splitCandidates, splitLayout } from "@t3tools/client-runtime/state/thread-split";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { Columns2Icon, MessageSquareIcon, Rows2Icon } from "lucide-react";
import { useState } from "react";

import { usePaletteThreadShells, useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { useThreadSearch } from "../../state/queries";
import { textDirection } from "../../textDirection";
import { useThreadPopoutStore } from "../../threadPopoutStore";
import { exitSplit, setStacked, splitWith, useThreadSplit } from "../../threadSplitStore";
import { Button } from "../ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "../ui/command";
import { PickerRowContent } from "../ui/picker-row-content";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SplitThread } from "./SplitThreadPanes";

export function SplitThreadButton({ main }: { main: ScopedThreadRef }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const split = useThreadSplit();
  const { peers, canAdd, canSwitch, stacked } = splitLayout(split, main);
  if (!canAdd && peers.length === 0) return null;
  const label = gt`Split view`;
  const close = () => setOpen(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        label={label}
        side="bottom"
        render={
          <PopoverTrigger
            render={<Button size={peers.length ? "xs" : "icon-sm"} variant="ghost-muted" />}
            aria-label={label}
          >
            {stacked ? <Rows2Icon /> : <Columns2Icon />}
            {peers.length ? peers.length + 1 : null}
          </PopoverTrigger>
        }
      />
      <PopoverPopup align="end" width="md" padding="none" aria-label={label}>
        {canSwitch ? (
          <div className="flex justify-center border-b border-border p-2">
            <ToggleGroup
              aria-label={label}
              value={[stacked ? "stacked" : "columns"]}
              onValueChange={([next]) => {
                if (next) setStacked(next === "stacked");
              }}
            >
              <Toggle value="columns">
                <Columns2Icon />
                {gt`Side by side`}
              </Toggle>
              <Toggle value="stacked">
                <Rows2Icon />
                {gt`Stack vertically`}
              </Toggle>
            </ToggleGroup>
          </div>
        ) : null}
        {peers.map((ref) => (
          <SplitThread key={scopedThreadKey(ref)} threadRef={ref} onSelect={close} />
        ))}
        {canAdd ? (
          <SplitThreadPicker
            excluded={[main, ...peers]}
            onSelect={(ref) => {
              splitWith(main, ref);
              close();
            }}
          />
        ) : null}
        {peers.length > 0 ? (
          <div className="flex justify-end p-1">
            <Button
              variant="ghost-muted"
              size="xs"
              onClick={() => {
                exitSplit();
                close();
              }}
            >
              <T>Exit split view</T>
            </Button>
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

function SplitThreadPicker({
  excluded,
  onSelect,
}: {
  excluded: readonly ScopedThreadRef[];
  onSelect: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const environments = useConnectedEnvironmentIds();
  const labels = new Map(useEnvironmentIdentities().map((env) => [env.environmentId, env.label]));
  const search = useThreadSearch(environments, query, { titlesOnly: true });
  const threads = usePaletteThreadShells();
  const projects = useProjects();
  const popouts = useThreadPopoutStore((state) => state.popouts);
  const names = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    ]),
  );
  const matches = threadLinkMatcher(query);
  const sorted = splitCandidates(threads, environments, [
    ...excluded,
    ...popouts.map((item) => item.threadRef),
  ]).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const candidates = sorted
    .flatMap((thread) => {
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const key = scopedThreadKey(ref);
      const project = names.get(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      );
      const machine = environments.length > 1 ? labels.get(thread.environmentId) : undefined;
      if (!matches(`${thread.title} ${project ?? ""} ${machine ?? ""}`)) return [];
      return [{ key, ref, title: thread.title || gt`Untitled thread`, project, machine }];
    })
    .slice(0, 50);
  return (
    <Command mode="none" value={query} onValueChange={setQuery} aria-label={gt`Choose a thread`}>
      <CommandInput placeholder={gt`Search threads or projects...`} />
      <CommandList className="max-h-80 overflow-y-auto">
        {candidates.length === 0 ? (
          <div role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">
            {search.isPending ? (
              gt`Searching…`
            ) : search.failed ? (
              gt`Search failed`
            ) : (
              <T>No active threads found.</T>
            )}
          </div>
        ) : (
          candidates.map(({ key, ref, title, project, machine }) => (
            <CommandItem key={key} value={key} onClick={() => onSelect(ref)}>
              <PickerRowContent
                icon={<MessageSquareIcon aria-hidden className="size-4 shrink-0" />}
                title={
                  <span className="truncate" dir={textDirection(title)}>
                    {title}
                  </span>
                }
                description={
                  project || machine ? (
                    <span className="truncate text-xs text-muted-foreground">
                      {project ? <bdi dir={textDirection(project)}>{project}</bdi> : null}
                      {project && machine ? " · " : null}
                      {machine ? <bdi dir={textDirection(machine)}>{machine}</bdi> : null}
                    </span>
                  ) : null
                }
              />
            </CommandItem>
          ))
        )}
      </CommandList>
    </Command>
  );
}
