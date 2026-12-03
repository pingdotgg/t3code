import { Html } from "effect/ui/html";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { repositorySectionSummary } from "@t3tools/client-runtime/state/thread-repositories";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { FolderGit2 } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { LiveVcsStatus } from "../../../queries/LiveVcsStatus.ts";
import { icon, LABEL } from "../detailsStyles.ts";

// apps/web ThreadRepositorySections' folded section: one repository the thread changed, with
// its branch and uncommitted totals from its own git status.

export const RepositoryRow = Html.component({
  name: "ThreadDetailsRepository",
  props: Schema.Struct({ name: Schema.String, cwd: Schema.String, environmentId: EnvironmentId }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { i18n: { owner: I18n, optional: true } },
  queries: {
    status: {
      query: LiveVcsStatus,
      args: ({ props }) => ({ environmentId: props.environmentId, cwd: props.cwd }),
      restore: false,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const m = messagesFor(h.reads.i18n?.locale);
    // A failed status keeps the last one it read; with none, the row shows only its name.
    const summary = repositorySectionSummary(Option.getOrNull(AsyncResult.value(h.queries.status)));
    return h.div
      .attr("aria-label", m(msg`Repository ${{ name: h.props.name }}`))
      .attr("title", h.props.cwd)
      .class(
        "flex h-8 min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium text-foreground/80",
      )
      .children(
        icon(h, FolderGit2),
        h.span.class("min-w-0 shrink truncate", LABEL).children(h.props.name),
        summary !== null &&
          h.span
            .class("min-w-0 flex-1 truncate font-normal text-muted-foreground")
            .children(
              summary.isRepository
                ? (summary.branch ?? m(msg("Detached HEAD")))
                : m(msg("Not a Git repository")),
            ),
        summary !== null &&
          summary.isRepository &&
          (summary.insertions > 0 || summary.deletions > 0) &&
          h.span
            .class("ml-auto flex shrink-0 items-baseline gap-2 font-mono text-xs tabular-nums")
            .children(
              h.span
                .class("text-diff-addition-foreground")
                .children(`+${formatDiffCount(summary.insertions)}`),
              h.span
                .class("text-diff-deletion-foreground")
                .children(`-${formatDiffCount(summary.deletions)}`),
            ),
      );
  },
});
