import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  HANDOFF_ACTION_LABELS,
  HANDOFF_ACTION_STATUS,
  HANDOFF_VIEWS,
  type HandoffAction,
  handoffActions,
  handoffFacts,
  HANDOFFS_EMPTY,
  type HandoffView,
} from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CabriCodeHandoff } from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useNowMinuteMs } from "../../lib/clock";
import { useServerConfigs } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { deleteHandoff, handoffsAtom, setHandoffStatus } from "../cloud/cabricodeMultiplayer";
import { useReturnToThread } from "./thread-inspector-navigation";

const ACTION_IMAGES: Record<HandoffAction, string> = {
  acknowledge: "eye",
  resolve: "checkmark.circle",
  reopen: "arrow.uturn.backward",
  delete: "trash",
};

/** Conversations that teammates asked this person to look at, and the ones they handed off. */
export function CabriCodeHandoffsSheet() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const [view, setView] = useState<HandoffView>("inbox");
  const title = gt`Handoffs`;
  const close = () => navigation.goBack();
  const body = (
    <ScreenScrollView contentContainerClassName="gap-5 px-5 pb-8 pt-4">
      <SegmentedControl
        options={HANDOFF_VIEWS.map((option) => ({ value: option.view, label: m(option.label) }))}
        selected={view}
        onSelect={setView}
      />
      <HandoffList view={view} />
    </ScreenScrollView>
  );
  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={title} onClose={close} />
        {body}
      </View>
    );
  }
  return (
    <View collapsable={false} className="flex-1 bg-header">
      <AppBar sheet title={title} hideBottomBorder onBack={close} />
      <ScreenContent>{body}</ScreenContent>
    </View>
  );
}

function HandoffList({ view }: { readonly view: HandoffView }) {
  const gt = useGT();
  const m = useMessages();
  const result = useAtomValue(handoffsAtom(view));
  const reload = useAtomRefresh(handoffsAtom(view));
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const loaded = AsyncResult.getOrElse(result, () => null);
  return (
    <ListSection separated footer={loaded?.truncated ? gt`Only the newest are shown.` : undefined}>
      {!signedIn ? (
        <ListRowLayout label={gt`Sign in to CabriCode Cloud to see handoffs.`} disabled />
      ) : AsyncResult.isFailure(result) && !result.waiting ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Try again`}
          description={gt`Could not load handoffs.`}
          onPress={reload}
        />
      ) : loaded === null ? (
        <ListRowLayout label={gt`Loading…`} disabled />
      ) : loaded.items.length === 0 ? (
        <ListRowLayout label={m(HANDOFFS_EMPTY[view])} disabled />
      ) : (
        loaded.items.map((handoff) => <HandoffRow key={handoff.id} handoff={handoff} />)
      )}
    </ListSection>
  );
}

function HandoffRow({ handoff }: { readonly handoff: CabriCodeHandoff }) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const openThread = useReturnToThread();
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const known = useServerConfigs().has(handoff.environmentId);
  const setStatus = useAtomCommand(setHandoffStatus, { reportFailure: false });
  const remove = useAtomCommand(deleteHandoff, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const facts = handoffFacts(handoff, accountId, now, m);

  const run = async (action: HandoffAction) => {
    setBusy(true);
    const result =
      action === "delete"
        ? await remove(handoff)
        : await setStatus({ handoff, status: HANDOFF_ACTION_STATUS[action] });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update the handoff`,
        sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
      );
    }
  };

  return (
    <Menu
      title={handoff.title}
      actions={[
        known
          ? { id: "open", title: gt`Open thread`, image: "bubble.left.and.bubble.right" }
          : {
              id: "open",
              title: gt`Connect to its environment to open the thread.`,
              attributes: { disabled: true },
            },
        ...handoffActions(handoff, accountId).map((action) => ({
          id: action,
          title: m(HANDOFF_ACTION_LABELS[action]),
          image: ACTION_IMAGES[action],
          ...(action === "delete" ? { attributes: { destructive: true } } : {}),
        })),
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "open") openThread(handoff);
        else void run(nativeEvent.event as HandoffAction);
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[handoff.title, facts, handoff.note].filter(Boolean).join(", ")}
        disabled={busy}
        className="active:opacity-60"
      >
        <ListRowLayout
          icon={handoff.status === "resolved" ? "checkmark.circle" : "bubble.left.and.bubble.right"}
          label={handoff.title}
          description={facts}
          disabled={busy}
          meta={
            handoff.note === "" ? undefined : (
              <Text className="text-sm text-foreground">{handoff.note}</Text>
            )
          }
        />
      </Pressable>
    </Menu>
  );
}
