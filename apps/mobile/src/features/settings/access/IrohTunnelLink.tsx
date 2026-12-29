import {
  type AccessSettingsEnvironment,
  irohTunnelAddress,
  irohTunnelEnvironments,
} from "@t3tools/client-runtime/access-settings";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  createdPairingLinkEnded,
  delegatableScopes,
  pairingScopePreset,
  resolveDirectPairingUrl,
} from "@t3tools/client-runtime/environment-access";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { rereadAuthAccess } from "@t3tools/client-runtime/state/auth";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AuthAccessSnapshot } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, ScrollView, Share, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListSection } from "../../../components/ui/ListSection";
import { Sheet } from "../../../components/ui/Sheet";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { useEnvironmentAccess } from "./useEnvironmentAccess";

interface MintedLink {
  readonly id: string;
  readonly url: string;
  readonly expiresAt: string;
  readonly staleSnapshot: AuthAccessSnapshot | null;
}

/** "Show link" under the Iroh tunnel switch, for each machine here whose tunnel is on. */
export function IrohTunnelLinks({
  settings,
}: {
  readonly settings: ReadonlyArray<AccessSettingsEnvironment>;
}) {
  const ready = irohTunnelEnvironments(settings);
  return ready.map((entry) => (
    <IrohTunnelLink key={entry.environment.environmentId} entry={entry} named={ready.length > 1} />
  ));
}

function IrohTunnelLink({
  entry,
  named,
}: {
  readonly entry: AccessSettingsEnvironment;
  readonly named: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, label } = entry.environment;
  const { session, canRead, snapshot } = useEnvironmentAccess(environmentId);
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState<MintedLink | null>(null);
  const [minting, setMinting] = useState(false);
  // Closing or asking again drops the answer of an earlier request.
  const latestMint = useRef(0);
  const nowMs = toServerClock(environmentId, useVisibleSecondClock(open && link !== null));
  const ended = link !== null && createdPairingLinkEnded(link, snapshot, nowMs);

  // A link is minted each time it is shown, so what is pasted has its whole lifetime left.
  const mint = async () => {
    const scopes = pairingScopePreset("standard", delegatableScopes(session));
    if (!scopes.every((scope) => readEnvironmentScope(environmentId, scope))) return;
    const current = ++latestMint.current;
    setMinting(true);
    const result = await createPairingCredential({
      environmentId,
      input: { label: messages(msg("Iroh tunnel")), scopes },
    });
    if (latestMint.current !== current) return;
    setMinting(false);
    if (result._tag === "Success") {
      setLink({
        id: result.value.id,
        url: resolveDirectPairingUrl(irohTunnelAddress(entry.config)!, result.value.credential),
        expiresAt: DateTime.formatIso(result.value.expiresAt),
        staleSnapshot: canRead
          ? rereadAuthAccess(
              appAtomRegistry,
              authEnvironment.accessChanges({ environmentId, input: null }),
            )
          : null,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not create the iroh tunnel link`,
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`The environment request failed.`,
        [
          { text: gt`Close`, style: "cancel" },
          { text: gt`Try again`, onPress: () => void mint() },
        ],
      );
    }
  };
  const show = () => {
    setLink(null);
    setOpen(true);
    void mint();
  };

  return (
    <>
      <ListActionRow
        icon="link"
        label={gt`Show link`}
        {...(named ? { detail: label } : {})}
        onPress={show}
      />
      {open ? (
        <IrohTunnelLinkSheet
          label={label}
          link={ended ? null : link}
          ended={ended}
          minting={minting}
          nowMs={nowMs}
          onNewLink={() => void mint()}
          onClose={() => {
            latestMint.current += 1;
            setMinting(false);
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

function IrohTunnelLinkSheet(props: {
  readonly label: string;
  readonly link: MintedLink | null;
  readonly ended: boolean;
  readonly minting: boolean;
  readonly nowMs: number;
  readonly onNewLink: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [closed, setClosed] = useState(false);
  const { link, minting } = props;
  return (
    <Sheet title={gt`Iroh tunnel`} open={!closed} onClose={props.onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        <Text textRole="body" className="text-foreground-muted">
          {gt`On the other machine, open T3 Code, choose Add environment, and paste this link.`}
        </Text>
        {minting ? (
          <View className="flex-row items-center gap-2">
            <AppActivityIndicator />
            <Text className="text-foreground-muted">{gt`Creating the link…`}</Text>
          </View>
        ) : props.ended ? (
          <Text className="text-foreground-muted">
            {gt`This pairing link has been used, revoked, or has expired.`}
          </Text>
        ) : link === null ? null : (
          <View className="gap-1">
            <Text textRole="footnote" className="font-t3-medium">
              {props.label}
            </Text>
            <Text selectable className="font-mono text-xs text-foreground">
              {link.url}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {formatExpiresInLabel(link.expiresAt, props.nowMs, messages)}
            </Text>
          </View>
        )}
        <ListSection separated>
          {link === null ? null : (
            <ListActionRow
              icon="doc.on.doc"
              label={gt`Copy link`}
              onPress={() => copyTextWithHaptic(link.url, { target: "iroh tunnel link" })}
            />
          )}
          {link === null ? null : (
            <ListActionRow
              icon="square.and.arrow.up"
              label={gt({ context: "verb, opens the system share sheet" })`Share link`}
              onPress={() => {
                // Android ignores `url`. The rejection is dropped: it could repeat the link.
                const shared = Platform.OS === "ios" ? { url: link.url } : { message: link.url };
                Share.share(shared).catch(() => undefined);
              }}
            />
          )}
          <ListActionRow
            icon="arrow.clockwise"
            label={gt`New link`}
            loading={props.minting}
            onPress={props.onNewLink}
          />
          <ListActionRow icon="checkmark" label={gt`Done`} onPress={() => setClosed(true)} />
        </ListSection>
      </ScrollView>
    </Sheet>
  );
}
