import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createAttachmentEnvironmentAtoms } from "@t2code/client-runtime/state/attachments";
import type { AtomCommand } from "@t2code/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError, type EnvironmentId } from "@t2code/contracts";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";
import { withI18nMessage } from "@t3tools/client-runtime/errors";

import { connectionAtomRuntime } from "../connection/runtime";
import { readEnvironmentScope } from "./session";

const denial = msg("This connection cannot change attachments.");

function requireAttachmentWriteAccess<W extends { readonly environmentId: EnvironmentId }, A, E>(
  command: AtomCommand<W, A, E>,
): AtomCommand<W, A, E | EnvironmentAuthorizationError> {
  return {
    ...command,
    run: (registry, input) =>
      Effect.suspend((): Effect.Effect<A, E | EnvironmentAuthorizationError> =>
        readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)
          ? command.run(registry, input)
          : Effect.fail(
              withI18nMessage(
                new EnvironmentAuthorizationError({
                  message: denial,
                  requiredScope: AuthOrchestrationOperateScope,
                }),
                denial,
              ),
            ),
      ),
  };
}

const commands = createAttachmentEnvironmentAtoms(connectionAtomRuntime);
export const attachmentEnvironment = {
  createUploadUrl: requireAttachmentWriteAccess(commands.createUploadUrl),
  remove: requireAttachmentWriteAccess(commands.remove),
  checkHttpOrigin: commands.checkHttpOrigin,
};
