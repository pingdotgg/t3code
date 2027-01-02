import {
  splitMarkdownDetails as splitDetails,
  type MarkdownDetailsSegment,
} from "@t3tools/shared/markdownDetails";
import { mSource, msg } from "gt-react-native";
import type { MessageResolver } from "../i18n/messages";

import { markdownHtmlContent } from "./markdownDocument";

const scriptNumbers = (html: string) => markdownHtmlContent(html, { scriptsOnly: true });

/** The shared split, with a name for a fold that has no summary. */
export function splitMarkdownDetails(
  markdown: string,
  resolve: MessageResolver = mSource,
): ReadonlyArray<MarkdownDetailsSegment> {
  return splitDetails(markdown, scriptNumbers).map((segment) =>
    segment.kind === "details" && !segment.summary
      ? {
          ...segment,
          summary: resolve(msg({ context: "fallback summary of a collapsed section" })`Details`),
        }
      : segment,
  );
}
