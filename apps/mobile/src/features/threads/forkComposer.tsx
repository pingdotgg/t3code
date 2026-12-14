// fork: questions-button and one-shot, the composer controls web has beside its editor.
import { useAtomValue } from "@effect/atom-react";
import { forkQuestionsPrompt } from "@t3tools/client-runtime/state/fork-bots";
import type { OrchestrationMessageContext } from "@t3tools/contracts";
import { withOneShotContext } from "@t3tools/shared/forkOneShot";
import { useGT } from "gt-react-native";
import { Atom } from "effect/reactivity";
import { Pressable, View } from "react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { appAtomRegistry } from "../../state/atom-registry";
import { setComposerDraftText } from "../../state/use-composer-drafts";

export function ForkQuestionsButton(props: {
  readonly botId: string | null | undefined;
  readonly draftKey: string;
  readonly size: "regular" | "large";
  readonly disabled: boolean;
  readonly send: () => void;
}) {
  const gt = useGT();
  const { scale } = useAndroidControlSizing();
  const command = forkQuestionsPrompt(props.botId);
  return (
    <Pressable
      accessibilityLabel={
        props.botId
          ? gt`Start a session with this bot (${{ command }})`
          : gt`Work through my questions (${{ command }})`
      }
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70"
      style={{ opacity: props.disabled ? 0.5 : 1 }}
      disabled={props.disabled}
      onPress={() => {
        setComposerDraftText(props.draftKey, command);
        props.send();
      }}
    >
      <SymbolView
        name={props.botId ? "bubble.left.and.bubble.right" : "questionmark.bubble"}
        size={Math.round((props.size === "large" ? 22 : 18) * scale)}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );
}

// A new-thread draft key is reused by the next draft, so sending consumes the toggle.
const oneShotDraftKeysAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);

function setOneShot(draftKey: string, on: boolean) {
  const next = new Set(appAtomRegistry.get(oneShotDraftKeysAtom));
  if (on) next.add(draftKey);
  else next.delete(draftKey);
  appAtomRegistry.set(oneShotDraftKeysAtom, next);
}

/** Adds the one-shot record to a new thread's first message when its draft had the toggle on. */
export function takeDraftOneShot<T extends { readonly context?: OrchestrationMessageContext }>(
  draftKey: string,
  message: T,
): T {
  if (!appAtomRegistry.get(oneShotDraftKeysAtom).has(draftKey)) return message;
  setOneShot(draftKey, false);
  return { ...message, context: withOneShotContext(message.context) };
}

export function ForkOneShotToggle(props: {
  readonly draftKey: string | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const { draftKey } = props;
  const on = useAtomValue(oneShotDraftKeysAtom, (keys) => draftKey !== null && keys.has(draftKey));
  if (draftKey === null) return null;
  return (
    <View className="flex-row px-2">
      <ComposerInlineControl
        icon={on ? "checkmark.circle.fill" : "checkmark.circle"}
        label={gt({ context: "composer toggle" })`One-shot`}
        accessibilityHint={gt`Settle this thread when the agent finishes. The agent is told no follow-ups will come.`}
        selected={on}
        showChevron={false}
        disabled={props.disabled}
        onPress={() => setOneShot(draftKey, !on)}
      />
    </View>
  );
}
