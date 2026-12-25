import { useGT, T } from "gt-react-native";
import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  runAtomCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";
import { SpacePageShareError } from "@t2code/contracts/spacePageShare";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useState } from "react";
import { Platform, Share } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useServerConfigs } from "../../state/entities";
import { spacesEnvironment } from "../../state/spaces";
import { useAtomCommand } from "../../state/use-atom-command";
import { pageShareErrorMessage } from "./pageShareCopy";

const pageShareRead = Atom.family(
  (target: { readonly environmentId: EnvironmentId; readonly pageId: SpacePageId }) =>
    Atom.make((get) => {
      void runAtomCommand(get.registry, spacesEnvironment.getPageShare, {
        environmentId: target.environmentId,
        input: { pageId: target.pageId },
      });
    }),
);
const pageShareReadIdle = Atom.make<void>(undefined);

/** Share controls for an open page; a page's link covers it and its sub-pages. */
export function SpacesPageShareControls(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly disabled: boolean;
}) {
  const gt = useGT();

  const { environmentId, pageId } = props;
  const registry = useContext(RegistryContext);
  const enabled = useServerConfigs().get(environmentId)?.settings.spacesPageSharingEnabled === true;
  const canRead = useAtomValue(spacesEnvironment.getPageShare.permissionAtom(environmentId));
  const canCreate = useAtomValue(spacesEnvironment.createPageShare.permissionAtom(environmentId));
  const canStop = useAtomValue(spacesEnvironment.stopPageShare.permissionAtom(environmentId));
  const link = useAtomValue(spacesEnvironment.pageShare(environmentId, pageId));
  const createShare = useAtomCommand(spacesEnvironment.createPageShare, { reportFailure: false });
  const stopShare = useAtomCommand(spacesEnvironment.stopPageShare, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [openedAt] = useState(Date.now);
  useAtomMount(enabled && canRead ? pageShareRead({ environmentId, pageId }) : pageShareReadIdle);

  const shareUrl = (url: string) =>
    void Share.share(Platform.OS === "ios" ? { url } : { message: url }).catch(() => {});
  const request = async (action: "create" | "stop") => {
    setBusy(true);
    const input = { environmentId, input: { pageId } };
    const result = await (action === "create" ? createShare(input) : stopShare(input));
    setBusy(false);
    if (result._tag === "Success") {
      if (action === "create") {
        const created = registry.get(spacesEnvironment.pageShare(environmentId, pageId));
        if (created) shareUrl(created.url);
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      action === "create" ? gt`Could not create link` : gt`Could not stop sharing`,
      pageShareErrorMessage(squashAtomCommandFailure(result)),
    );
  };
  const create = () => {
    if (!enabled) {
      Dialog.alert(
        gt`Page links are off`,
        pageShareErrorMessage(new SpacePageShareError({ reason: "disabled" })),
      );
      return;
    }
    void request("create");
  };
  const unavailable = props.disabled || busy;
  const active = link && Date.parse(link.share.expiresAt) > openedAt;
  if (!enabled && !canCreate) return null;

  return active ? (
    <>
      <Text className="w-full text-sm text-foreground-muted">
        <T>Shared. Anyone with the link can read this page and its sub-pages.</T>
      </Text>
      <ControlPill
        variant="pill"
        label={gt`Copy link`}
        disabled={busy}
        onPress={() => copyTextWithHaptic(link.url, { target: "page link" })}
      />
      <ControlPill
        variant="pill"
        label={gt`Share link`}
        disabled={busy}
        onPress={() => shareUrl(link.url)}
      />
      <ControlPill
        variant="pill"
        label={gt`Create new link`}
        disabled={unavailable || !canCreate}
        onPress={() =>
          Dialog.confirm({
            title: gt`Create a new link?`,
            message: gt`The current link stops working.`,
            confirmText: gt`Create new link`,
            onConfirm: create,
          })
        }
      />
      <ControlPill
        variant="pill"
        label={gt`Stop sharing`}
        disabled={unavailable || !canStop}
        onPress={() =>
          Dialog.confirm({
            title: gt`Stop sharing?`,
            message: gt`The link stops working for everyone.`,
            confirmText: gt`Stop sharing`,
            destructive: true,
            onConfirm: () => void request("stop"),
          })
        }
      />
    </>
  ) : (
    <ControlPill
      variant="pill"
      label={gt`Share`}
      disabled={unavailable || !canCreate}
      onPress={create}
    />
  );
}
