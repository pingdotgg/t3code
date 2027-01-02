import { useAtomValue } from "@effect/atom-react";
import {
  type IssuePickedSet,
  type IssuePicks,
  type IssueWrite,
  issuePicksAfterFailedWrite,
  issuePicksFor,
  issueWriteAfterPicks,
  noIssuePicks,
} from "@t3tools/client-runtime/issue-selection";
import type { SelectionDraft } from "@t3tools/client-runtime/pull-request-selection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { IssueDetail, IssueUpdateInput } from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { commandError, formatQueryError, issues } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { showAlert } from "../../ui/uikit.ts";
import { type IssueParams, issueTarget, refreshIssueLists, useIssueAccess } from "./issueAccess.ts";

/**
 * apps/mobile's label and assignee sheets: picks are kept in `picksAtom` and sent when the picker
 * leaves the stack, however it is dismissed. A failed write puts the tracker's answer back.
 */
export function useIssuePicker<T>(input: {
  readonly params: IssueParams;
  readonly picksAtom: Atom.Writable<IssuePicks<T>>;
  /** The issue's values once `draft` is applied. */
  readonly after: (detail: IssueDetail, draft: SelectionDraft<T>) => IssuePickedSet<T> | null;
  /** The fields of the update a write sends. */
  readonly update: (detail: IssueDetail, write: IssueWrite<T>) => Partial<IssueUpdateInput>;
  readonly held: (detail: IssueDetail) => ReadonlyArray<string>;
  readonly failureTitle: string;
}) {
  const target = issueTarget(input.params);
  const detail = AsyncResult.getOrElse(useAtomValue(issues.detail(target)), () => null);
  const access = useIssueAccess(input.params, detail);
  const candidatesAtom = issues.candidates(target);
  const candidates = useAtomValue(candidatesAtom);
  const stored = useAtomValue(input.picksAtom);
  // Picks against an older read are dropped once, when the picker opens.
  const [picks, setPicks] = useState(() =>
    detail ? issuePicksFor(stored, detail, false) : noIssuePicks<T>(),
  );
  const own = detail ? issuePicksFor(picks, detail, true) : noIssuePicks<T>();
  // What was last sent is read from the atom, so a write that fails while the picker is open is
  // sent again when it closes.
  const current = { ...own, written: stored.basis === detail ? stored.written : null };

  const send = () => {
    if (!detail) return;
    const write = issueWriteAfterPicks(
      input.after(detail, current.draft),
      input.held(detail),
      current.written,
    );
    if (write === null) return;
    const sent = { ...current, written: write };
    appAtomRegistry.set(input.picksAtom, sent);
    void runAtomCommand(
      appAtomRegistry,
      issues.update,
      { ...target, input: { ...target.input, ...input.update(detail, write) } },
      { reportFailure: false },
    ).then((result) => {
      const failure = commandError(result);
      if (failure === null) return refreshIssueLists(target.environmentId);
      // Picks made after this write was sent are kept.
      appAtomRegistry.set(
        input.picksAtom,
        issuePicksAfterFailedWrite(appAtomRegistry.get(input.picksAtom), sent),
      );
      showAlert(input.failureTitle, failure);
    });
  };
  const latestSend = useRef(send);
  useLayoutEffect(() => {
    latestSend.current = send;
  });
  useEffect(() => () => latestSend.current(), []);

  return {
    detail,
    access,
    draft: current.draft,
    setDraft: (draft: SelectionDraft<T>) => setPicks({ ...current, draft }),
    candidates: AsyncResult.getOrElse(candidates, () => null),
    candidatesPending: candidates.waiting || candidates._tag === "Initial",
    candidatesError: candidates._tag === "Failure" ? formatQueryError(candidates.cause) : null,
    retry: () => appAtomRegistry.refresh(candidatesAtom),
  };
}
