import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useMemo, useRef, useState } from "react";
import { useRoute } from "react-nitro-navigation";
import { View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { getCachedNativeReviewDiffData } from "../review/nativeReviewDiffAdapter.ts";
import { type ReviewDiffHandle, ReviewDiffView } from "../review/ReviewDiffView.tsx";
import {
  pullRequestTarget,
  usePullRequestDiff,
  usePullRequestFilesViewed,
  withoutTestFiles,
} from "./pullRequestDiff.ts";

/** Files opened or closed by hand; the rest follow their viewed mark (viewed files start closed). */
type FoldChoices = ReadonlyMap<string, boolean>;

/** apps/mobile's PullRequestFile route: the whole diff in the native surface, opened at `path`. */
export function PullRequestDiffScreen() {
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["PullRequestDiff"];
  const detail = AsyncResult.getOrElse(
    useAtomValue(pullRequests.detail(pullRequestTarget(params))),
    () => null,
  );
  const diff = usePullRequestDiff(params);
  const viewed = usePullRequestFilesViewed(params, detail);
  const [hideTests, setHideTests] = useState(false);
  const [wordWrap, setWordWrap] = useState(false);
  const [folds, setFolds] = useState<FoldChoices>(new Map());
  const parsed = withoutTestFiles(diff.parsed, hideTests);
  const data = useMemo(() => getCachedNativeReviewDiffData({ parsedDiff: parsed }), [parsed]);
  const handle = useRef<ReviewDiffHandle | null>(null);

  const target = params.path ? data.files.find((file) => file.path === params.path) : undefined;
  // The opened file may sit on a later page.
  if (params.path && target === undefined && diff.nextCursor !== null) diff.loadMore();
  const viewedIds = data.files.filter((file) => viewed.isViewed(file.path)).map((file) => file.id);
  const collapsedIds = data.files
    .filter((file) => folds.get(file.id) ?? (file.id !== target?.id && viewedIds.includes(file.id)))
    .map((file) => file.id);

  const loadMoreNearEnd = (fileId: string | null) => {
    const index = data.files.findIndex((file) => file.id === fileId);
    if (index >= data.files.length - 3) diff.loadMore();
  };
  const jumpToFile = () => {
    void chooseOption(
      "Jump to file",
      data.files.map((file) => ({
        title: `${file.path}  +${file.additions} −${file.deletions}`,
        selected: viewedIds.includes(file.id),
      })),
    ).then((index) => {
      const file = data.files[index];
      if (file === undefined) return;
      setFolds((current) => new Map(current).set(file.id, false));
      handle.current?.scrollToFile(file.id);
    });
  };

  const empty =
    data.rows.length === 0
      ? diff.error
        ? { icon: "exclamationmark.triangle", title: "Couldn't load changes", detail: diff.error }
        : diff.pending
          ? { icon: "ellipsis", title: "Loading changes", detail: "" }
          : { icon: "doc", title: "No text changes", detail: "" }
      : null;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.codeBackground }}>
      <NavigationBar
        actions={{
          items: [{ id: "files", title: "Jump to file", systemImage: "list.bullet" }],
          onSelect: jumpToFile,
        }}
        filters={{
          items: [
            { id: "hide-tests", title: "Hide test files", group: "Files", on: hideTests },
            { id: "word-wrap", title: "Word wrap", group: "View", on: wordWrap },
          ],
          onSelect: (id) => {
            if (id === "hide-tests") setHideTests((hide) => !hide);
            else setWordWrap((wrap) => !wrap);
          },
        }}
      />
      {empty ? (
        <ListMessage {...empty} />
      ) : (
        <ReviewDiffView
          data={data}
          contentResetKey={`pr:${params.repository}:${params.number}:${hideTests}`}
          collapsedFileIds={collapsedIds}
          viewedFileIds={viewedIds}
          initialFileId={target?.id ?? ""}
          wordWrap={wordWrap}
          handle={handle}
          onVisibleFileChange={loadMoreNearEnd}
          onToggleFile={(fileId) =>
            setFolds((current) => new Map(current).set(fileId, !collapsedIds.includes(fileId)))
          }
          {...(viewed.supported
            ? {
                onToggleViewedFile: (fileId: string) => {
                  const file = data.files.find((entry) => entry.id === fileId);
                  if (file === undefined) return;
                  // Marking a file viewed closes it, as on the host.
                  setFolds((current) => {
                    const next = new Map(current);
                    next.delete(fileId);
                    return next;
                  });
                  void viewed.toggle(file.path);
                },
              }
            : {})}
          onPullToRefresh={diff.refresh}
        />
      )}
    </View>
  );
}
