import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { toastManager } from "~/components/ui/toast";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { randomUUID } from "~/lib/utils";
import { useClientSettings } from "./useSettings";

const syncSource = Atom.family((id: EnvironmentId | null) =>
  Atom.make((get) => (id ? get(environmentPresentations.presentationAtom(id)) : null)),
);
type Changes = NonNullable<ServerSettingsPatch["changeQuoteBookmarks"]>;

export function useQuoteBookmarkSync() {
  const gt = useGT();
  const environmentId = useClientSettings((settings) => settings.quoteBookmarkSyncEnvironmentId);
  const source = syncSource(environmentId);
  const bookmarks = useAtomValue(
    source,
    (env) => env?.serverConfig?.settings.quoteBookmarks ?? null,
  );
  const label = useAtomValue(source, (env) => env?.entry.target.label);
  const connected = useAtomValue(source, (env) => env?.connection.phase === "connected");
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canEdit = !environmentId || (writable && connected && bookmarks !== null);
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const write = async (target: EnvironmentId, changes: Changes) => {
    // A legacy bookmark acquires an ID on its first edit. Never generate IDs while reading settings.
    const patch: Changes = changes.map((change) => {
      if ("move" in change || !change.next || change.next.id) return change;
      return { ...change, next: { ...change.next, id: change.previous?.id ?? randomUUID() } };
    });
    const result = await save({
      environmentId: target,
      input: { patch: { changeQuoteBookmarks: patch } },
    });
    const saved = result._tag === "Success" ? result.value.quoteBookmarks : null;
    const applied =
      saved &&
      patch.every((change) => {
        if ("move" in change) {
          const from = saved.findIndex((item) =>
            change.moveId ? item.id === change.moveId : !item.id && item.text === change.move,
          );
          const to = saved.findIndex((item) =>
            change.overId ? item.id === change.overId : !item.id && item.text === change.over,
          );
          return from >= 0 && to >= 0 && Math.abs(from - to) === 1;
        }
        const { previous, next } = change;
        if (!next)
          return (
            !previous ||
            !saved.some((item) =>
              previous.id ? item.id === previous.id : !item.id && item.text === previous.text,
            )
          );
        return saved.some(
          (item) =>
            (item.id === next.id || (!item.id && !previous?.id)) &&
            item.text === next.text &&
            item.symbol === next.symbol,
        );
      });
    if (!applied) {
      toastManager.add({
        type: "error",
        title: gt`Could not sync quote bookmarks`,
        description:
          result._tag === "Success" && saved
            ? gt`Check for conflicting edits or remove some bookmarks and try again.`
            : gt`Check the connection, settings permission and server version.`,
      });
      return false;
    }
    return true;
  };

  return { environmentId, bookmarks, canEdit, write, label };
}
