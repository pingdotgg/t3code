import { useAtomValue } from "@effect/atom-react";
import { irohTunnelAddress } from "@t3tools/client-runtime/access-settings";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  createdPairingLinkEnded,
  delegatableScopes,
  pairingLinkUnavailableMessage,
  pairingScopePreset,
  resolveDirectPairingUrl,
} from "@t3tools/client-runtime/environment-access";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { rereadAuthAccess } from "@t3tools/client-runtime/state/auth";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AuthAccessSnapshot } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { authEnvironment } from "../../state/auth.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, copyText, shareUrl } from "../../ui/uikit.ts";
import { accessEnvironmentsAtom } from "./accessClients.ts";
import { ActionRow, Note } from "./controls.tsx";
import { useEnvironmentAccess } from "./environmentAccess.ts";

/**
 * A pairing link over the environment's iroh tunnel, minted each time this opens so what is
 * pasted has its whole lifetime left. The other machine pairs with it like any pairing link.
 */
export function IrohTunnelLinkScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation();
  const { environmentId } = useRoute().params as SettingsRoutes["IrohTunnelLink"];
  const access = useEnvironmentAccess(environmentId);
  const label = useAtomValue(accessEnvironmentsAtom).find(
    (candidate) => candidate.environmentId === environmentId,
  )?.label;
  const address = irohTunnelAddress(access.presentation?.serverConfig ?? null);
  const unavailable =
    pairingLinkUnavailableMessage(access, m) ??
    (address === null ? m(msg("Not available on this environment")) : null);
  const [link, setLink] = useState<{
    readonly id: string;
    readonly url: string;
    readonly expiresAt: string;
    readonly staleSnapshot: AuthAccessSnapshot | null;
  } | null>(null);
  const [minting, setMinting] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Counts the "New link" presses, which run the mint again.
  const [attempt, setAttempt] = useState(0);
  // Reads 0 while the sheet is covered, when nothing shows the time left.
  const clockMs = useSecondClock(useIsFocused());
  const ended =
    link !== null &&
    createdPairingLinkEnded(link, access.snapshot, toServerClock(environmentId, clockMs));
  const shown = unavailable === null && !ended ? link : null;

  // Only the scopes this session holds go on the link.
  const mint = useEffectEvent(async () => {
    if (link !== null || minting || address === null || unavailable !== null) return;
    const scopes = pairingScopePreset("standard", delegatableScopes(access.session));
    if (!scopes.every((scope) => readEnvironmentScope(environmentId, scope))) return;
    setMinting(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.createPairingCredential,
      { environmentId, input: { label: m(msg("Iroh tunnel")), scopes } },
      { reportFailure: false },
    );
    if (!mountedRef.current) return;
    setMinting(false);
    if (result._tag === "Success") {
      const { id, credential, expiresAt } = result.value;
      setLink({
        id,
        url: resolveDirectPairingUrl(address, credential),
        expiresAt: DateTime.formatIso(expiresAt),
        staleSnapshot: access.canRead
          ? rereadAuthAccess(
              appAtomRegistry,
              authEnvironment.accessChanges({ environmentId, input: null }),
            )
          : null,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      alert(
        mNow(msg("Could not create the iroh tunnel link")),
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("The action could not be completed. Try again.")),
      );
    }
  });
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Starting the mint publishes pending state, as a media load does.
    void mint();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Runs again when the address arrives, access changes, or the user asks for a new link.
  }, [attempt, address, unavailable]);

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.secondary} numberOfLines={0}>
        {m(msg("On the other machine, open T3 Code, choose Add environment, and paste this link."))}
      </Text>
      {shown === null ? (
        unavailable !== null ? (
          <Note>{unavailable}</Note>
        ) : minting ? (
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Creating the link…"))}
          </Text>
        ) : ended ? (
          <Note>{m(msg("This pairing link has been used, revoked, or has expired."))}</Note>
        ) : null
      ) : (
        <View layout={{ gap: 8 }}>
          {label === undefined ? null : (
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {label}
            </Text>
          )}
          {/* Read-only, so the text can be selected; a new link remounts the field. */}
          <TextInput
            key={shown.url}
            multiline
            defaultValue={shown.url}
            onBeforeTextChange={(edit) => edit.text}
            layout={{ minHeight: 72, padding: 14, borderWidth: 1 }}
            style={{
              background: theme.inputBackground,
              borderColor: theme.inputBorder,
              cornerRadius: 16,
            }}
          />
          <Text fontSize={12} color={theme.muted}>
            {clockMs === 0
              ? ""
              : formatExpiresInLabel(shown.expiresAt, toServerClock(environmentId, clockMs), m)}
          </Text>
        </View>
      )}
      <GroupedSection separated>
        {shown === null ? null : (
          <ActionRow
            icon="doc.on.doc"
            title={m(msg("Copy link"))}
            onPress={() => copyText(shown.url)}
          />
        )}
        {shown === null ? null : (
          <ActionRow
            icon="square.and.arrow.up"
            title={m(msg({ context: "verb, opens the system share sheet" })`Share link`)}
            onPress={() => shareUrl(shown.url)}
          />
        )}
        {unavailable === null ? (
          <ActionRow
            icon="plus"
            title={m(msg("New link"))}
            disabled={minting}
            onPress={() => {
              setLink(null);
              setAttempt(attempt + 1);
            }}
          />
        ) : null}
      </GroupedSection>
      <Button label={m(msg("Done"))} fullWidth onPress={() => navigation.goBack()} />
    </ScrollPage>
  );
}
