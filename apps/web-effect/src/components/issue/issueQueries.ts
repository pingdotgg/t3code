import { IssueDetail } from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { IssueRefArgs, toIssueRef } from "./issueRef.ts";

/** Rows and panels that show an issue's detail, as one invalidation target. */
export const IssueDetailTag = Query.Tag("issues/detail");

/** apps/web's issue detail read: a reopened issue paints from it within 30 seconds. */
export class GetIssue extends Query.Service<GetIssue>()("issues/GetIssue", {
  args: { reference: IssueRefArgs },
  success: IssueDetail,
  error: SourceControlApi.SourceControlError,
  staleTime: "30 seconds",
  tags: [IssueDetailTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return ({ reference }) => api.issueDetail(toIssueRef(reference));
    }),
  );
}
