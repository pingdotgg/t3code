import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CabriCodeHandoff } from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { deleteHandoff, handoffsAtom, setHandoffStatus } from "../../cloud/cabricodeMultiplayer.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow } from "../settings/controls.tsx";
import { MatrixListRow } from "../settings/EnvironmentMatrix.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

const ACTION_IMAGES: Record<HandoffAction, string> = {
  acknowledge: "eye",
  resolve: "checkmark.circle",
  reopen: "arrow.uturn.backward",
  delete: "trash",
};

/** apps/mobile's CabriCodeHandoffsSheet: what teammates asked this person to look at. */
export function CabriCodeHandoffsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const [view, setView] = useState<HandoffView>("inbox");
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
        <SegmentedControl
          key="views"
          options={HANDOFF_VIEWS.map((option) => ({ value: option.view, label: m(option.label) }))}
          selected={view}
          onSelect={setView}
        />
        <HandoffList key={view} view={view} />
      </ScrollPage>
    </View>
  );
}

function HandoffList({ view }: { readonly view: HandoffView }) {
  const m = useMessages();
  const result = useAtomValue(handoffsAtom(view));
  const reload = useAtomRefresh(handoffsAtom(view));
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const loaded = AsyncResult.getOrElse(result, () => null);
  return (
    <GroupedSection
      separated
      {...(loaded?.truncated ? { footer: m(msg("Only the newest are shown.")) } : {})}
    >
      {!signedIn ? (
        <MatrixListRow
          key="signed-out"
          dimmed
          title={m(msg("Sign in to CabriCode Cloud to see handoffs."))}
        />
      ) : AsyncResult.isFailure(result) && !result.waiting ? (
        <ActionRow
          key="failed"
          icon="arrow.clockwise"
          title={m(msg("Try again"))}
          problem={m(msg("Could not load handoffs."))}
          onPress={reload}
        />
      ) : loaded === null ? (
        <MatrixListRow key="loading" dimmed title={m(msg("Loading…"))} />
      ) : loaded.items.length === 0 ? (
        <MatrixListRow key="empty" dimmed title={m(HANDOFFS_EMPTY[view])} />
      ) : (
        loaded.items.map((handoff) => <HandoffRow key={handoff.id} handoff={handoff} />)
      )}
    </GroupedSection>
  );
}

function HandoffRow({ handoff }: { readonly handoff: CabriCodeHandoff }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation();
  const now = useNowMinuteMs();
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const known = useAtomValue(environmentServerConfigsAtom).has(handoff.environmentId);
  const [busy, setBusy] = useState(false);
  const facts = handoffFacts(handoff, accountId, now, m);

  const run = async (action: HandoffAction) => {
    setBusy(true);
    const result =
      action === "delete"
        ? await runAtomCommand(appAtomRegistry, deleteHandoff, handoff, { reportFailure: false })
        : await runAtomCommand(
            appAtomRegistry,
            setHandoffStatus,
            { handoff, status: HANDOFF_ACTION_STATUS[action] },
            { reportFailure: false },
          );
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void showAlert(
        mNow(msg("Could not update the handoff")),
        sharedThreadErrorMessage(squashAtomCommandFailure(result), mNow),
      );
    }
  };
  const item = (id: string, title: string, systemImage: string, disabled = false) => ({
    id,
    title,
    systemImage,
    group: "",
    on: false,
    disabled,
  });
  return (
    <MatrixListRow
      leading={
        <Icon
          name={handoff.status === "resolved" ? "checkmark.circle" : "tray"}
          size={22}
          color={theme.iconMuted}
        />
      }
      title={handoff.title}
      note={{
        tone: "muted",
        text: handoff.note === "" ? facts : `${facts}\n${handoff.note}`,
      }}
      disabled={busy}
      menu={{
        items: [
          known
            ? item("open", m(msg("Open thread")), "bubble.left.and.bubble.right")
            : item(
                "open",
                m(msg("Connect to its environment to open the thread.")),
                "bubble.left.and.bubble.right",
                true,
              ),
          ...handoffActions(handoff, accountId).map((action) =>
            item(action, m(HANDOFF_ACTION_LABELS[action]), ACTION_IMAGES[action]),
          ),
        ],
        onSelect: (id) => {
          if (id === "open") {
            navigation.goBack();
            openAppLink({
              kind: "thread",
              environmentId: handoff.environmentId,
              threadId: handoff.threadId,
            });
          } else void run(id as HandoffAction);
        },
      }}
    />
  );
}
