import { mergeProps } from "@base-ui/react/merge-props";
import {
  ComposerExtensionSurface as PublicComposerExtensionSurface,
  createComposerController,
  type ComposerActionButtonProps,
  type ComposerSnapshot,
} from "@t3tools/plugin-api/ui";
import { useLayoutEffect, useState, type ReactNode } from "react";

import { getUiComposition, hasUiComposition } from "../../federation/uiComposition";
import { HostFeatureClientProvider } from "../../federation/featureClient";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ComposerControl } from "./ComposerControl";

export type ComposerExtensionOrigin = Pick<ComposerSnapshot, "environmentId" | "draftKey">;

type ComposerExtensionEdit = (
  origin: ComposerExtensionOrigin,
  text: string,
  mode: "append" | "replace",
) => boolean;

type ComposerExtensionSubmit = (origin: ComposerExtensionOrigin) => boolean;

export function useComposerExtensionSnapshot(input: Omit<ComposerSnapshot, "revision">) {
  // Plugins are installed before the first render. Stock clients skip the extra render per edit.
  const [snapshot, setSnapshot] = useState<ComposerSnapshot | null>(() =>
    hasUiComposition() ? Object.freeze({ ...input, revision: 0 }) : null,
  );
  if (!snapshot) return null;
  if (
    snapshot.environmentId !== input.environmentId ||
    snapshot.projectId !== input.projectId ||
    snapshot.threadId !== input.threadId ||
    snapshot.draftKey !== input.draftKey ||
    snapshot.text !== input.text ||
    snapshot.attachmentCount !== input.attachmentCount ||
    snapshot.canEdit !== input.canEdit ||
    snapshot.canSubmit !== input.canSubmit ||
    snapshot.disabledReason !== input.disabledReason ||
    snapshot.isRunning !== input.isRunning
  ) {
    const next = Object.freeze({
      ...input,
      revision:
        snapshot.environmentId === input.environmentId && snapshot.draftKey === input.draftKey
          ? snapshot.revision + 1
          : 0,
    });
    setSnapshot(next);
    return next;
  }
  return snapshot;
}

function createHostComposerController(
  snapshot: ComposerSnapshot,
  edit: ComposerExtensionEdit,
  submit: ComposerExtensionSubmit,
) {
  const origin = Object.freeze({
    environmentId: snapshot.environmentId,
    draftKey: snapshot.draftKey,
  });
  return createComposerController(snapshot, {
    appendText: (text) => edit(origin, text, "append"),
    replaceText: (text) => edit(origin, text, "replace"),
    requestSubmit: () => submit(origin),
  });
}

function ComposerExtensionActionButton(props: ComposerActionButtonProps) {
  const isMobileViewport = useMediaQuery("max-sm");
  return (
    <ComposerControl
      {...mergeProps<"button">(
        {
          onPointerDown: (event) => {
            // Disabling a pending action must not blur the editor and collapse its mobile footer.
            if (isMobileViewport && !event.defaultPrevented) event.preventDefault();
          },
        },
        props,
      )}
    />
  );
}

function reportComposerExtensionError(error: unknown, contributionId: string) {
  console.error("A composer extension failed to render.", { contributionId, error });
}

export function ComposerExtensionSurface({
  snapshot,
  onEdit,
  onSubmit,
  children,
}: {
  readonly snapshot: ComposerSnapshot;
  readonly onEdit: ComposerExtensionEdit;
  readonly onSubmit: ComposerExtensionSubmit;
  readonly children?: ReactNode;
}) {
  const edit = useStableCallback(onEdit);
  const submit = useStableCallback(onSubmit);
  const [owner] = useState(() => createHostComposerController(snapshot, edit, submit));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the external controller subscription lifetime, including Strict Mode reconnects
  useLayoutEffect(() => {
    owner.resume();
    return owner.dispose;
  }, [owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed host state to federated consumers without transferring draft ownership
  useLayoutEffect(() => owner.publish(snapshot), [owner, snapshot]);

  const registry = getUiComposition();
  const surface = (
    <PublicComposerExtensionSurface
      registry={registry}
      controller={owner.controller}
      ActionButton={ComposerExtensionActionButton}
      onError={reportComposerExtensionError}
    >
      {children}
    </PublicComposerExtensionSurface>
  );
  const { toolbar, decorators, replacement } = registry.getSnapshot();
  if (toolbar.length === 0 && decorators.length === 0 && replacement === null) return surface;
  return (
    <HostFeatureClientProvider
      key={JSON.stringify([
        snapshot.environmentId,
        snapshot.projectId,
        snapshot.threadId,
        snapshot.draftKey,
      ])}
      snapshot={snapshot}
    >
      {surface}
    </HostFeatureClientProvider>
  );
}
