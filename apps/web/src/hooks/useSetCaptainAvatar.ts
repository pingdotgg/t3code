import { prepareCaptainAvatar } from "@t3tools/client-runtime/state/captain";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { CAPTAIN_AVATAR_MIME_TYPES, readCaptainAvatar } from "../lib/imageCompression";
import { useOwnerWindow } from "../lib/ownerWindow";
import { readEnvironmentSupportsCaptainAvatars } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";

const canEdit = (environmentId: EnvironmentId) =>
  readEnvironmentSupportsCaptainAvatars(environmentId) &&
  readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

export function useSetCaptainAvatar() {
  const gt = useGT();
  const m = useMessages();
  const owner = useOwnerWindow();
  const setAvatar = useAtomCommand(threadEnvironment.setCaptainAvatar, { reportFailure: false });
  const save = async (ref: ScopedThreadRef, file: File | null) => {
    const avatar = await prepareCaptainAvatar(
      ref,
      file ? () => readCaptainAvatar(file).catch(() => null) : null,
      canEdit,
    );
    if (avatar === undefined) return;
    if (file && !avatar) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Choose a PNG, JPEG or WebP image up to 50 MB.`,
        }),
      );
      return;
    }
    const result = await setAvatar({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, avatar },
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not update the captain avatar`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      }),
    );
  };
  return (ref: ScopedThreadRef, action: "set-captain-avatar" | "clear-captain-avatar") => {
    if (!canEdit(ref.environmentId)) return;
    if (action === "clear-captain-avatar") {
      void save(ref, null);
      return;
    }
    const input = owner.document.createElement("input");
    input.type = "file";
    input.accept = CAPTAIN_AVATAR_MIME_TYPES.join(",");
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) void save(ref, file);
    };
    input.click();
  };
}
