import { ComposerBanner } from "./ComposerBanner";
import { T } from "gt-react";
import { Button } from "../ui/button";

export function QueuedEditRecoveryBanner(props: {
  busy: boolean;
  onRecover: () => void;
  onDiscard: () => void;
}) {
  return (
    <ComposerBanner.Root role="status">
      <ComposerBanner.Row>
        <ComposerBanner.Content>
          <T>This run left the queue. Your unsaved edit stays open until recovery is saved.</T>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onRecover}>
            <T>Save recovery</T>
          </Button>
          <Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onDiscard}>
            <T>Discard edit</T>
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}
