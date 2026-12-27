import { useGT, plural, part } from "gt-react";
import { CircleAlertIcon, CodeIcon, TerminalIcon } from "lucide-react";
import { use, type ReactNode } from "react";
import { resolveWorkspaceFilePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { FileLinkOpenerContext } from "../files/fileLinkOpener";
import { InlineButton } from "../ui/button";
import { Trace, TraceSection } from "../ui/trace";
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
  return { message, frames };
}

export function ToolStackTrace({ text, children }: { text: string; children: ReactNode }) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const open = use(FileLinkOpenerContext);
  const { message, frames } = stackFrames(text);
  if (!frames.length) return children;
  const framework = frames.filter((frame) => frame.framework);
  const count = framework.length;
  const thread = ctx?.threadRef;
  const root = ctx?.workspaceRoot;
  return (
    <div className="min-w-0 font-sans whitespace-normal">
      <Trace>
        <TraceSection
          status="error"
          defaultOpen
          icon={<CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-destructive" />}
          label={
            <span dir="auto" className="text-destructive-foreground">
              {message || gt`Tool call failed`}
            </span>
          }
        >
          <ol dir="ltr" className="space-y-1 font-mono text-xs leading-relaxed wrap-anywhere">
            {frames
              .filter((frame) => !frame.framework)
              .map((frame) => {
                const path =
                  root &&
                  workspaceRelativeFilePath(resolveWorkspaceFilePath(frame.path, root), root);
                return (
                  <li key={frame.index}>
                    {thread && path && !path.includes("\\") && !path.includes(":") ? (
                      <InlineButton
                        onClick={() =>
                          open(thread, resolvePanelFilePath(thread, path, root), frame.line)
                        }
                      >
                        <bdi dir="ltr">
                          {frame.name} {path}:{frame.line}
                        </bdi>
                      </InlineButton>
                    ) : (
                      frame.text
                    )}
                  </li>
                );
              })}
          </ol>
          {count > 0 ? (
            <TraceSection
              icon={<CodeIcon aria-hidden className="size-3.5 shrink-0" />}
              label={gt`${plural({ count }, { one: part`${{ count }} framework frame`, other: part`${{ count }} framework frames` })}`}
            >
              <pre dir="ltr" className="max-h-52 overflow-auto font-mono text-xs">
                {framework.map((frame) => frame.text).join("\n")}
              </pre>
            </TraceSection>
          ) : null}
        </TraceSection>
        <TraceSection
          label={gt`Output`}
          icon={<TerminalIcon aria-hidden className="size-3.5 shrink-0" />}
        >
          <div dir="ltr" className="font-mono whitespace-pre-wrap">
            {children}
          </div>
        </TraceSection>
      </Trace>
    </div>
  );
}
