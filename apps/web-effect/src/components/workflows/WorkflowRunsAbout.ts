import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  readWorkflowQuestion,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId, WorkflowRunsAboutInput } from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetWorkflowRunsAbout } from "../../queries/GetWorkflowRunsAbout.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { AppRoute } from "../../routes.ts";
import { WorkflowChip, WorkflowStateWord } from "./workflowUi.ts";

export const WorkflowRunsAboutProps = Schema.Struct({
  environmentId: EnvironmentId,
  item: WorkflowRunsAboutInput,
});

/**
 * apps/web's WorkflowRunsAbout: the workflow runs about an item or that touched it, on that item's
 * own view, each a link to the run on the Workflows page. Nothing shows where workflows are off
 * or no run is about it.
 */
const WorkflowRunsAboutBase = Html.component({
  name: "WorkflowRunsAbout",
  props: WorkflowRunsAboutProps,
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { i18n: I18n },
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    about: {
      query: GetWorkflowRunsAbout,
      args: ({ props, queries }) =>
        Option.exists(
          AsyncResult.value(queries.config),
          (config) => config.settings.workflowsEnabled === true,
        )
          ? { environmentId: props.environmentId, item: props.item }
          : undefined,
    },
  },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const about = Option.getOrNull(AsyncResult.value(h.queries.about));
    if (about === null || about.runs.length === 0) return h.section.attr("hidden", "");
    const m = messagesFor(h.reads.i18n.locale);
    const nodes = allWorkflowRunNodes(groupWorkflowRuns([], about.runs, about.questions));
    return h.section.class("mt-3 space-y-1").children(
      h.h3.class("text-xs font-medium text-muted-foreground").children(m(msg("Workflow runs"))),
      h.ul.class("space-y-0.5").children(
        nodes.map((node) => {
          const question = node.questions[0];
          return h.li.key(node.run.runId).children(
            h.a
              .attr(
                "href",
                AppRoute.print(
                  AppRoute.Workflows({
                    search: { env: h.props.environmentId, run: node.run.runId },
                  }),
                ),
              )
              .class(
                "flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset focus-visible:outline-none",
              )
              .children(
                WorkflowChip(h, node.run.workflow),
                h.span.class("min-w-0 flex-1 truncate text-foreground").children(node.run.title),
                question === undefined
                  ? null
                  : h.span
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
  Component.provide(Layer.mergeAll(GetWorkflowRunsAbout.layer, LiveServerConfig.layer)),
);
