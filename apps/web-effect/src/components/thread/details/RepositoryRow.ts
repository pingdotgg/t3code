import { Subscription } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { repositorySectionSummary } from "@t3tools/client-runtime/state/thread-repositories";
import { VcsStatusResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { FolderGit2 } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as ThreadApi from "../../../services/ThreadApi.ts";
import { icon, LABEL } from "../detailsStyles.ts";

// apps/web ThreadRepositorySections' folded section: one repository the thread changed, with
// its branch and uncommitted totals from its own git status.

export const RepositoryRow = Html.component({
  name: "ThreadDetailsRepository",
  props: Schema.Struct({ name: Schema.String, cwd: Schema.String }),
  model: Schema.NullOr(VcsStatusResult),
  message: Schema.Struct({ status: VcsStatusResult }),
  reads: { i18n: { owner: I18n, optional: true } },
}).make({
  init: () => null,
  update: ($, { status }) => status,
  subscriptions: ({ props }) => [
    Subscription.make(
      props.cwd,
      Stream.unwrap(
        Effect.map(ThreadApi.ThreadApi, (api) =>
          api.vcsStatus(props.cwd).pipe(
            Stream.map((status) => ({ status })),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
  ],
  view: (h, status) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const summary = repositorySectionSummary(status);
    return h.div
      .attr("aria-label", m(msg("Repository {name}", { name: h.props.name })))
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
