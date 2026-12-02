import type { IssueDetail } from "@t3tools/contracts";

import type { NoteChipRef } from "~/lib/noteContext";
import { useServerConfigs } from "~/state/entities";
import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { composerNoteIssueRef } from "./composerNotePreview";

export function useComposerNoteDetail(ref: NoteChipRef): IssueDetail | null | undefined {
  const configs = useServerConfigs();
  const { environmentId } = ref;
  const detail = useEnvironmentQuery(
    configs.get(environmentId)?.environment.capabilities.issues === true
      ? issueEnvironment.detail(
          { environmentId, input: composerNoteIssueRef(ref) },
          "composer-note",
        )
      : null,
  );
  if (detail.isPending) return undefined;
  return detail.isSuccess ? detail.data : null;
}
