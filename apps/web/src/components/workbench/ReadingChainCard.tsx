import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { parseReadingChain } from "@t3tools/client-runtime/state/pipelineReadingPath";
import { ChevronRight, ListTree, Route, SquareFunction } from "lucide-react";
import { useGT } from "gt-react";
import { useRightPanelStore, rightPanelHostRef } from "~/rightPanelStore";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type Chain = NonNullable<ReturnType<typeof parseReadingChain>>;
type Step = Chain["slices"][number]["steps"][number];
export function ReadingChainCard({
  chain,
  threadRef,
}: {
  chain: Chain;
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const feature = chain.kind === "feature";
  function open(step: Step, service?: string) {
    const repo = step.service ?? service;
    useRightPanelStore.getState().openDiff(rightPanelHostRef(threadRef), {
      ...(repo ? { service: repo } : {}),
      path: step.path,
      line: step.line,
      mode: feature ? "source" : "review",
      maximize: true,
    });
  }
  function branch(steps: readonly Step[], depth: number, parent?: string): React.ReactNode {
    return steps.map((step) => (
      <div key={step.path + ":" + step.line + ":" + step.symbol}>
        <SharedTooltipTrigger
          label={step.path + ":" + step.line}
          render={
            <button
              type="button"
              data-chain-step={step.path}
              data-chain-line={step.line}
              onClick={() => open(step, parent)}
              className="flex h-7 w-full items-center gap-1.5 rounded-md pr-2 text-left text-xs hover:bg-accent"
              style={{ paddingLeft: 8 + depth * 13 }}
            >
              <SquareFunction className="size-3.5 shrink-0 text-info" />
              <span className="truncate font-mono" dir="ltr">
                {step.symbol}
              </span>
              <span className="ml-auto truncate text-3xs text-muted-foreground">
                {step.path.split("/").at(-1)}:{step.line}
              </span>
            </button>
          }
        />
        {step.children && branch(step.children, depth + 1, step.service ?? parent)}
      </div>
    ));
  }
  return (
    <div
      data-reading-chain={chain.kind}
      className="my-2 rounded-lg border border-border bg-muted/30 px-1.5 pb-2 text-foreground"
    >
      <div className="mb-1 flex h-9 items-center gap-1.5 border-b border-border px-1.5 text-xs font-medium">
        {feature ? (
          <ListTree className="size-4 text-muted-foreground" />
        ) : (
          <Route className="size-4 text-muted-foreground" />
        )}
        {feature ? gt`Feature guide · No diff` : gt`Reading chain`}
      </div>
      {chain.slices.map((slice) => (
        <div key={slice.title + slice.label}>
          <button
            type="button"
            onClick={() => open(slice.steps[0]!)}
            className="flex min-h-8 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs font-medium hover:bg-accent"
          >
            {slice.label && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                {slice.label}
              </span>
            )}
            {slice.title}
            <ChevronRight className="ml-auto size-3 shrink-0 text-muted-foreground" />
          </button>
          {branch(slice.steps, 0)}
        </div>
      ))}
    </div>
  );
}
