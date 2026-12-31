import type { SakubanProposalFile } from "@t3tools/contracts/sakuban";
import { hashText, listProposals, type Proposal, type SpecFileData } from "@t3tools/shared/sakuban";

/** Includes the proposed text so a proposal that changes again reappears as pending. */
export function declinedProposalId(threadId: string, proposal: Proposal): string {
  return `${threadId}:${proposal.key}:${hashText(proposal.proposed)}`;
}

export function splitProposals(
  files: ReadonlyArray<SakubanProposalFile>,
  currentFiles: ReadonlyArray<SpecFileData>,
  threadId: string,
  declined: ReadonlySet<string>,
): {
  pending: Proposal[];
  declined: Proposal[];
  unlisted: string[];
} {
  const contentByPath = new Map(currentFiles.map((file) => [file.path, file.content]));
  const { proposals, beyond } = listProposals(
    files.map((file) => ({
      path: file.path,
      base: file.baseContent,
      proposed: file.proposedContent,
    })),
    (path) => contentByPath.get(path) ?? null,
  );
  const pending: Proposal[] = [];
  const declinedProposals: Proposal[] = [];
  for (const proposal of proposals) {
    const isDeclined = declined.has(declinedProposalId(threadId, proposal));
    (isDeclined ? declinedProposals : pending).push(proposal);
  }
  return { pending, declined: declinedProposals, unlisted: beyond };
}
