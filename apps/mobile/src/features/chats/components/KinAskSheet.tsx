import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, KinAskId, KinPersonId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { Sheet } from "../../../components/ui/Sheet";
import { appAtomRegistry } from "../../../state/atom-registry";
import { kinClient } from "../state/kinClient";
import { KIN_ASK_PHONE_COPY } from "../widgets/KinAskBlocks";
import { KinWidgetView } from "../widgets/KinWidgetView";
import { KinLoadFailed } from "./KinLoadFailed";

/**
 * An ask's whole card in a sheet, read by id from the host when the sheet opens and never kept
 * with the chat. A tap on it reads it again, since no chat's stream carries it here.
 */
export function KinAskSheet(props: {
  readonly askId: KinAskId;
  /** How the asking chat's line says the ask ended; a change reads the card again. */
  readonly ended?: string | null;
  readonly environmentId: EnvironmentId;
  readonly viewerPersonId: KinPersonId | null;
  readonly onOpenLink: (url: string) => void;
  readonly onClose: () => void;
  /** After a tap on the card, such as reading Waiting on you again. */
  readonly onTapped?: () => void;
}) {
  const read = kinClient.askCard({
    environmentId: props.environmentId,
    input:
      props.ended == null ? { askId: props.askId } : { askId: props.askId, ended: props.ended },
  });
  const result = useAtomValue(read);
  const card = Option.getOrNull(AsyncResult.value(result));
  const reread = () => appAtomRegistry.refresh(read);
  return (
    <Sheet title={KIN_ASK_PHONE_COPY.sheetTitle} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="px-4 pt-2 pb-10"
      >
        {card?.kind === "card" ? (
          <KinWidgetView
            widget={card.ask.widget}
            environmentId={props.environmentId}
            viewerPersonId={props.viewerPersonId}
            onOpenLink={props.onOpenLink}
            onTapped={() => {
              reread();
              props.onTapped?.();
            }}
          />
        ) : card?.kind === "line" ? (
          <Text textRole="footnote" className="px-1 py-4 text-foreground-muted">
            {KIN_ASK_PHONE_COPY.notYours}
          </Text>
        ) : AsyncResult.isFailure(result) ? (
          <KinLoadFailed title={KIN_ASK_PHONE_COPY.loadFailed} cause={result} onRetry={reread} />
        ) : (
          <View className="items-center py-8">
            <AppActivityIndicator />
          </View>
        )}
      </ScrollView>
    </Sheet>
  );
}
