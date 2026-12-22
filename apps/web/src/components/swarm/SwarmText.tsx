import { swarmMember, swarmMentions } from "@t3tools/client-runtime/swarm";
import type { ScopedThreadRef, SwarmDetails, SwarmPeer } from "@t3tools/contracts";
import {
  formatComposerContextHref,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import type { ReactNode } from "react";

import type { MarkdownExtensions } from "~/markdown/wordsHast";
import ChatMarkdown from "../ChatMarkdown";
import { SwarmAgentTrigger } from "./SwarmAgentTrigger";

interface SwarmScope {
  details: SwarmDetails;
  threadRef: ScopedThreadRef;
}

/** A member's name, or an `@mention` of it, as the link to its chat. Other names stay text. */
export function SwarmMemberLink({
  name,
  details,
  threadRef,
  className,
  children = name,
}: SwarmScope & { name: string; className?: string; children?: ReactNode }) {
  const member = swarmMember(details, threadRef.environmentId, name);
  return member === null ? (
    <span className={className}>{children}</span>
  ) : (
    <SwarmAgentTrigger panelRef={threadRef} peer={member} className={className} inline>
      {children}
    </SwarmAgentTrigger>
  );
}

function Mention({ text, ...scope }: SwarmScope & { text: string }) {
  const name = text.slice(1).toLowerCase();
  return swarmMember(scope.details, scope.threadRef.environmentId, name) === null ? (
    text
  ) : (
    <SwarmMemberLink {...scope} name={name} className="text-info-foreground">
      {text}
    </SwarmMemberLink>
  );
}

/** Plain text with its mentions linked. */
export function SwarmPlainText({ text, ...scope }: SwarmScope & { text: string }) {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const mention of swarmMentions(text)) {
    parts.push(text.slice(end, mention.index));
    parts.push(<Mention key={mention.index} {...scope} text={mention.text} />);
    end = mention.index + mention.text.length;
  }
  parts.push(text.slice(end));
  return parts;
}

const MENTIONS: MarkdownExtensions = {
  autolinks: (text) =>
    swarmMentions(text).map((mention) => ({
      ...mention,
      label: mention.text,
      url: formatComposerContextHref("swarm-agent", toComposerContextId(mention.name)),
      kind: "mention",
    })),
};

/** Markdown an agent wrote, with its mentions linked. */
export function SwarmMarkdown({
  text,
  author,
  ...scope
}: SwarmScope & { text: string; author: SwarmPeer | undefined }) {
  return (
    <ChatMarkdown
      text={text}
      cwd={author?.worktreePath ?? undefined}
      environmentId={author?.environmentId ?? scope.threadRef.environmentId}
      threadRef={scope.threadRef}
      headingLevelOffset={3}
      lineBreaks
      extensions={MENTIONS}
      renderContextReference={({ kind, label }) =>
        kind === "swarm-agent" ? <Mention {...scope} text={label} /> : label
      }
    />
  );
}
