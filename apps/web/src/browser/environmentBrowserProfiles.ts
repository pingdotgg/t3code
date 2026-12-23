import { useAtomValue } from "@effect/atom-react";
import {
  resolveBrowserProfiles,
  type BrowserProfile,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { useClientSettings } from "~/hooks/useSettings";
import { previewEnvironment } from "~/state/preview";
import { environmentServerConfigsAtom } from "~/state/server";

import { previewRuntimeAtom } from "./previewRuntime";

const NO_PROFILES: ReadonlyArray<BrowserProfile> = [];
const noProfilesAtom = Atom.make(NO_PROFILES).pipe(Atom.withLabel("browser-profiles:none"));

/** The profiles every client of this environment reported, which its server tabs can use. */
const reportedProfilesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(environmentServerConfigsAtom).get(environmentId);
    if (!config?.environment.capabilities.browserProfiles) return NO_PROFILES;
    const reported = get(previewEnvironment.browserProfiles({ environmentId, input: {} }));
    return Option.getOrElse(AsyncResult.value(reported), () => NO_PROFILES);
  }).pipe(Atom.withLabel(`browser-profiles:reported:${environmentId}`)),
);

/** A desktop's own tabs keep their data on that desktop, so they get only its own profiles. */
const newTabProfilesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(previewRuntimeAtom(environmentId)) === "server"
      ? get(reportedProfilesAtom(environmentId))
      : NO_PROFILES,
  ).pipe(Atom.withLabel(`browser-profiles:new-tab:${environmentId}`)),
);

function useWithOwnProfiles(reported: ReadonlyArray<BrowserProfile>) {
  const own = useClientSettings((settings) => settings.browserProfiles);
  return resolveBrowserProfiles([...own, ...reported]);
}

/** Every profile a tab of this environment may run in, for naming it. */
export function useEnvironmentBrowserProfiles(environmentId: EnvironmentId) {
  return useWithOwnProfiles(useAtomValue(reportedProfilesAtom(environmentId)));
}

/** The profiles a new tab can open in; null where no tab can be opened. */
export function useNewTabBrowserProfiles(environmentId: EnvironmentId | null) {
  return useWithOwnProfiles(
    useAtomValue(environmentId === null ? noProfilesAtom : newTabProfilesAtom(environmentId)),
  );
}
