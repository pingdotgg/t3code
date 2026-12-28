import type { PipelineReferenceKind } from "@t3tools/contracts/pipelineKnowledge";
import { FileCode, Gem, GitFork, KeyRound, MessagesSquare, Timer, Layers } from "lucide-react";

const icons = {
  crystal: Gem,
  review: GitFork,
  feishu: MessagesSquare,
  bws: KeyRound,
  snippet: FileCode,
  file: FileCode,
  scratch: Timer,
  thread: MessagesSquare,
  message: MessagesSquare,
  bundle: Layers,
};

export function PipelineReferenceChip({
  kind,
  label,
}: {
  kind: PipelineReferenceKind;
  label: string;
}) {
  const Icon = icons[kind];
  return (
    <span
      data-pipeline-reference={kind}
      className="inline-flex max-w-full items-center gap-1 rounded-md border border-primary/20 bg-primary/5 px-1.5 py-0.5 align-middle text-xs leading-4 font-medium text-foreground"
    >
      <Icon aria-hidden className="size-3.5 shrink-0 text-primary" />
      <span className="max-w-60 truncate" dir="auto">
        @{label}
      </span>
    </span>
  );
}
