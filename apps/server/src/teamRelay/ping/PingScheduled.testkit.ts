import type { PingFeatures } from "@t3tools/contracts/pingFeatures";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../../serverSettings.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import * as PingState from "./PingState.ts";
import { type FakeRelay, memorySecrets, RELAY_URL } from "../../../testkit/TeamRelayFakeRelay.ts";

const ALL_ON = {
  sidebar: true,
  later: true,
  drafts: true,
  scheduledSend: true,
  threads: true,
  notifications: true,
  activity: true,
} satisfies Partial<PingFeatures>;

/** One of the person's computers: its own key, settings and saved files. */
export const openComputer = (
  fake: FakeRelay,
  key: Uint8Array,
  options: {
    readonly features?: Partial<PingFeatures>;
    readonly files?: Map<string, Uint8Array>;
    readonly isDiskFull?: () => boolean;
  } = {},
) => {
  const files = options.files ?? new Map<string, Uint8Array>();
  files.set("team-relay-nostr-key", key);
  const base = Layer.mergeAll(
    fake.http,
    fake.socket,
    ServerSettings.ServerSettingsService.layerTest({
      teamRelayUrl: RELAY_URL,
      pingFeatures: options.features ?? ALL_ON,
    }),
    memorySecrets(files, options.isDiskFull),
  );
  return PingState.layer.pipe(
    Layer.provideMerge(TeamRelayChat.layer),
    Layer.provide(TeamRelay.layer),
    Layer.provideMerge(base),
    Layer.fresh,
    Layer.build,
    Effect.map((context) => ({
      ping: Context.get(context, PingState.PingState),
      chat: Context.get(context, TeamRelayChat.TeamRelayChat),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
    })),
  );
};
