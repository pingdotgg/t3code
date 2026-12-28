import { useAtomValue } from "@effect/atom-react";
import {
  createCodexCliSignIn,
  type CodexCliSignInTarget,
} from "@t3tools/client-runtime/codex-cli-switch";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Card, RequestTitle, RequestError, RequestOutcome } from "./RequestCards.tsx";

const signInAtom = createCodexCliSignIn(serverEnvironment);

export function CodexCliSignInCard({ environmentId, instanceId, threadId }: CodexCliSignInTarget) {
  const m = useMessages();
  const view = useAtomValue(signInAtom(environmentId)(instanceId));
  if (view.notice !== null) return <RequestOutcome icon="waveform" label={m(view.notice)} />;

  const { start, cancel, url } = view;
  return (
    <Card>
      <RequestTitle title={m(view.message)} />
      <RequestError message={view.error} />
      {start && (
        <Button
          tone="primary"
          fullWidth
          label={m(msg("Sign in"))}
          onPress={() => void start(threadId, "client", m)}
        />
      )}
      {url && (
        <Button
          tone="primary"
          fullWidth
          label={m(msg("Open sign-in page"))}
          onPress={async () => {
            if (!(await t3Platform().openURL(url))) view.openFailed(m);
          }}
        />
      )}
      {cancel && <Button fullWidth label={m(msg("Cancel"))} onPress={() => void cancel(m)} />}
    </Card>
  );
}
