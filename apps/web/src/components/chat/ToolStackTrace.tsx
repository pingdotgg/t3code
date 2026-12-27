import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { useGT, plural, part } from "gt-react";
import { FileCodeIcon, LayersIcon, FileTextIcon } from "lucide-react";
import { use, type ReactNode } from "react";
import { resolveWorkspaceFilePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { InlineButton } from "../ui/button";
import {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceSection,
} from "../ui/trace";
import { CodeBlockCopyButton } from "../ui/code-block";
import { TimelineRowCtx } from "./timelineRowContext";
import { resolvePanelFilePath } from "./ChatMarkdownMedia";

function stackFrames(output: string) {
  const lines = output.slice(-32_768).split(/\r?\n/);
  const frames = [];
  let message = "";
  for (const [index, line] of lines.entries()) {
    const text = line.trim();
    if (text.length > 1024 || !text.startsWith("at ")) continue;
    const location = text.slice(3);
    const paren = location.lastIndexOf(" (");
    const target = paren < 0 ? location : location.slice(paren + 2, -1);
    const match = /^(.+?):(\d+)(?::\d+)?$/.exec(target);
    if (!match) continue;
    if (frames.length === 0) message = lines[index - 1]?.trim() ?? "";
    const path = match[1]!.replace(/^file:\/\//, "");
    frames.push({
      index,
      text,
      path,
      line: Number(match[2]),
      name: paren < 0 ? "" : location.slice(0, paren),
      framework: path.startsWith("node:") || /(?:^|[/\\])node_modules[/\\]/.test(path),
    });
  }
  const extraOutput =
    output.length > 32_768 ||
    lines.filter((line) => line.trim()).length > frames.length + (message ? 1 : 0);
  return { message, frames, extraOutput };
}

export function ToolStackTrace({
  text,
  children,
  fallback = children,
}: {
  text: string;
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const open = use(FileLinkOpenerContext);
  const { message, frames, extraOutput } = stackFrames(text);
  if (!frames.length) return fallback;
  const framework = frames.filter((frame) => frame.framework);
  const count = framework.length;
  const thread = ctx?.threadRef;
  const root = ctx?.workspaceRoot;
  return (
    <div className="min-w-0 font-sans whitespace-normal">
      <Trace>
        <TraceCollapsible defaultOpen>
          <div className="flex min-w-0 items-center justify-between gap-2">
            <TraceCollapsibleTrigger>
              <TraceLine status="error">
                <TraceTitle wrap>
                  <bdi dir="auto">
                    {message ? gt`Failed: ${{ error: message }}` : gt`Tool call failed`}
                  </bdi>
                </TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <CodeBlockCopyButton value={text} label={gt`Copy stack trace`} />
          </div>
          <TraceCollapsibleContent>
            <Trace>
              {frames
                .filter((frame) => !frame.framework)
                .map((frame) => {
                  const path =
                    root &&
                    workspaceRelativeFilePath(resolveWorkspaceFilePath(frame.path, root), root);
                  const location = `${path || frame.path}:${frame.line}`;
                  const line = (
                    <TraceLine>
                      <TraceIcon>
                        <FileCodeIcon />
                      </TraceIcon>
                      <TraceTitle wrap>
                        <bdi dir="ltr">
                          {frame.name ? gt`${{ name: frame.name }} in ${{ location }}` : location}
                        </bdi>
                      </TraceTitle>
                    </TraceLine>
                  );
                  return thread && path && !path.includes("\\") && !path.includes(":") ? (
                    <InlineButton
                      key={frame.index}
                      onClick={() =>
                        open(
                          thread,
                          resolvePanelFilePath(thread, projectPanelPath(path), root),
                          frame.line,
                        )
                      }
                    >
                      {line}
                    </InlineButton>
                  ) : (
                    <div key={frame.index}>{line}</div>
                  );
                })}
              {count > 0 ? (
                <TraceSection
                  icon={<LayersIcon />}
                  label={gt`${plural({ count }, { one: part`${{ count }} framework frame`, other: part`${{ count }} framework frames` })}`}
                >
                  <ol dir="ltr" className="max-h-52 space-y-1 overflow-auto font-mono text-xs">
                    {framework.map((frame) => (
                      <li key={frame.index} className="whitespace-nowrap">
                        {frame.text}
                      </li>
                    ))}
                  </ol>
                </TraceSection>
              ) : null}
            </Trace>
          </TraceCollapsibleContent>
        </TraceCollapsible>
        {extraOutput ? (
          <TraceSection label={gt`Output`} icon={<FileTextIcon />}>
            <div dir="ltr" className="font-mono whitespace-pre-wrap">
              {children}
            </div>
          </TraceSection>
        ) : null}
      </Trace>
    </div>
  );
}
