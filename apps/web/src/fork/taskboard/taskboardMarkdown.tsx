import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { joinPath } from "@t3tools/shared/fileLinks";
import {
  isMarkdownFileLinkLabel,
  isWindowsDrivePathHref,
  normalizeMarkdownLinkDestination,
} from "@t3tools/shared/markdownLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { Atom } from "effect/reactivity";
import { createContext, use } from "react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { nodeToPlainText } from "../../components/chat/MarkdownCodeBlock.logic";
import { createMarkdownRenderer } from "../../components/chat/markdownRenderer";
import type { WordsHastOptions } from "../../markdown/wordsHast";
import {
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
} from "../../markdown-links";
import { serverEnvironment } from "../../state/server";
import { hostFileAnchorHref, hostFileLinkLabel, useHostFileOrigins } from "../hostFileLinks";

const HIERARCHICAL_EXTERNAL_PROTOCOL = /^(?:https?|ircs?):\/\//i;
const OPAQUE_EXTERNAL_PROTOCOL = /^(?:mailto|xmpp):[^\s]+/i;
const WEB_IMAGE_PROTOCOL = /^https?:\/\//i;

const NO_HOME_ATOM = Atom.make<string | null>(null);

const hostHomeDirectoryAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.homeDirectory || null,
  ).pipe(Atom.withLabel(`taskboard-host-home-directory:${environmentId}`)),
);

function useHostHomeDirectory(environmentId: EnvironmentId | null): string | null {
  return useAtomValue(environmentId === null ? NO_HOME_ATOM : hostHomeDirectoryAtom(environmentId));
}

function isSafeExternalUrl(value: string): boolean {
  if (OPAQUE_EXTERNAL_PROTOCOL.test(value)) return true;
  if (!HIERARCHICAL_EXTERNAL_PROTOCOL.test(value)) return false;
  try {
    return new URL(value).hostname.length > 0;
  } catch {
    return false;
  }
}

function isHomeRelativePath(value: string): boolean {
  return value.startsWith("~/") || value.startsWith("~\\") || /^~%5c/i.test(value);
}

function encodeHomeDirectoryPrefix(homeDirectory: string): string {
  // Encode URL-significant characters so `#`, `?`, or `%` in a home path are not parsed as a fragment/query.
  return homeDirectory.replace(/[%#?]/g, (character) => encodeURIComponent(character));
}

function expandHomeRelativePath(value: string, homeDirectory: string | null): string {
  if (!homeDirectory) return value;
  const separator: "/" | "\\" = isWindowsAbsolutePath(homeDirectory) ? "\\" : "/";
  const safeHome = encodeHomeDirectoryPrefix(homeDirectory);
  if (value.startsWith("~/")) {
    return joinPath(safeHome, value.slice(2), separator);
  }
  if (separator === "\\") {
    if (value.startsWith("~\\")) {
      return joinPath(safeHome, value.slice(2), "\\");
    }
    if (/^~%5c/i.test(value)) {
      return joinPath(safeHome, value.slice(4).replace(/%5c/gi, "\\"), "\\");
    }
  }
  return value;
}

function hastHasImage(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const element = node as { tagName?: unknown; children?: unknown };
  if (element.tagName === "img") return true;
  return Array.isArray(element.children) && element.children.some(hastHasImage);
}

interface TaskboardMarkdownScope {
  readonly text: string;
  readonly threadRef: ScopedThreadRef;
  readonly hostFileOrigins: readonly string[];
  readonly homeDirectory: string | null;
}

const TaskboardMarkdownContext = createContext<TaskboardMarkdownScope | null>(null);

function ChatFileChip(props: { readonly markdown: string; readonly threadRef: ScopedThreadRef }) {
  return <ChatMarkdown inline text={props.markdown} cwd={undefined} threadRef={props.threadRef} />;
}

function codeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** Escapes a parsed destination so that the chip's own parse reads it back unchanged. */
function linkDestination(href: string): string {
  if (isWindowsDrivePathHref(href)) {
    // wordsHast enables windowsPaths, where backslashes are literal path separators rather than escapes.
    return href
      .replaceAll("\\", "/")
      .replace(/[<>&]/g, (character) => encodeURIComponent(character));
  }
  return href.replace(/[\\<>&]/g, "\\$&");
}

function normalizeHref(href: string): string {
  const destination = normalizeMarkdownLinkDestination(href);
  return rewriteMarkdownFileUriHref(destination) ?? destination;
}

function transformTaskboardUrl(url: string, key: string): string {
  const trimmed = url.trim();
  if (trimmed.length === 0) return "";
  if (key !== "href") {
    return WEB_IMAGE_PROTOCOL.test(trimmed) && isSafeExternalUrl(trimmed) ? trimmed : "";
  }
  if (/^file:\/\//i.test(trimmed)) {
    const rewritten = rewriteMarkdownFileUriHref(trimmed);
    if (rewritten !== null) return rewritten;
  }
  if (
    isWindowsDrivePathHref(trimmed) ||
    isHomeRelativePath(trimmed) ||
    (trimmed.startsWith("/") && !trimmed.startsWith("//")) ||
    isSafeExternalUrl(trimmed)
  ) {
    return trimmed;
  }
  return "";
}

const TASKBOARD_MARKDOWN: WordsHastOptions = {
  math: false,
  breaks: false,
  escapeHtml: false,
  insights: false,
  extensions: {},
  agentText: true,
};

const renderMarkdown = createMarkdownRenderer({
  markdown: TASKBOARD_MARKDOWN,
  components: {
    a: function TaskboardLink({ node, children, ...props }) {
      const scope = use(TaskboardMarkdownContext);
      const href = props.href ? normalizeHref(props.href) : "";
      if (href === "") {
        return <span>{children}</span>;
      }
      const hasImage = hastHasImage(node);
      if (scope !== null && !hasImage) {
        const hostPath = hostFileAnchorHref(href, node, scope.hostFileOrigins);
        const expandedPath = expandHomeRelativePath(hostPath, scope.homeDirectory);
        const fileLinkMeta = resolveMarkdownFileLinkMeta(expandedPath, undefined);
        if (fileLinkMeta !== null) {
          const label = nodeToPlainText(children);
          const start = node?.position?.start.offset;
          const end = node?.position?.end.offset;
          const source =
            start !== undefined && end !== undefined ? scope.text.slice(start, end) : "";
          const copyMarkdown =
            source.startsWith("[") && source.includes("](")
              ? source
              : `[${(label || fileLinkMeta.basename).replace(/[\\[\]]/g, "\\$&")}](${href})`;
          const chip = (
            <ChatFileChip
              markdown={`[](<${linkDestination(expandedPath)}>)`}
              threadRef={scope.threadRef}
            />
          );
          const normalizedLabel = expandHomeRelativePath(
            hostFileLinkLabel(label, scope.hostFileOrigins),
            scope.homeDirectory,
          );
          return isMarkdownFileLinkLabel(normalizedLabel, expandedPath) ? (
            <span data-markdown-copy={copyMarkdown}>{chip}</span>
          ) : (
            <span data-markdown-copy={copyMarkdown}>
              <span className="whitespace-normal">{children} </span>
              {chip}
            </span>
          );
        }
      }
      if (isSafeExternalUrl(href)) {
        return (
          <a {...props} href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      }
      return <span>{children}</span>;
    },
    code: function TaskboardCode({ node, children, ...props }) {
      const scope = use(TaskboardMarkdownContext);
      if (scope !== null && node?.properties?.dataInlineCode != null) {
        const codeText = nodeToPlainText(children);
        const expanded = expandHomeRelativePath(codeText, scope.homeDirectory);
        if (resolveInlineCodeFileLinkMeta(expanded, undefined) !== null) {
          return <ChatFileChip markdown={codeSpan(expanded)} threadRef={scope.threadRef} />;
        }
      }
      return <code {...props}>{children}</code>;
    },
    img: function TaskboardImage({ node: _node, ...props }) {
      if (!props.src) return props.alt ? <span>{props.alt}</span> : null;
      return <img {...props} />;
    },
  },
  urlTransform: (url, key) => transformTaskboardUrl(url, key),
});

/**
 * Renders read-only task Markdown without a working directory: host absolute and `~/...` paths
 * open as Chat file chips, explicit web links open externally, and plain relative links stay inert.
 */
export function TaskboardMarkdown(props: {
  readonly text: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const hostFileOrigins = useHostFileOrigins(props.threadRef.environmentId);
  const homeDirectory = useHostHomeDirectory(props.threadRef.environmentId);
  const entry = renderMarkdown.parse(props.text);
  renderMarkdown.remember(props.text, entry);
  return (
    <div className="chat-markdown min-w-0 text-foreground text-xs leading-relaxed [overflow-wrap:anywhere]">
      <TaskboardMarkdownContext
        value={{
          text: props.text,
          threadRef: props.threadRef,
          hostFileOrigins,
          homeDirectory,
        }}
      >
        {renderMarkdown.element(entry)}
      </TaskboardMarkdownContext>
    </div>
  );
}
