import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import { threadLinkMatcher } from "@t3tools/client-runtime/thread-link-picker";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { Columns2Icon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { usePaletteThreadShells, useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../../state/environments";
import { useThreadSearch } from "../../state/queries";
import { textDirection } from "../../textDirection";
import { useThreadPopoutStore } from "../../threadPopoutStore";
import { splitLayout, splitWith, useThreadSplit } from "../../threadSplitStore";
import { Button } from "../ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "../ui/command";
import { PickerRowContent } from "../ui/picker-row-content";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SplitThread } from "./SplitThreadPanes";

export function SplitThreadButton({ main }: { main: ScopedThreadRef }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const split = useThreadSplit();
  const { peers, canAdd } = splitLayout(split, main);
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
            <Columns2Icon />
            {peers.length ? peers.length + 1 : null}
          </PopoverTrigger>
        }
      />
      <PopoverPopup align="end" width="md" padding="none" aria-label={label}>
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
                useThreadSplit.setState({ threads: [] });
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
  const omit = new Set([...excluded.map(scopedThreadKey), ...popouts.map((item) => item.key)]);
  const names = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    ]),
  );
  const matches = threadLinkMatcher(query);
  const sorted = filterSearchableThreads(threads).toSorted((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  const candidates = sorted
    .flatMap((thread) => {
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      const key = scopedThreadKey(ref);
      const project = names.get(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      );
      const description =
        environments.length > 1
          ? [project, labels.get(thread.environmentId)].filter(Boolean).join(" · ")
          : project;
      if (
        omit.has(key) ||
        !environments.includes(thread.environmentId) ||
        !matches(`${thread.title} ${description ?? ""}`)
      )
        return [];
      return [{ key, ref, title: thread.title || gt`Untitled thread`, description }];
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
          candidates.map(({ key, ref, title, description }) => (
            <CommandItem key={key} value={key} onClick={() => onSelect(ref)}>
              <PickerRowContent
                icon={<MessageSquareIcon aria-hidden className="size-4 shrink-0" />}
                title={
                  <span className="truncate" dir={textDirection(title)}>
                    {title}
                  </span>
                }
                description={
                  description ? (
                    <span
                      className="truncate text-xs text-muted-foreground"
                      dir={textDirection(description)}
                    >
                      {description}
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
