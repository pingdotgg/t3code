import { parseDiffFromFile } from "@pierre/diffs";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { observeResize } from "~/lib/observeResize";
import { StyledDiffCodeView } from "../diffs/StyledDiffCodeView";
import { Button } from "../ui/button";
import { TextField } from "./ToolFields";
import { useToolInput } from "./toolboxStore";

const WIDE_CONTAINER_PX = 576;

export default function TextDiffTool() {
  const gt = useGT();
  const [before, setBefore] = useToolInput("diff");
  const [after, setAfter] = useToolInput("revised");
  const [diff, setDiff] = useState<ReturnType<typeof compareText> | null>(null);
  const [wide, setWide] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measures panel width via ResizeObserver so split vs unified diff matches the container width instead of the main window.
  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const sync = () => setWide(element.clientWidth >= WIDE_CONTAINER_PX);
    sync();
    return observeResize(element, sync);
  }, []);

  return (
    <div
      ref={rootRef}
      className="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
    >
      <div className="grid min-h-36 flex-1 grid-rows-2 gap-3 @min-[36rem]:min-h-24 @min-[36rem]:grid-cols-2 @min-[36rem]:grid-rows-1">
        <TextField
          fill
          label={gt("Original text")}
          value={before}
          onChange={(text) => {
            setBefore(text);
            setDiff(null);
          }}
        />
        <TextField
          fill
          label={gt("Revised text")}
          value={after}
          onChange={(text) => {
            setAfter(text);
            setDiff(null);
          }}
        />
      </div>
      <div>
        <Button size="sm" onClick={() => setDiff(compareText(before, after))}>
          {gt("Compare")}
        </Button>
      </div>
      <DiffResult diff={diff} wide={wide} />
    </div>
  );
}

function compareText(before: string, after: string) {
  if ([before, after].some((text) => text.length > 65536 || text.split("\n").length > 1000))
    return "limit";
  if (before === after) return "equal";
  try {
    return parseDiffFromFile(
      { name: "text.txt", contents: before },
      { name: "text.txt", contents: after },
      { disableLineMatching: true },
      true,
    );
  } catch {
    return "invalid";
  }
}

function DiffResult({
  diff,
  wide,
}: {
  diff: ReturnType<typeof compareText> | null;
  wide: boolean;
}) {
  const gt = useGT();
  const appearance = useRenderedAppearance();
  return (
    <>
      {diff === "invalid" && <p role="alert">{gt("Check the input and try again.")}</p>}
      {diff === "limit" && (
        <p role="alert">{gt("Use at most 1,000 lines and 65,536 characters per input.")}</p>
      )}
      {diff === "equal" && <p role="status">{gt("The texts are identical.")}</p>}
      {typeof diff === "object" && diff !== null && (
        <section
          aria-label={gt("Text diff")}
          className="min-h-32 min-w-0 flex-[2] overflow-hidden rounded-lg border"
        >
          <StyledDiffCodeView
            className="h-full"
            items={[{ type: "diff", id: "toolbox", fileDiff: diff }]}
            options={{
              theme: resolveDiffThemeName(appearance),
              themeType: appearance,
              diffStyle: wide ? "split" : "unified",
              lineDiffType: "none",
              disableFileHeader: true,
            }}
          />
        </section>
      )}
    </>
  );
}
