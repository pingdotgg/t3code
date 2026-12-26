import * as Command from "effect/ui/Command";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { PullRequestDetailPanelMessage } from "./pullRequestDetailSchema.ts";

const Msg = PullRequestDetailPanelMessage;

const PullRequestKeyArgs = {
  environmentId: EnvironmentId,
  projectId: ProjectId,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Number,
};

export class LinkPullRequestThread extends Command.Service<LinkPullRequestThread>()(
  "sourceControl/LinkPullRequestThread",
  {
    args: { ...PullRequestKeyArgs, threadId: ThreadId, url: Schema.String },
    success: PullRequestDetailPanelMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ environmentId, threadId, host, repository, number, url }) =>
          api
            .linkPullRequestToThread({ environmentId, threadId, host, repository, number, url })
            .pipe(
              Effect.match({
                onSuccess: () => Msg.SucceededLinkThread(),
                onFailure: (error) =>
                  Msg.FailedLinkThread({
                    message: SourceControlApi.describeSourceControlError(error),
                  }),
              }),
            ),
    ),
  );
}
