import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadGroupCountLabel } from "@t3tools/client-runtime/user-message";
import type { ComposerContextId, ThreadContextRecord } from "@t3tools/contracts/composerContext";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { use } from "react";

import { useQuietThreadShellSelector } from "~/state/entities";
import { textDirection } from "~/textDirection";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { ComposerContextActionsContext } from "./composerContextActions";
import { ComposerContextRecordsContext } from "./composerContextPresentation";
import { ContextChip, ContextChipAction, ContextChipLabel } from "./ContextChip";
import { ThreadGroupIcon } from "./ProjectFavicon";
import { ThreadContextChip } from "./ThreadContextChip";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";

type GroupMember = Pick<ThreadContextRecord, "environmentId" | "threadId" | "title"> & {
  readonly unreadable?: boolean;
};

const selectGroupIcon = (shell: EnvironmentThreadShell | null) => shell?.group?.icon;

/** Thread references from one group, shown as one chip that lists them on hover. */
export function ThreadGroupContextChip(props: {
  name: string;
  members: ReadonlyArray<GroupMember>;
  copyMarkdown?: string;
  /** In the composer, takes one thread out of the group chip. */
  onRemoveMember?: (member: GroupMember) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const members = [
    ...new Map(
      props.members.map((member) => [`${member.environmentId}:${member.threadId}`, member]),
    ),
  ];
  const first = members[0]?.[1];
  const icon = useQuietThreadShellSelector(
    first ? { environmentId: first.environmentId, threadId: first.threadId } : null,
    selectGroupIcon,
  );
  const count = members.length;
  const unreadable = members.some(([, member]) => member.unreadable === true);
  const countLabel = threadGroupCountLabel(count, messages);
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
        <ThreadGroupIcon icon={icon} className="size-[1em] self-center" />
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
              <li key={key} className="flex min-w-0 items-center">
                <ThreadContextChip record={member} unreadable={member.unreadable === true} />
                {props.onRemoveMember ? (
                  <ContextChipAction
                    aria-label={gt`Remove ${{ name: member.title }}`}
                    onClick={() => props.onRemoveMember?.(member)}
                  >
                    <XIcon aria-hidden="true" />
                  </ContextChipAction>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** The composer's group chip names its members by the references its source keeps. */
export function ComposerThreadGroupChip(props: {
  name: string;
  source: string;
  onRemoveMember?: (threadId: ThreadContextRecord["threadId"]) => void;
}) {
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
  const { onRemoveMember } = props;
  return (
    <ThreadGroupContextChip
      name={props.name}
      members={members}
      {...(onRemoveMember ? { onRemoveMember: (member) => onRemoveMember(member.threadId) } : {})}
    />
  );
}
