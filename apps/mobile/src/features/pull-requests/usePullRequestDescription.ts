import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  descriptionDraftInForce,
  settleDescriptionSave,
  startDescriptionSave,
  type DescriptionDraft,
} from "@t3tools/client-runtime/pull-request-editing";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import * as Dialog from "../../components/ui/Dialog";
import { composerPullRequests } from "../../state/pull-requests";
import { useAtomCommand } from "../../state/use-atom-command";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";

/** The description with checkbox ticks shown before the host confirms them. */
export function usePullRequestDescription(
  params: PullRequestParams,
  pr: PullRequestDetail | null,
  canEdit: boolean,
) {
  const m = useMessages();
  const target = pullRequestTarget(params);
  const gt = useGT();
  const update = useAtomCommand(composerPullRequests.update, { reportFailure: false });
  const refreshDetail = useAtomRefresh(composerPullRequests.detail(target));
  const reading = useAtomValue(composerPullRequests.detailReadVersion(target));
  const savesRunning = useRef(0);
  const [draft, setDraft] = useState<DescriptionDraft | null>(null);
  const kept = descriptionDraftInForce(draft, pr?.url ?? "", reading);
  if (kept !== draft) setDraft(kept);
  const body = kept?.body ?? pr?.body ?? "";
  const save = async (detail: PullRequestDetail, next: string, expectedBody: string) => {
    setDraft((current) =>
      startDescriptionSave(current, { url: detail.url, observedAt: reading }, next),
    );
    savesRunning.current += 1;
    const response = await update({
      ...target,
      input: { ...target.input, body: next, expectedBody },
    });
    savesRunning.current -= 1;
    const saved = !AsyncResult.isFailure(response);
    setDraft((current) => settleDescriptionSave(current, detail.url, saved));
    if (AsyncResult.isFailure(response)) {
      const cause = squashAtomCommandFailure(response);
      Dialog.alert(
        gt`Could not save the description`,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : gt`Try again.`,
      );
    }
    if (savesRunning.current === 0) refreshDetail();
  };
  return {
    body,
    /** The edit screen starts from the host's copy, so it waits for a reading with the ticks. */
    pending: kept !== null,
    toggleTask:
      canEdit && pr !== null
        ? ({ markerOffset, checked }: { markerOffset: number; checked: boolean }) => {
            const next = setMarkdownTaskChecked(body, markerOffset, checked);
            if (next === body) return false;
            void save(pr, next, body);
            return true;
          }
        : undefined,
  };
}
