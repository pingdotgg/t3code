// @effect-diagnostics nodeBuiltinImport:off - Digests are taken synchronously while mapping a stream.
import {
  SERVER_CONFIG_SECTIONS,
  type ServerConfigSectionDigests,
  type ServerConfigStreamEvent,
  type ServerConfigSubscriptionEvent,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";

const sectionDigest = (section: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(section)).digest("base64url").slice(0, 16);

/**
 * Leaves out of each snapshot the sections the client holds: those it named when it subscribed,
 * then those this subscription sent. A reconnect mostly repeats the config the client had.
 */
export const omitHeldConfigSections = (held: ServerConfigSectionDigests) => {
  let known = held;
  return (event: ServerConfigStreamEvent): ServerConfigSubscriptionEvent => {
    if (event.type !== "snapshot") return event;
    const { providers, settings, keybindings, ...config } = event.config;
    const sections = { providers, settings, keybindings };
    const digests: Record<string, string> = {};
    const changed: Partial<typeof sections> = {};
    for (const name of SERVER_CONFIG_SECTIONS) {
      digests[name] = sectionDigest(sections[name]);
      if (digests[name] !== known[name]) Object.assign(changed, { [name]: sections[name] });
    }
    known = digests;
    return { version: 1, type: "snapshotSections", config, sections: changed, digests };
  };
};
