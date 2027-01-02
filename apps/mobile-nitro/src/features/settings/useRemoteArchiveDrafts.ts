import {
  forgetSavedTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  withSentTexts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useLayoutEffect, useRef, useState } from "react";

export type RemoteArchiveTextKey =
  | "remoteArchiveUrl"
  | "remoteArchiveDirectory"
  | "remoteArchiveUsername"
  | "remoteArchiveHostKeyFingerprint"
  | "remoteArchivePassword";

/** Remote archive fields, saved from the header or on leaving the page. */
export function useRemoteArchiveDrafts(props: {
  readonly targetsKey: string;
  readonly saved: Readonly<Record<RemoteArchiveTextKey, string>>;
  readonly write: (patch: ServerSettingsPatch) => Promise<boolean>;
}) {
  const { targetsKey, saved, write } = props;
  const [drafts, setDrafts] = useState<SettingsTextDrafts<RemoteArchiveTextKey> | null>(null);
  const [secretRevision, setSecretRevision] = useState(0);
  const [landed, setLanded] = useState<{
    readonly drafts: SettingsTextDrafts<RemoteArchiveTextKey> | null;
    readonly patch: Partial<Record<Exclude<RemoteArchiveTextKey, "remoteArchivePassword">, string>>;
  } | null>(null);
  const draftsRef = useRef(drafts);
  useLayoutEffect(() => {
    draftsRef.current = drafts;
  });
  // The typed text stays until the server reports it back, so the field never shows the old value.
  if (
    landed !== null &&
    Object.entries(landed.patch).every(([key, text]) => saved[key as keyof typeof saved] === text)
  ) {
    setLanded(null);
    setDrafts((current) => forgetSavedTextDrafts(current, landed.drafts, landed.patch));
  }
  const { typed, patch } = readSettingsTextDrafts(drafts, targetsKey, saved);
  const changed = Object.keys(patch).length > 0;
  return {
    changed,
    save: () => {
      if (!changed || drafts === null) return;
      const sent = withSentTexts(drafts, patch);
      setDrafts(sent);
      const { remoteArchivePassword: password, ...textPatch } = patch;
      void write(patch).then((done) => {
        if (!done) return;
        if (Object.keys(textPatch).length > 0) setLanded({ drafts: sent, patch: textPatch });
        if (password === undefined) return;
        const current = draftsRef.current;
        if (
          current?.targetsKey !== sent.targetsKey ||
          current.texts.remoteArchivePassword !== sent.texts.remoteArchivePassword
        ) {
          return;
        }
        setDrafts((latest) => forgetSavedTextDrafts(latest, sent, { remoteArchivePassword: "" }));
        setSecretRevision((revision) => revision + 1);
      });
    },
    field: (key: RemoteArchiveTextKey) => ({
      fieldKey: `${targetsKey}:${key === "remoteArchivePassword" ? secretRevision : 0}:${JSON.stringify(saved[key])}`,
      text: typed(key) ?? saved[key] ?? "",
      setText: (text: string) =>
        setDrafts((current) =>
          withSettingsTextDraft(current, targetsKey, key, { text, over: saved[key] }),
        ),
    }),
  };
}
