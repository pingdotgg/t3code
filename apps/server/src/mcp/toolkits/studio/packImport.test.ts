import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { StudioTabStatus } from "@t3tools/contracts/studio";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fake catalog's sha
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../../../config.ts";
import type {
  StudioAutomationBroker,
  StudioAutomationInvokeInput,
} from "../../../studio/StudioAutomationBroker.ts";
import * as StudioPacks from "../../../studio/StudioPacks.ts";
import { openedTab } from "./handlers.ts";
import { listPacks, loadNext, openPack, PACK_IMPORT_TIMEOUT_MS } from "./packImport.ts";

const FONT = "RIFF tiny soundfont";

const tinyFont = {
  id: "tiny-font",
  name: "Tiny Font",
  version: "1.0",
  format: "sf2",
  kind: "gm",
  sizeBytes: FONT.length,
  sha256: NodeCrypto.createHash("sha256").update(FONT).digest("hex"),
  tag: "pack-tiny-font-v1.0",
  asset: "tiny-font.sf2",
  licence: "MIT",
  licenceUrl: "https://licence.test/mit",
  attribution: "Tiny Font.",
  sourceUrl: "https://source.test/tiny-font",
  licenceFiles: [],
};

const tinyKit = {
  ...tinyFont,
  id: "tiny-kit",
  name: "Tiny Kit",
  format: "sfz",
  kind: "drums",
  asset: "tiny-kit.sfz.zip",
  sfzPaths: ["Kit.sfz", "Programs/Brushes.sfz"],
};

const soundcraftTab: StudioTabStatus = {
  tabId: "studio:1",
  ownerThreadId: "thread-1",
  sharedWith: [],
  appId: "soundcraft",
  documentPath: null,
  dirty: true,
  files: true,
  api: true,
};

/** A real pack store over a fake mirror, and a broker that records what it is asked. */
const makeHarness = Effect.fn("test.makePackImport")(function* () {
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const body = request.url.endsWith("catalog.json")
        ? JSON.stringify({ packs: [tinyFont, tinyKit] })
        : FONT;
      const response = HttpClientResponse.fromWeb(request, new Response(body));
      return Object.defineProperty(response, "stream", {
        value: Stream.make(Buffer.from(body)),
      });
    }),
  );
  const context = yield* Layer.build(
    StudioPacks.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pack-import-" })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    ),
  );
  const packs = Context.get(context, StudioPacks.StudioPacks);
  const calls: Array<StudioAutomationInvokeInput> = [];
  const broker: StudioAutomationBroker["Service"] = {
    connect: () => Stream.empty,
    report: () => Effect.void,
    respond: () => Effect.void,
    invoke: (input) => {
      calls.push(input);
      return Effect.succeed(soundcraftTab);
    },
    hosts: Effect.succeed([{ focused: true, tabs: [soundcraftTab] }]),
  };
  const importPack = (
    threadId: string | null,
    input: Omit<Parameters<typeof openPack>[2], "import"> & { readonly import?: boolean },
  ) =>
    openPack(packs, threadId, { import: true, ...input }, (request, appId, timeoutMs) =>
      openedTab(broker, request, appId, timeoutMs),
    );
  return { packs, calls, importPack };
});

it.layer(NodeServices.layer)("Studio pack imports", (it) => {
  it.effect("installs the pack, then imports it into the caller's own SoundCraft tab", () =>
    Effect.gen(function* () {
      const { calls, importPack } = yield* makeHarness();

      const result = yield* importPack("thread-1", { pack: "tiny-font" });

      expect(calls).toEqual([
        {
          threadId: "thread-1",
          operation: "open",
          appId: "soundcraft",
          import: true,
          pack: {
            id: "tiny-font",
            name: "tiny-font.sf2",
            path: "/api/studio/packs/tiny-font/1.0/tiny-font.sf2",
          },
          expectAppId: "soundcraft",
          timeoutMs: PACK_IMPORT_TIMEOUT_MS,
        },
      ]);
      expect(result.tab).toEqual(soundcraftTab);
      expect(result.imported).toBe("tiny-font.sf2");
      expect(result.next).toContain("soundfont.load {track, asset}");
      // The pack id is no asset id, and a second import only adds a duplicate.
      expect(result.next).toContain("Don't import it again");
      expect(result.next).toContain("assets.list");
    }),
  );

  it.effect("names an SFZ pack's instruments for sfz.load", () =>
    Effect.gen(function* () {
      const { importPack } = yield* makeHarness();

      const result = yield* importPack("thread-1", { pack: "tiny-kit" });

      expect(result.next).toContain(
        "sfz.load {track, asset, instrument}, where instrument is one of: Kit.sfz, Programs/Brushes.sfz.",
      );
    }),
  );

  it("tells the agent a large SFZ set needs max_seconds to fit", () => {
    const sfz = { format: "sfz", asset: "big.sfz.zip", sfzPaths: ["Kit.sfz"] } as const;
    expect(loadNext("soundcraft", { ...sfz, sizeBytes: 31 * 2 ** 20 } as never)).not.toContain(
      "max_seconds",
    );
    expect(loadNext("soundcraft", { ...sfz, sizeBytes: 180 * 2 ** 20 } as never)).toContain(
      "max_seconds",
    );
  });

  it.effect("refuses an unknown pack, and bad combinations, without asking a window", () =>
    Effect.gen(function* () {
      const { calls, importPack } = yield* makeHarness();

      const unknown = yield* importPack("thread-1", { pack: "no-such-pack" }).pipe(Effect.flip);
      expect(unknown).toMatchObject({
        reason: "invalid-input",
        message:
          "There is no instrument pack no-such-pack; nothing was downloaded. Find pack ids with studio_list_packs.",
      });
      const typo = yield* importPack("thread-1", { pack: "tiny-fnt" }).pipe(Effect.flip);
      expect(typo.message).toContain("Close pack ids: tiny-font");
      for (const input of [
        { pack: "tiny-font", path: "song.wav" },
        { pack: "tiny-font", attachment: "song.wav" },
        { pack: "tiny-font", import: false },
        { pack: "tiny-font", appId: "vectorcraft" as const },
      ]) {
        const refused = yield* importPack("thread-1", input).pipe(Effect.flip);
        expect(refused.reason).toBe("invalid-input");
      }
      expect(calls).toEqual([]);
    }),
  );

  it.effect("lists packs with their install state, filtered", () =>
    Effect.gen(function* () {
      const { packs, importPack } = yield* makeHarness();
      yield* importPack("thread-1", { pack: "tiny-font" });

      const all = yield* listPacks(packs, {});
      expect(all.packs.map((pack) => [pack.id, pack.installed])).toEqual([
        ["tiny-font", true],
        ["tiny-kit", false],
      ]);
      expect((yield* listPacks(packs, { format: "sfz" })).packs).toEqual([
        {
          id: "tiny-kit",
          name: "Tiny Kit",
          format: "sfz",
          kind: "drums",
          sizeMiB: 0,
          licence: "MIT",
          installed: false,
          sfzPaths: ["Kit.sfz", "Programs/Brushes.sfz"],
        },
      ]);
      expect((yield* listPacks(packs, { query: "FONT" })).packs.map((pack) => pack.id)).toEqual([
        "tiny-font",
      ]);
      expect(yield* listPacks(packs, { kind: "brass" })).toEqual({
        packs: [],
        truncated: false,
        next: "Nothing matched. Kinds here: gm, drums.",
      });
    }),
  );
});
