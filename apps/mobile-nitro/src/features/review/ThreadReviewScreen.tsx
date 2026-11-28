import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMemo, useRef, useState } from "react";
import { useRoute } from "react-nitro-navigation";
import { View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { reviewEnvironment } from "../../state/review.ts";
import { environmentProjects, environmentThreadDetails } from "../../state/threads.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { getCachedNativeReviewDiffData } from "./nativeReviewDiffAdapter.ts";
import { type ReviewDiffHandle, ReviewDiffView } from "./ReviewDiffView.tsx";
import {
  applyReviewDiffMetadata,
  buildReviewParsedDiff,
  buildReviewSectionItems,
  type ReviewGitSectionKind,
} from "./reviewModel.ts";

const SECTIONS: ReadonlyArray<{ readonly kind: ReviewGitSectionKind; readonly label: string }> = [
  { kind: "branch-range", label: "Changes" },
  { kind: "working-tree", label: "Uncommitted" },
];

/**
 * apps/mobile's ReviewSheet for a thread: its branch's changes or its uncommitted files in the
 * native diff. Turn diffs and inline comments are not ported.
 */
export function ThreadReviewScreen() {
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["ThreadReview"];
  const [threadRef] = useState(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: params.environmentId,
      projectId: thread?.projection.thread.projectId ?? ("" as never),
    }),
  );
  const cwd = worktreePath ?? project?.workspaceRoot ?? null;
  return cwd === null ? (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ListMessage icon="ellipsis" title="Loading the thread's folder" />
    </View>
  ) : (
    <ThreadReview environmentId={params.environmentId} cwd={cwd} />
  );
}

function ThreadReview(props: { readonly environmentId: EnvironmentId; readonly cwd: string }) {
  const theme = useTheme();
  const [kind, setKind] = useState<ReviewGitSectionKind>("branch-range");
  const [wordWrap, setWordWrap] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // Like apps/mobile's review sheet, viewed marks are the reader's own and last for the screen.
  const [viewed, setViewed] = useState<ReadonlySet<string>>(new Set());
  const handle = useRef<ReviewDiffHandle | null>(null);
  const previewAtom = reviewEnvironment.diffPreview({
    environmentId: props.environmentId,
    input: { cwd: props.cwd, sourceKind: kind },
  });
  const result = useAtomValue(previewAtom);
  const preview = AsyncResult.getOrElse(result, () => null);
  const section =
    buildReviewSectionItems({
      checkpoints: [],
      gitSections: preview?.sources ?? [],
      turnDiffById: {},
      gitSectionStates: { "working-tree": null, "branch-range": null },
    }).find((item) => item.kind === kind) ?? null;
  const parsed = useMemo(
    () =>
      applyReviewDiffMetadata(
        buildReviewParsedDiff(section?.diff, `${props.cwd}:${kind}`),
        section,
      ),
    [section, props.cwd, kind],
  );
  const data = useMemo(() => getCachedNativeReviewDiffData({ parsedDiff: parsed }), [parsed]);
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const empty =
    data.rows.length === 0
      ? error
        ? { icon: "exclamationmark.triangle", title: "Couldn't load changes", detail: error }
        : preview === null || result.waiting
          ? { icon: "ellipsis", title: "Loading changes", detail: "" }
          : {
              icon: "checkmark.circle",
              title: kind === "working-tree" ? "No uncommitted changes" : "No changes",
              detail: section?.subtitle ?? "",
            }
      : null;

  const jumpToFile = () => {
    void chooseOption(
      "Jump to file",
      data.files.map((file) => ({
        title: `${file.path}  +${file.additions} −${file.deletions}`,
        selected: viewed.has(file.id),
      })),
    ).then((index) => {
      const file = data.files[index];
      if (file === undefined) return;
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(file.id);
        return next;
      });
      handle.current?.scrollToFile(file.id);
    });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.codeBackground }}>
      <NavigationBar
        actions={{
          items: [{ id: "files", title: "Jump to file", systemImage: "list.bullet" }],
          onSelect: jumpToFile,
        }}
        filters={{
          items: [
            ...SECTIONS.map((option) => ({
              id: option.kind,
              title: option.label,
              group: "Diff",
              on: option.kind === kind,
            })),
            { id: "word-wrap", title: "Word wrap", group: "View", on: wordWrap },
          ],
          onSelect: (id) => {
            if (id === "word-wrap") return setWordWrap((wrap) => !wrap);
            const option = SECTIONS.find((candidate) => candidate.kind === id);
            if (option) setKind(option.kind);
          },
        }}
      />
      {empty ? (
        <ListMessage {...empty} />
      ) : (
        <ReviewDiffView
          data={data}
          contentResetKey={`${props.cwd}:${kind}`}
          collapsedFileIds={[...collapsed]}
          viewedFileIds={[...viewed]}
          wordWrap={wordWrap}
          handle={handle}
          refreshing={result.waiting}
          onToggleFile={(fileId) => setCollapsed((current) => toggled(current, fileId))}
          onToggleViewedFile={(fileId) => {
            const marking = !viewed.has(fileId);
            setViewed((current) => toggled(current, fileId));
            // Marking a file viewed closes it; unmarking opens it again.
            setCollapsed((current) =>
              marking === current.has(fileId) ? current : toggled(current, fileId),
            );
          }}
          onPullToRefresh={() => appAtomRegistry.refresh(previewAtom)}
        />
      )}
    </View>
  );
}

function toggled(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
}
