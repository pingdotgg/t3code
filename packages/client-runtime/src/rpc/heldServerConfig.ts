import {
  type EnvironmentId,
  SERVER_CONFIG_SECTIONS,
  type ServerConfig,
  type ServerConfigSectionDigests,
  type ServerConfigStreamEvent,
  type ServerConfigSubscriptionEvent,
} from "@t3tools/contracts";

type Sections = Pick<ServerConfig, (typeof SERVER_CONFIG_SECTIONS)[number]>;

/**
 * Keeps the large config sections of each environment across its sessions, so a reconnect only
 * receives the ones that changed.
 */
export function makeHeldServerConfigs() {
  const held = new Map<
    EnvironmentId,
    { readonly digests: ServerConfigSectionDigests; readonly sections: Partial<Sections> }
  >();
  return {
    digests: (environmentId: EnvironmentId): ServerConfigSectionDigests =>
      held.get(environmentId)?.digests ?? {},
    /** Rebuilds the whole snapshot. Start one per subscription, when its digests are sent. */
    restore: (environmentId: EnvironmentId) => {
      let sections = held.get(environmentId)?.sections ?? {};
      return (event: ServerConfigSubscriptionEvent): ServerConfigStreamEvent => {
        if (event.type !== "snapshotSections") return event;
        sections = { ...sections, ...event.sections };
        held.set(environmentId, { digests: event.digests, sections });
        return {
          version: 1,
          type: "snapshot",
          config: { ...event.config, ...sections } as ServerConfig,
        };
      };
    },
  };
}
