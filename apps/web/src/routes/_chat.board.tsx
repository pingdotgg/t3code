import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BoardPage } from "../components/board/BoardPage";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);

export const Route = createFileRoute("/_chat/board")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId | undefined; projectId?: ProjectId | undefined } => ({
    environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)),
    projectId: Option.getOrUndefined(decodeProjectId(raw.projectId)),
  }),
  component: BoardPage,
});
