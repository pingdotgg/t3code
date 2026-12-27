import type { PipelineReferenceKind } from "@t3tools/contracts/pipelineKnowledge";
import { msg, useMessages } from "gt-react";

import { Badge } from "../ui/badge";

const kinds = {
  crystal: msg("Crystal"),
  bws: msg("BWS key"),
  file: msg("File"),
  thread: msg("Thread"),
  message: msg("Message"),
  snippet: msg("Snippet"),
  scratch: msg("Scratch"),
  bundle: msg("Turn bundle"),
  review: msg("Review"),
  feishu: msg("Feishu"),
} satisfies Record<PipelineReferenceKind, string>;

export function ReferenceKindBadge({ kind }: { readonly kind: PipelineReferenceKind }) {
  const messages = useMessages();
  return <Badge variant="secondary">{messages(kinds[kind])}</Badge>;
}
