import { T, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar";

/** Stands where the composer would in a thread a captain runs: the user talks to the captain. */
export function CaptainWorkerBar(props: {
  readonly captainTitle: string;
  /** The thread waits for the user, who answers in the captain's chat. */
  readonly needsYou: boolean;
  readonly onOpenCaptain: () => void;
  /** Absent when the captain cannot give this thread back. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ReadOnlyComposerBar>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={1} className="font-t3-bold text-sm text-foreground">
          {props.captainTitle}
        </Text>
        <Text numberOfLines={1} className="font-sans text-xs text-foreground-secondary">
          {props.needsYou ? <T>Has a request for you</T> : <T>Runs this thread</T>}
        </Text>
      </View>
      {props.onRemove === undefined ? null : (
        <View className="self-center">
          <Button
            label={gt({ context: "takes a thread back from its captain" })`Remove`}
            accessibilityLabel={gt`Remove from captain`}
            tone="text"
            size="compact"
            onPress={props.onRemove}
          />
        </View>
      )}
      <Button
        label={props.needsYou ? gt`Answer there` : gt`Ask the captain`}
        tone="secondary"
        onPress={props.onOpenCaptain}
      />
    </ReadOnlyComposerBar>
  );
}
