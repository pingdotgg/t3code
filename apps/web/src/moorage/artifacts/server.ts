import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentStartingAtom } from "~/components/workflows/useWorkflowEnvironmentIds";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { expectsPrimaryEnvironment } from "~/state/shell";
import { keepsArtifactsAtom } from "./data";

interface Server {
  readonly id: EnvironmentId;
  readonly label: string;
}

/** The one server whose artifacts the page shows, or why there is none to show. */
export type PageServer =
  | { readonly state: "starting" | "none" }
  /** `connected` is false while it is away: what was read of it stays on screen. */
  | { readonly state: "ready"; readonly server: Server; readonly connected: boolean }
  | { readonly state: "away" | "keeps-none"; readonly server: Server };

export interface PageServers {
  readonly page: PageServer;
  /** The servers to choose from. */
  readonly choices: ReadonlyArray<Server>;
  /** The one an address without a server means. */
  readonly usual: EnvironmentId | null;
}

const serversAtom = Atom.make((get): ReadonlyArray<Server> =>
  [...get(environmentPresentations.presentationsAtom)].map(([id, { entry }]) => ({
    id,
    label: entry.target.label,
  })),
);

const pageServersAtom = Atom.family((asked: string) =>
  Atom.make((get): PageServers => {
    const servers = get(serversAtom);
    const primary = get(primaryEnvironmentIdAtom);
    // What a server can do is known while it is away too, so a restart does not close the page.
    const choices = servers.filter(({ id }) => get(keepsArtifactsAtom(id)) === true);
    const usual = (choices.find(({ id }) => id === primary) ?? choices[0])?.id ?? null;
    const of = (page: PageServer): PageServers => ({ page, choices, usual });
    const isConnected = (id: EnvironmentId) =>
      get(environmentPresentations.connectionPhaseAtom(id)) === "connected";

    const wanted = asked === "" ? usual : EnvironmentId.make(asked);
    const ready = choices.find(({ id }) => id === wanted);
    if (ready) return of({ state: "ready", server: ready, connected: isConnected(ready.id) });

    const catalog = get(environmentCatalog.catalogValueAtom);
    const starting =
      !catalog.isReady ||
      (asked === "" && expectsPrimaryEnvironment() && primary === null) ||
      (wanted === null
        ? Array.from(enabledEnvironmentIds(catalog)).some((id) => get(environmentStartingAtom(id)))
        : get(environmentStartingAtom(wanted)));
    if (starting) return of({ state: "starting" });

    const other =
      wanted === null
        ? (servers.find(({ id }) => id === primary) ??
          servers.find(({ id }) => isConnected(id)) ??
          servers[0])
        : { id: wanted, label: servers.find(({ id }) => id === wanted)?.label ?? wanted };
    if (other === undefined) return of({ state: "none" });
    return of({
      state: get(keepsArtifactsAtom(other.id)) === false ? "keeps-none" : "away",
      server: other,
    });
  }),
);

/** What an address names a server by: nothing for the usual one. */
export const serverInAddress = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(pageServersAtom("")).usual === environmentId ? undefined : environmentId;

/** `asked` is the server the address names. */
export const usePageServers = (asked: string | undefined) =>
  useAtomValue(pageServersAtom(asked ?? ""));
