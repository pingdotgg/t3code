import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { WorkbenchDocument } from "@t3tools/contracts/pipelineReadingPath";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { type MouseEvent as ReactMouseEvent, use, useRef } from "react";
import ChatMarkdown from "~/components/ChatMarkdown";
import { renderedMarkdownFragmentId } from "~/components/chat/markdownFragments";
import { FileLinkOpenerContext } from "~/components/files/fileLinkOpener";
import { fileMarkdownBaseDir } from "~/components/files/FileMarkdownPreview";
import { useCodeTheme } from "./codeThemes";
import type { WorkspaceProps } from "./common";

function decodeFragment(raw: string) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function resolveRepoRelativePath(
  files: ReadonlySet<string>,
  currentPath: string,
  targetPath: string,
): string | null {
  const cleaned = targetPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (files.has(cleaned)) return cleaned;
  const slash = currentPath.lastIndexOf("/");
  if (slash < 0) return null;
  const segments = [...currentPath.slice(0, slash).split("/"), ...cleaned.split("/")];
  const resolved: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(segment);
    }
  }
  const candidate = resolved.join("/");
  return files.has(candidate) ? candidate : null;
}

export function MarkdownPreview({
  path,
  doc,
  data,
  projectId,
  environmentId,
  threadRef,
  repoRoot,
  workspaceMutationId,
  onOpenWorkbenchFile,
}: WorkspaceProps & {
  readonly path: string;
  readonly doc: WorkbenchDocument;
  readonly threadRef: ScopedThreadRef | null;
  readonly repoRoot: string | undefined;
  readonly workspaceMutationId: string | null;
  readonly onOpenWorkbenchFile: (path: string, line?: number) => void;
}) {
  const { style, id } = useCodeTheme();
  const outerOpenFileLink = use(FileLinkOpenerContext);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const fileSet = new Set(data.files);
  const content = maskMarkdownFrontmatter(doc.head);
  const imageBaseDir = repoRoot ? fileMarkdownBaseDir(repoRoot, path) : undefined;

  function handleOpenFileLink(
    linkThreadRef: ScopedThreadRef,
    relativePath: string,
    line: number | undefined,
  ) {
    const inRepo = resolveRepoRelativePath(fileSet, path, relativePath);
    if (inRepo) {
      onOpenWorkbenchFile(inRepo, line);
      return;
    }
    outerOpenFileLink(linkThreadRef, relativePath, line);
  }

  function handleFragmentClickCapture(event: ReactMouseEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]');
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href || href.length <= 1) return;
    const normalizedId = renderedMarkdownFragmentId(decodeFragment(href.slice(1)));
    const container = scrollerRef.current;
    if (!container) return;
    for (const element of container.querySelectorAll<HTMLElement>("[id]")) {
      if (renderedMarkdownFragmentId(element.id) === normalizedId) {
        event.preventDefault();
        event.stopPropagation();
        element.scrollIntoView({ block: "start" });
        return;
      }
    }
  }

  return (
    <div
      data-code-theme={id}
      style={style}
      className="flex min-h-0 flex-1 flex-col bg-background text-foreground"
    >
      <div
        ref={scrollerRef}
        data-workbench-editor={path}
        data-workbench-markdown=""
        data-mode="preview"
        data-line="1"
        onClickCapture={handleFragmentClickCapture}
        className="min-h-0 flex-1 overflow-auto bg-background scrollbar-gutter-both select-text"
      >
        <FileLinkOpenerContext value={handleOpenFileLink}>
          <ChatMarkdown
            text={content}
            cwd={repoRoot}
            imageBaseDir={imageBaseDir}
            threadRef={threadRef ?? undefined}
            projectId={projectId}
            environmentId={environmentId}
            workspaceMutationId={workspaceMutationId}
            className="mx-auto max-w-4xl px-6 py-5"
          />
        </FileLinkOpenerContext>
      </div>
      <footer className="flex h-6 shrink-0 items-center gap-2 border-t border-border bg-(--code-gutter) px-2 text-2xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate text-left" dir="rtl">
          <bdi dir="ltr">{path.split("/").join("  ›  ")}</bdi>
        </span>
        <span className="shrink-0">Markdown</span>
      </footer>
    </div>
  );
}
