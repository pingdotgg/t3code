import { useAtomValue } from "@effect/atom-react";
import {
  type LinkDraft,
  peerLinkStatusText,
  renewLinkDraft,
} from "@t3tools/client-runtime/link-form";
import { linkedEnvironmentsUnavailable } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { linkDraftAtom } from "../../state/linkDraft.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { alert, confirm, showAlert } from "../../ui/uikit.ts";
import { accessLabel } from "../thread/LinkRequestCard.tsx";
import { Note, SettingsPage } from "./controls.tsx";
import { ProblemRow } from "./ProblemRow.tsx";

interface SectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

/** The machines an environment's agents can work on, with what each link needs. */
export function LinkedEnvironmentsScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["LinkedEnvironments"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const unavailable = linkedEnvironmentsUnavailable(
    {
      saved: presentation !== null,
      connected: presentation?.connection.phase === "connected",
      canRead,
      config,
    },
    m,
  );
  if (presentation === null || unavailable !== null) {
    return (
      <SettingsPage>
        <Note>{unavailable ?? ""}</Note>
      </SettingsPage>
    );
  }
  return (
    <LinkedEnvironments
      environmentId={environmentId}
      environmentLabel={presentation.entry.target.label}
    />
  );
}

const startOfMinute = (nowMs: number) => nowMs - (nowMs % 60_000);

function LinkedEnvironments({ environmentId, environmentLabel }: SectionProps) {
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const listAtom = peerLinkEnvironment.list({ environmentId, input: {} });
  const result = useAtomValue(listAtom);
  const links = AsyncResult.getOrElse(result, () => null)?.links ?? null;
  const known = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(environmentId));
  const [forgetting, setForgetting] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const now = DateTime.makeUnsafe(useSecondClock(true, startOfMinute));
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const shown = focused && foreground;
  // Links change outside this client and are not pushed, so showing the page asks again.
  useEffect(() => {
    if (shown && !appAtomRegistry.get(listAtom).waiting) appAtomRegistry.refresh(listAtom);
  }, [shown, listAtom]);

  const openForm = (draft: LinkDraft | null) => {
    if (draft !== null) appAtomRegistry.set(linkDraftAtom(environmentId), draft);
    // Connect hosts are listed only once something asked for them, so ask on open.
    const discovery = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
    if (discovery.environments.size === 0 && !discovery.refreshing) {
      void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
        reportFailure: false,
      });
    }
    navigation.push("LinkEnvironment", { environmentId });
  };
  const forget = async (link: PeerLinkSummary) => {
    const confirmed = await confirm({
      title: m(msg`Forget ${{ label: link.label }}?`),
      message: m(msg`Agents on ${{ environment: environmentLabel }} stop working there.`),
      confirmText: m(msg("Forget")),
      destructive: true,
    });
    if (!confirmed) return;
    setForgetting((ids) => new Set(ids).add(link.environmentId));
    const unlinked = await runAtomCommand(
      appAtomRegistry,
      peerLinkEnvironment.unlink,
      { environmentId, input: { environmentId: link.environmentId } },
      { reportFailure: false },
    );
    setForgetting((ids) => new Set([...ids].filter((id) => id !== link.environmentId)));
    if (unlinked._tag === "Success") {
      if (unlinked.value.removed && unlinked.value.endedThere !== true) {
        alert(
          mNow(msg`${{ label: link.label }} did not answer`),
          mNow(
            msg`Revoke "T3 Code · …" in ${{ label: link.label }}'s Sharing & access to end the session there too.`,
          ),
        );
      }
    } else if (!isAtomCommandInterrupted(unlinked)) {
      alert(mNow(msg("Could not forget the link")), atomCommandFailureMessage(unlinked, mNow));
    }
  };
  const open = async (link: PeerLinkSummary, status: string) => {
    const actions = [
      ...(canLink
        ? [
            {
              title: m(msg("Link again")),
              run: () => openForm(renewLinkDraft(link, known.has(link.environmentId))),
            },
          ]
        : []),
      ...(canUnlink
        ? [{ title: m(msg("Forget")), style: "destructive" as const, run: () => void forget(link) }]
        : []),
    ];
    const choice = await showAlert(
      link.label,
      [`${accessLabel(link.access, m)} · ${status}`, ...link.urls].join("\n"),
      [{ title: m(msg("Close")), style: "cancel" }, ...actions],
    );
    actions[choice - 1]?.run();
  };

  const rows = [
    ...(canLink
      ? [
          <GroupedRow
            key="link"
            icon="plus"
            title={m(msg("Link an environment"))}
            chevron
            onPress={() => openForm(null)}
          />,
        ]
      : []),
    ...(result._tag === "Failure"
      ? [
          <ProblemRow
            key="problem"
            title={m(msg("Could not load linked environments"))}
            reason={atomCommandFailureMessage(result, m)}
          />,
        ]
      : links === null
        ? [<GroupedRow key="loading" title={m(msg("Loading linked environments…"))} disabled />]
        : []),
    ...(links ?? []).map((link) => (
      <LinkRow
        key={link.environmentId}
        link={link}
        now={now}
        disabled={forgetting.has(link.environmentId)}
        onOpen={open}
      />
    )),
  ];
  // One List cell per row: a machine that links to its short-lived VMs has thousands of links,
  // and Android aborts the app when they all have views.
  return (
    <SettingsPage lazy gap={0}>
      {rows.map((row, index) => (
        <CardRow key={row.key} first={index === 0} last={index === rows.length - 1}>
          {row}
        </CardRow>
      ))}
      <Text
        key="footer"
        fontSize={size("footnote")}
        color={theme.muted}
        numberOfLines={0}
        layout={{ paddingTop: rem(0.5), paddingLeft: rem(1), paddingRight: rem(1) }}
      >
        {m(msg`Agents on ${{ environment: environmentLabel }} can work with threads there.`)}
      </Text>
    </SettingsPage>
  );
}

function LinkRow(props: {
  readonly link: PeerLinkSummary;
  readonly now: DateTime.Utc;
  readonly disabled: boolean;
  readonly onOpen: (link: PeerLinkSummary, status: string) => Promise<void>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { link } = props;
  const health = peerLinkHealth(link, props.now);
  const status = peerLinkStatusText(health, m);
  const healthy =
    health.kind === "reachable" &&
    health.expiresInDays === null &&
    health.sessionWarning === undefined;
  return (
    <GroupedRow
      icon="link"
      title={link.label}
      subtitle={status}
      subtitleLines={1}
      {...(healthy ? {} : { subtitleColor: theme.danger })}
      disabled={props.disabled}
      chevron
      onPress={() => void props.onOpen(link, status)}
    />
  );
}

/** One row of a separated GroupedSection, as a list cell of its own. */
function CardRow(props: {
  readonly first: boolean;
  readonly last: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{ overflow: "hidden" }}
      style={{
        background: theme.groupedCard,
        cornerRadius: props.first || props.last ? (Platform.OS === "android" ? 28 : 24) : 0,
        maskedCorners: [
          ...(props.first ? (["topLeft", "topRight"] as const) : []),
          ...(props.last ? (["bottomLeft", "bottomRight"] as const) : []),
        ],
      }}
    >
      {props.first ? null : (
        <View layout={{ height: 1, marginLeft: 18 }} style={{ background: theme.separator }} />
      )}
      {props.children}
    </View>
  );
}
