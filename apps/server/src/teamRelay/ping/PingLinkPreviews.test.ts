import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import type { PingLinkPreviewInput } from "@t3tools/contracts/pingContent";
import type { TeamRelayConversation } from "@t3tools/contracts/teamRelayChat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  ALICE_KEY,
  BOB,
  BOB_KEY,
  makeFakeRelay,
  memorySecrets,
  NOW,
  RELAY_URL,
  type FakeRelay,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { KIND, signEvent } from "../nostr.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import { makeLinkFetcher, MAX_IMAGE_BYTES, MAX_PAGE_BYTES } from "./PingLinkPreviewsFetch.ts";
import { readPageHead } from "./PingLinkPreviewsHead.ts";
import * as PingLinkPreviews from "./PingLinkPreviews.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const html = (head: string) =>
  HttpServerResponse.text(`<!doctype html><html><head>${head}</head><body>hi</body></html>`, {
    contentType: "text/html; charset=utf-8",
  });

interface Seen {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** A site on this computer, which only an allowlisted host name reaches. */
const openSite = Effect.fn("test.openSite")(function* (
  respond: (path: string, origin: string) => HttpServerResponse.HttpServerResponse,
) {
  const seen: Array<Seen> = [];
  const server = yield* HttpServer.HttpServer;
  const { port } = new URL(HttpServer.formatAddress(server.address));
  const origin = `http://127.0.0.1:${port}`;
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      seen.push({ path: request.url, headers: request.headers });
      return respond(request.url, origin);
    }),
  );
  return { origin, port, seen };
});

const headOf = (body: string, contentType = "text/html") =>
  readPageHead({
    url: new URL("https://news.example/a/b"),
    contentType,
    bytes: new TextEncoder().encode(body),
  });

describe("reading a page's head", () => {
  it("prefers what the page wrote for previews, as one line of plain text", () => {
    expect(
      headOf(`<head>
        <title>Tab title</title>
        <!-- <meta property="og:title" content="commented out"> -->
        <script>var a = '<meta property="og:title" content="in a script">'</script>
        <META content='Fish &amp; chips\n &lt;b&gt;now‮' property="og:title">
        <meta name=description content="A > B">
        <meta property="og:site_name" content="News">
        <meta property="og:image" content="/pic.png?a=1&amp;b=2">
      </head><body><meta property="og:description" content="in the body"></body>`),
    ).toEqual({
      title: "Fish & chips <b>now",
      description: "A > B",
      siteName: "News",
      imageUrl: "https://news.example/pic.png?a=1&b=2",
    });
  });

  it("takes no image address that isn't http(s), and reads the page's own charset", () => {
    expect(headOf('<meta property="og:image" content="file:///etc/passwd">').imageUrl).toBeNull();
    const latin = readPageHead({
      url: new URL("https://news.example/"),
      contentType: "text/html; charset=iso-8859-1",
      bytes: Uint8Array.from([...new TextEncoder().encode("<title>Caf"), 0xe9, 0x3c, 0x2f]),
    });
    // The title never closes, so there is none; a closed one decodes.
    expect(latin.title).toBeNull();
    expect(
      readPageHead({
        url: new URL("https://news.example/"),
        contentType: "text/html; charset=iso-8859-1",
        bytes: Uint8Array.from([
          ...new TextEncoder().encode("<title>Caf"),
          0xe9,
          ...new TextEncoder().encode("</title>"),
        ]),
      }).title,
    ).toBe("Café");
  });

  // Reading that grows with the square of the page runs into the test timeout.
  it("stays quick on a page made to be slow to read", () => {
    for (const body of [
      `<meta ${" ".repeat(MAX_PAGE_BYTES)}"`,
      `<meta a${" ".repeat(MAX_PAGE_BYTES)}/`,
      "<!--".repeat(MAX_PAGE_BYTES / 4),
      "<title>".repeat(MAX_PAGE_BYTES / 7),
      '<meta a="'.repeat(MAX_PAGE_BYTES / 9),
      "<a".repeat(MAX_PAGE_BYTES / 2),
    ])
      expect(headOf(body).imageUrl).toBeNull();
  });
});

describe("fetching what a message links to", () => {
  it.effect(
    "follows redirects only to public addresses, and names one the same as its address",
    () =>
      Effect.gen(function* () {
        const site = yield* openSite((path, origin) => {
          if (path === "/ok") return html("<title>Reached</title>");
          if (path === "/hop") return HttpServerResponse.redirect("/ok");
          if (path === "/loop") return HttpServerResponse.redirect("/loop");
          if (path === "/metadata")
            return HttpServerResponse.redirect("http://169.254.169.254/latest/meta-data/");
          if (path === "/file") return HttpServerResponse.redirect("file:///etc/passwd");
          // The name resolves to this very server, which only its address is allowed for.
          return HttpServerResponse.redirect(`${origin.replace("127.0.0.1", "localhost")}/ok`);
        });
        const { page } = yield* makeLinkFetcher(["127.0.0.1"]);
        expect((yield* page(`${site.origin}/hop#part`))?.url.pathname).toBe("/ok");
        site.seen.length = 0;
        expect(yield* page(`${site.origin}/name`)).toBeNull();
        expect(yield* page(`${site.origin}/metadata`)).toBeNull();
        expect(yield* page(`${site.origin}/file`)).toBeNull();
        expect(site.seen.map(({ path }) => path)).toEqual(["/name", "/metadata", "/file"]);
        site.seen.length = 0;
        expect(yield* page(`${site.origin}/loop`)).toBeNull();
        expect(site.seen).toHaveLength(5);
        expect(yield* page(site.origin.replace("://", "://user:pass@"))).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("refuses private hosts, and this computer's own public address", () =>
    Effect.gen(function* () {
      const site = yield* openSite(() => html("<title>Reached</title>"));
      const { page } = yield* makeLinkFetcher([]).pipe(
        Effect.provideService(HostProcess.NetworkInterfaces, () => ({
          en0: [
            {
              address: "8.8.4.4",
              netmask: "255.255.255.0",
              family: "IPv4" as const,
              mac: "00:00:00:00:00:00",
              internal: false,
              cidr: null,
            },
          ],
        })),
      );
      for (const host of ["127.0.0.1", "localhost", "[::1]", "[::ffff:127.0.0.1]", "2130706433"])
        expect(yield* page(`http://${host}:${site.port}/`)).toBeNull();
      expect(site.seen).toEqual([]);
      expect(yield* page("http://8.8.4.4/")).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("sends nothing about the reader, and stops at the size limits", () =>
    Effect.gen(function* () {
      const site = yield* openSite((path) => {
        if (path === "/big.png")
          return HttpServerResponse.uint8Array(
            new Uint8Array(MAX_IMAGE_BYTES + 1).fill(0).map((_, at) => PNG[at] ?? 0),
          );
        if (path === "/pic") return HttpServerResponse.uint8Array(PNG);
        if (path === "/svg")
          return HttpServerResponse.text("<svg xmlns='http://www.w3.org/2000/svg'/>", {
            contentType: "image/png",
          });
        if (path === "/zipped")
          return HttpServerResponse.text("x", {
            contentType: "text/html",
            headers: { "content-encoding": "gzip" },
          });
        if (path === "/pdf")
          return HttpServerResponse.text("%PDF", { contentType: "application/pdf" });
        return HttpServerResponse.text(`<title>Endless</title>${"x".repeat(3 * MAX_PAGE_BYTES)}`, {
          contentType: "text/html",
        });
      });
      const { page, image } = yield* makeLinkFetcher(["127.0.0.1"]);
      const endless = yield* page(`${site.origin}/endless`);
      expect(endless && readPageHead(endless).title).toBe("Endless");
      expect(endless!.bytes.length).toBeLessThan(2 * MAX_PAGE_BYTES);
      for (const name of ["cookie", "referer", "authorization", "traceparent", "b3", "origin"])
        expect(site.seen[0]!.headers).not.toHaveProperty(name);
      expect(yield* page(`${site.origin}/zipped`)).toBeNull();
      expect(yield* page(`${site.origin}/pdf`)).toBeNull();
      expect((yield* image(`${site.origin}/pic`))?.mime).toBe("image/png");
      expect(yield* image(`${site.origin}/svg`)).toBeNull();
      expect(yield* image(`${site.origin}/big.png`)).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );
});

/** One person's server, with a channel both people are in. */
const openServer = (fake: FakeRelay, key: Uint8Array) =>
  Layer.effect(PingLinkPreviews.PingLinkPreviews, PingLinkPreviews.make(["127.0.0.1"])).pipe(
    Layer.provideMerge(TeamRelayChat.layer),
    Layer.provide(TeamRelay.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        fake.http,
        fake.socket,
        ServerSettings.ServerSettingsService.layerTest({
          teamRelayUrl: RELAY_URL,
          pingFeatures: { linkPreviews: true },
        }),
        memorySecrets(new Map([["team-relay-nostr-key", key]])),
      ),
    ),
    Layer.fresh,
    Layer.build,
    Effect.map((context) => ({
      previews: Context.get(context, PingLinkPreviews.PingLinkPreviews),
      chat: Context.get(context, TeamRelayChat.TeamRelayChat),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
    })),
  );

describe("PingLinkPreviews", () => {
  it.effect("previews only links in messages, until their author hides them for everyone", () =>
    Effect.gen(function* () {
      const site = yield* openSite((path, origin) =>
        path === "/pic"
          ? HttpServerResponse.uint8Array(PNG)
          : html(`<title>Page ${path}</title><meta property="og:image" content="${origin}/pic">`),
      );
      const fake = yield* makeFakeRelay({ checkLevels: true });
      yield* TestClock.setTime(NOW * 1000);
      const alice = yield* openServer(fake, ALICE_KEY);
      const bob = yield* openServer(fake, BOB_KEY);
      const { groupId } = yield* alice.chat.act({
        _tag: "createChannel",
        name: "general",
        private: false,
      });
      yield* alice.chat.act({ _tag: "putUser", groupId: groupId!, people: [BOB] });
      const url = `${site.origin}/post`;
      const { eventId } = yield* alice.chat.act({
        _tag: "post",
        groupId: groupId!,
        content: `Read ${url}, not \`${site.origin}/code\``,
      });
      const conversation: TeamRelayConversation = { _tag: "group", groupId: groupId! };
      const link: PingLinkPreviewInput = { conversation, eventId: eventId!, url };

      expect((yield* bob.previews.preview(link)).preview).toEqual({
        title: "Page /post",
        description: null,
        siteName: null,
        hasImage: true,
      });
      expect((yield* bob.previews.image(link)).image).toEqual({
        mime: "image/png",
        dataBase64: Buffer.from(PNG).toString("base64"),
      });
      yield* bob.previews.preview(link);
      expect(site.seen.map(({ path }) => path)).toEqual(["/post", "/pic"]);

      const reason = (input: PingLinkPreviewInput, from = bob) =>
        from.previews.preview(input).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
      // A link nobody posted, one in code, and a confidential conversation.
      expect(yield* reason({ ...link, url: `${site.origin}/other` })).toBe("refused");
      expect(yield* reason({ ...link, url: `${site.origin}/code` })).toBe("refused");
      expect(yield* reason({ ...link, conversation: { _tag: "confidential", peer: BOB } })).toBe(
        "refused",
      );

      const hide = { groupId: groupId!, eventId: eventId!, hidden: true };
      expect((yield* Effect.flip(bob.previews.hide(hide))).reason).toBe("refused");
      yield* alice.previews.hide(hide);
      expect(yield* reason(link)).toBe("refused");
      const shown = Effect.map(bob.chat.history({ conversation }), ({ messages }) => messages[0]!);
      expect(yield* shown).toMatchObject({ edited: false, linkPreviewsHidden: true });
      // Editing the text keeps them hidden, also from a server that just started.
      yield* TestClock.setTime((NOW + 60) * 1000);
      const restarted = yield* openServer(fake, ALICE_KEY);
      const edit = (content: string) =>
        restarted.chat.act({ _tag: "edit", groupId: groupId!, eventId: eventId!, content });
      yield* edit(url);
      expect(yield* shown).toMatchObject({ content: url, edited: true, linkPreviewsHidden: true });
      // Within one second, neither a hide nor an edit undoes the other.
      for (const [index, hidden] of [false, true, false].entries()) {
        yield* restarted.previews.hide({ ...hide, hidden });
        yield* edit(`${index} ${url}`);
        const now = yield* shown;
        expect(now.content).toBe(`${index} ${url}`);
        expect(now.linkPreviewsHidden === true).toBe(hidden);
      }
      yield* Effect.all(
        [edit(`last ${url}`), restarted.previews.hide({ ...hide, hidden: false })],
        { concurrency: "unbounded" },
      );
      expect((yield* shown).content).toBe(`last ${url}`);
      expect((yield* bob.previews.preview(link)).preview?.title).toBe("Page /post");

      // Other clients draw custom emoji from the newest edit's tags, so hiding has to repeat them.
      const { connection, secretKey } = yield* alice.chat.personSession;
      const party = ["emoji", "party", "https://relay.test/party"];
      const posted = signEvent(secretKey, {
        kind: KIND.chat,
        tags: [["h", groupId!], party],
        content: `:party: ${url}`,
        created_at: NOW + 60,
      });
      yield* connection.publish(posted);
      yield* alice.previews.hide({ ...hide, eventId: posted.id });
      const [repeated] = yield* connection.query([
        { kinds: [KIND.messageEdit], "#h": [groupId!], "#d": [posted.id] },
      ]);
      expect(repeated?.tags).toContainEqual(party);

      yield* bob.settings.updateSettings({ messagingLinkPreviews: false });
      expect(yield* reason(link)).toBe("disabled");
      yield* alice.settings.updateSettings({ pingFeatures: { linkPreviews: false } });
      expect(yield* reason(link, alice)).toBe("disabled");
      expect((yield* Effect.flip(alice.previews.hide(hide))).reason).toBe("disabled");
      // An edit is then the one Ping always sent.
      yield* TestClock.setTime((NOW + 120) * 1000);
      yield* alice.chat.act({ _tag: "edit", groupId: groupId!, eventId: eventId!, content: "off" });
      const [plain] = yield* connection.query([
        { kinds: [KIND.messageEdit], "#h": [groupId!], "#d": [eventId!] },
      ]);
      expect(plain).toMatchObject({
        content: "off",
        created_at: NOW + 120,
        tags: [
          ["h", groupId!],
          ["d", eventId!],
          ["e", eventId!],
        ],
      });
      expect(site.seen).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );
});
