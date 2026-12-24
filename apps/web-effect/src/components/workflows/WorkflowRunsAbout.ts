import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  readWorkflowQuestion,
} from "@t3tools/client-runtime/workflows";
import { WorkflowRunsAboutInput } from "@t3tools/contracts/workflow";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetWorkflowRunsAbout } from "../../queries/GetWorkflowRunsAbout.ts";
import {
  type ConnectedEnvironment,
  LiveConnectedEnvironments,
} from "../../queries/LiveConnectedEnvironments.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { AppRoute } from "../../routes.ts";
import { WorkflowChip, WorkflowStateWord } from "./workflowUi.ts";

export const WorkflowRunsAboutProps = Schema.Struct({
  item: WorkflowRunsAboutInput,
});

/**
 * apps/web's WorkflowRunsAbout: the workflow runs about an item or that touched it on any connected
 * server with workflows on, on that item's own view, each a link to the run on the Workflows page.
 * Runs are keyed by the item, not a project, so any machine's automations may have touched it.
 */
const connectedIds = (
  environments: AsyncResult.AsyncResult<ReadonlyArray<ConnectedEnvironment>, unknown>,
) =>
  Option.match(AsyncResult.value(environments), {
    onNone: () => [],
    onSome: (entries) => entries.map((entry) => entry.environmentId),
  });

const WorkflowRunsAboutBase = Html.component({
  name: "WorkflowRunsAbout",
  props: WorkflowRunsAboutProps,
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { i18n: I18n },
  queries: {
    environments: { query: LiveConnectedEnvironments, args: () => ({}), restore: false },
    configs: {
      queryMany: LiveServerConfig,
      args: ({ queries }) =>
        connectedIds(queries.environments).map((environmentId) => ({ environmentId })),
      restore: false,
    },
    abouts: {
      queryMany: GetWorkflowRunsAbout,
      args: ({ props, queries }) =>
        connectedIds(queries.environments)
          .filter((environmentId) =>
            Option.exists(queries.configs.get({ environmentId }), (entry) =>
              Option.exists(
                AsyncResult.value(entry.result),
                (config) => config.settings.workflowsEnabled === true,
              ),
            ),
          )
          .map((environmentId) => ({ environmentId, item: props.item })),
    },
  },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const rows = connectedIds(h.queries.environments).flatMap((environmentId) =>
      Option.match(
        Option.flatMap(h.queries.abouts.get({ environmentId, item: h.props.item }), (entry) =>
          AsyncResult.value(entry.result),
        ),
        {
          onNone: () => [],
          onSome: (about) =>
            allWorkflowRunNodes(groupWorkflowRuns([], about.runs, about.questions)).map((node) => ({
              environmentId,
              node,
            })),
        },
      ),
    );
    if (rows.length === 0) return h.section.attr("hidden", "");
    const m = messagesFor(h.reads.i18n.locale);
    return h.section.class("mt-3 space-y-1").children(
      h.h3.class("text-xs font-medium text-muted-foreground").children(m(msg("Workflow runs"))),
      h.ul.class("space-y-0.5").children(
        rows.map(({ environmentId, node }) => {
          const question = node.questions[0];
          return h.li.key(`${environmentId}:${node.run.runId}`).children(
            h.a
              .attr(
                "href",
                AppRoute.print(
                  AppRoute.Workflows({
                    search: { env: environmentId, run: node.run.runId },
                  }),
                ),
              )
              .class(
                "flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset focus-visible:outline-none",
              )
              .children(
                WorkflowChip(h, node.run.workflow),
                h.span
                  .attr("dir", "auto")
                  .class("min-w-0 flex-1 truncate text-foreground")
                  .children(node.run.title),
                question === undefined
                  ? null
                  : h.span
                      .attr("dir", "auto")
                      .class("min-w-0 max-w-1/2 truncate text-muted-foreground")
                      .children(readWorkflowQuestion(question).title),
                WorkflowStateWord(h, node, m),
              ),
          );
        }),
      ),
    );
  },
});

export const WorkflowRunsAbout = WorkflowRunsAboutBase.pipe(
  Component.provide(
    Layer.mergeAll(
      GetWorkflowRunsAbout.layer,
      LiveServerConfig.layer,
      LiveConnectedEnvironments.layer,
    ),
  ),
);
