import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SourceControlAppAccess,
  SourceControlAppAccessInput,
} from "@t3tools/contracts/sourceControl";
import { appSignInTargetForRemote } from "@t3tools/client-runtime/source-control-clients";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { getMessages, msg } from "gt-react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

import * as Dialog from "../../components/ui/Dialog";

/**
 * After a clone, suggests installing the forge app on the repository's owner when the server is
 * signed in with it but the app does not reach the repository.
 */
export async function suggestAppAccessForRemote(
  check: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: SourceControlAppAccessInput;
  }) => Promise<AtomCommandResult<SourceControlAppAccess, unknown>>,
  environmentId: EnvironmentId,
  remoteUrl: string,
): Promise<void> {
  const m = await getMessages();
  const target = appSignInTargetForRemote(remoteUrl);
  if (target === null) return;
  const result = await check({ environmentId, input: target.input });
  if (result._tag !== "Success" || result.value.status !== "not-covered") return;
  const owner = target.input.repository.split("/")[0] ?? target.input.repository;
  Dialog.alert(
    m(msg`Give ${{ app: target.appSignIn.appName }} access to ${{ owner }}`),
    m(
      msg`It isn't installed there, so GitHub requests for ${{ repository: target.input.repository }} use your own login and its lower rate limit.`,
    ),
    [
      { text: m(msg("Not now")), style: "cancel" },
      {
        text: m(msg({ context: "verb, installs the GitHub app" })`Install`),
        onPress: () => void tryOpenExternalUrl(target.appSignIn.installUrl, "provider-auth"),
      },
    ],
  );
}
