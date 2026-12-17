/** Writes a `CommentSpec` for a site: Atlassian Document Format on Cloud, wiki markup on Data Center. */
import { markdownToAdf, type AdfNode } from "@t3tools/issue-tracker-jira/server/adf";
import { markdownToWiki } from "@t3tools/issue-tracker-jira/server/wiki";

import type { CommentSpec } from "./mirrorPlan.ts";

/** The comment property that tags a Cloud comment with the outbox row that posted it. */
export const OUTBOX_PROPERTY = "j4.outboxId";

export interface Mention {
  /** Account id on Cloud, username on Data Center. */
  readonly id: string;
  readonly name: string | null;
}

/** What follows the text on Data Center, where comments carry no properties. */
export const textMarker = (markerId: string) => `{color:#97a0af}ref j4-${markerId}{color}`;

export function renderComment(
  spec: CommentSpec,
  site: {
    readonly dataCenter: boolean;
    readonly mention: Mention | null;
    /** The outbox marker to write into the text (Data Center only). */
    readonly markerId?: string | undefined;
  },
): AdfNode | string {
  const mention = spec.mention ? site.mention : null;
  if (site.dataCenter) {
    const blocks = markdownToWiki(spec.markdown).split("\n\n");
    const [header = "", ...rest] = blocks;
    const parts = [header, ...(mention === null ? [] : [`[~${mention.id}]`]), ...rest];
    if (site.markerId !== undefined) parts.push(textMarker(site.markerId));
    return parts.join("\n\n");
  }
  const doc = markdownToAdf(spec.markdown);
  if (mention === null) return doc;
  const [header, ...rest] = doc.content ?? [];
  const paragraph: AdfNode = {
    type: "paragraph",
    content: [
      { type: "mention", attrs: { id: mention.id, text: `@${mention.name ?? "user"}` } },
      { type: "text", text: " " },
    ],
  };
  return { ...doc, content: [...(header === undefined ? [] : [header]), paragraph, ...rest] };
}
