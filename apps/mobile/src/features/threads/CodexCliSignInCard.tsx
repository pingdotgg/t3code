import { useAtomValue } from "@effect/atom-react";
import {
  createCodexCliSignIn,
  type CodexCliSignInTarget,
} from "@t3tools/client-runtime/codex-cli-switch";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { WorkLogLabel } from "./work-log-layout";

const signInAtom = createCodexCliSignIn(serverEnvironment);

export function CodexCliSignInCard({ environmentId, instanceId, threadId }: CodexCliSignInTarget) {
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(signInAtom(environmentId)(instanceId));
  if (view.notice !== null) return <WorkLogLabel wrap>{m(view.notice)}</WorkLogLabel>;

  const { start, cancel, url } = view;
  return (
    <View className="gap-2.5 rounded-[20px] border border-border-subtle bg-card-alt p-4">
      <Text
        selectable
        accessibilityLiveRegion="polite"
        className="font-sans text-sm leading-normal text-foreground"
      >
        {m(view.message)}
      </Text>
      {view.error && <Text className="text-sm text-danger-foreground">{view.error}</Text>}
      {start && (
        <Button
          tone="primary"
          fullWidth
          label={gt`Sign in`}
          onPress={() => void start(threadId, "client", m)}
        />
      )}
      {url && (
        <Button
          tone="primary"
          fullWidth
          label={gt`Open sign-in page`}
          onPress={async () => {
            if (!(await tryOpenExternalUrl(url, "provider-auth"))) view.openFailed(m);
          }}
        />
      )}
      {cancel && <Button fullWidth label={gt`Cancel`} onPress={() => void cancel(m)} />}
    </View>
  );
}
