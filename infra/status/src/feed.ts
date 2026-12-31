import * as DateTime from "effect/DateTime";

import { html } from "./html.ts";
import type { PostedUpdate } from "./Incidents.ts";

const SITE = "https://status.t3.codes";

/** The escaping `html` tag under a name the formatter leaves alone. */
const xml = html;

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

/** Pasted terminal output can hold characters that XML forbids, and one would break every reader. */
const printable = (text: string) => text.replaceAll(/[^\P{Cc}\n\t]/gu, "");

/**
 * An Atom feed with one entry per message, because most readers only announce new entries. The ids
 * must never change: a reader takes an entry with a new id for news.
 */
export const renderFeed = (updates: ReadonlyArray<PostedUpdate>, now: number): string =>
  `<?xml version="1.0" encoding="utf-8"?>\n${
    xml`<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${SITE}/</id>
  <title>T3 Code Status</title>
  <updated>${iso(updates[0]?.at ?? now)}</updated>
  <author><name>T3 Code</name></author>
  <link rel="self" type="application/atom+xml" href="${SITE}/feed.xml"/>
  <link rel="alternate" type="text/html" href="${SITE}/"/>
${updates.map(
  ({ id, at, title, body }) => xml`  <entry>
    <id>${SITE}/#update-${id}</id>
    <title>${printable(title)}</title>
    <published>${iso(at)}</published>
    <updated>${iso(at)}</updated>
    <link rel="alternate" type="text/html" href="${SITE}/#update-${id}"/>
    <content type="text">${printable(body)}</content>
  </entry>
`,
)}</feed>
`.value
  }`;
