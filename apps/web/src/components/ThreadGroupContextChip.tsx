import type { ComposerContextId, ThreadContextRecord } from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { part, plural, useGT } from "gt-react";
import { use } from "react";

import { useQuietThreadShell } from "~/state/entities";
import { textDirection } from "~/textDirection";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { ComposerContextActionsContext } from "./composerContextActions";
import { ComposerContextRecordsContext } from "./composerContextPresentation";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ThreadGroupIcon } from "./ProjectFavicon";
import { ThreadContextChip } from "./ThreadContextChip";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";

type GroupMember = Pick<ThreadContextRecord, "environmentId" | "threadId" | "title"> & {
  readonly unreadable?: boolean;
};

/** Thread references from one group, shown as one chip that lists them on hover. */
export function ThreadGroupContextChip(props: {
  name: string;
  members: ReadonlyArray<GroupMember>;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const members = [
    ...new Map(
      props.members.map((member) => [`${member.environmentId}:${member.threadId}`, member]),
    ),
  ];
  const first = members[0]?.[1];
  const shell = useQuietThreadShell(
    first ? { environmentId: first.environmentId, threadId: first.threadId } : null,
  );
  const count = members.length;
  const unreadable = members.some(([, member]) => member.unreadable === true);
  const countLabel = gt`${plural(
    { count },
    { one: part`${{ count }} thread`, other: part`${{ count }} threads` },
  )}`;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={
          <ContextChip
            kind="thread"
            {...(unreadable ? { state: "invalid" as const } : {})}
            render={<button type="button" />}
            className="no-underline"
          />
        }
        aria-label={gt`Thread group, ${{ name: props.name }}, ${{ countLabel }}`}
        data-markdown-copy={props.copyMarkdown}
      >
        <ThreadGroupIcon icon={shell?.group?.icon} className="size-[1em] self-center" />
        <ContextChipLabel dir={textDirection(props.name)}>{props.name}</ContextChipLabel>
        <span className="shrink-0 rounded-full bg-(--context-chip-accent)/15 px-1.5 text-xs tabular-nums">
          {count}
        </span>
      </PopoverTrigger>
      <PopoverPopup side="top" align="start" padding="compact">
        <div className="max-w-80">
          <div className="flex min-w-0 items-baseline gap-3 pb-1.5">
            <div className="min-w-0 flex-1">
              <PopoverTitle dir={textDirection(props.name)}>
                <span className="block truncate">{props.name}</span>
              </PopoverTitle>
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">{countLabel}</span>
          </div>
          <ul className="grid gap-1 text-sm">
            {members.map(([key, member]) => (
              <li key={key} className="flex min-w-0">
                <ThreadContextChip record={member} unreadable={member.unreadable === true} />
              </li>
            ))}
          </ul>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** The composer's group chip names its members by the references its source keeps. */
export function ComposerThreadGroupChip(props: { name: string; source: string }) {
  const records = use(ComposerContextRecordsContext);
  const { environmentId } = use(ComposerContextActionsContext);
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const members = collectComposerContextReferences(props.source).flatMap((reference) => {
    const entry = records.get(reference.contextId as ComposerContextId);
    if (entry?.kind !== "thread") return [];
    const record = entry.record;
    // Same check as a lone thread chip: another machine's thread is readable only when linked.
    const unreadable =
      environmentId !== null &&
      record.environmentId !== environmentId &&
      !linkedEnvironments.has(record.environmentId);
    return [{ ...record, unreadable }];
  });
  return <ThreadGroupContextChip name={props.name} members={members} />;
}
