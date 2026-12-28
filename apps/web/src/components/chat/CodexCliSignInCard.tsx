import { useAtomValue } from "@effect/atom-react";
import {
  createCodexCliSignIn,
  type CodexCliSignInTarget,
} from "@t3tools/client-runtime/codex-cli-switch";
import { T, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { serverEnvironment } from "../../state/server";
import { OpenAI } from "../Icons";
import { readProviderAuthCallbackMode } from "../settings/providerSignInRouting";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { WorkLogRow } from "./WorkLog";

const signInAtom = createCodexCliSignIn(serverEnvironment);

export function CodexCliSignInCard({ environmentId, instanceId, threadId }: CodexCliSignInTarget) {
  const m = useMessages();
  const view = useAtomValue(signInAtom(environmentId)(instanceId));
  const icon = <OpenAI aria-hidden className="size-3.5" />;
  if (view.notice !== null)
    return (
      <WorkLogRow data-v2-item-type="system_notice" icon={icon} label={m(view.notice)} wrapLabel />
    );

  const { start, cancel, url } = view;
  return (
    <ComposerBanner.Root detached density="spacious" data-v2-item-type="system_notice">
      <ComposerBanner.Row layout="approval">
        <ComposerBanner.Icon>{icon}</ComposerBanner.Icon>
        <ComposerBanner.Content aria-live="polite" className="text-sm leading-5 select-text">
          {m(view.message)}
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          {cancel && (
            <Button size="xs" variant="ghost" onClick={() => void cancel(m)}>
              <T>Cancel</T>
            </Button>
          )}
          {start && (
            <Button
              size="xs"
              onClick={() => void start(threadId, readProviderAuthCallbackMode(environmentId), m)}
            >
              <T>Sign in</T>
            </Button>
          )}
          {url && (
            <Button size="xs" render={<a href={url} target="_blank" rel="noopener noreferrer" />}>
              <T>Open sign-in page</T>
              <ExternalLinkIcon aria-hidden />
            </Button>
          )}
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      {view.error && (
        <p role="alert" className="mt-1 text-destructive-foreground">
          {view.error}
        </p>
      )}
    </ComposerBanner.Root>
  );
}
