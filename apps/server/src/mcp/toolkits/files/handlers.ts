import * as Effect from "effect/Effect";

import * as FilesTrashActions from "../../../vanator/files/FilesTrashActions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FilesTrashToolkit } from "./tools.ts";

const handlers = {
  files_trash: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const actions = yield* FilesTrashActions.FilesTrashActions;
      return yield* actions.trash(scope, input);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof FilesTrashToolkit.tools>;

export const layer = McpToolAccess.toLayer(FilesTrashToolkit, handlers);
