import { parseObsidianNavigationHref } from "@t3tools/shared/markdownLinks";
import * as Schema from "effect/Schema";
import { Linking } from "react-native";

const ExternalUrlTarget = Schema.Literals([
  "file-preview",
  "markdown-link",
  "pull-request",
  "provider-auth",
  "mcp-app",
  "secret-request",
  "external-link",
]);

export type ExternalUrlTarget = typeof ExternalUrlTarget.Type;

export class ExternalUrlOpenError extends Schema.TaggedError<ExternalUrlOpenError>()(
  "ExternalUrlOpenError",
  {
    target: ExternalUrlTarget,
    scheme: Schema.String,
    host: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to open ${this.target} URL with the ${this.scheme} scheme.`;
  }
}

function externalUrlMetadata(url: string): { readonly scheme: string; readonly host?: string } {
  try {
    const parsed = new URL(url);
    return {
      scheme: parsed.protocol.replace(/:$/, "") || "unknown",
      host: parsed.hostname || undefined,
    };
  } catch {
    return {
      scheme: /^([a-z][a-z\d+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? "unknown",
    };
  }
}

export async function tryOpenExternalUrl(
  url: string,
  target: ExternalUrlTarget = "external-link",
): Promise<boolean> {
  try {
    await Linking.openURL(url);
    return true;
  } catch (cause) {
    const error = new ExternalUrlOpenError({ target, ...externalUrlMetadata(url), cause });
    console.error(error.message, {
      _tag: error._tag,
      target: error.target,
      scheme: error.scheme,
      host: error.host,
      stack: error.stack,
    });
    return false;
  }
}

/**
 * For a link in rendered text, such as a pull request body: opens web, mail and phone links
 * only.
 */
export async function tryOpenWebLink(
  url: string,
  target: ExternalUrlTarget = "external-link",
): Promise<boolean> {
  return /^(?:https?|mailto|tel):/i.test(url) && (await tryOpenExternalUrl(url, target));
}

export function handleObsidianMarkdownLink(url: string): boolean {
  if (!/^obsidian:/i.test(url)) return false;
  const href = parseObsidianNavigationHref(url);
  if (href !== null) void tryOpenExternalUrl(href, "markdown-link");
  return true;
}
