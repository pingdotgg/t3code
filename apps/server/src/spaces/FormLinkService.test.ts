import { assert, it } from "@effect/vitest";
import {
  SPACE_PAGE_SHARE_ASSET_ROUTE,
  SPACE_PAGE_SHARE_PAGE_ROUTE,
  SPACE_PAGE_SHARE_TTL_MS,
} from "@t2code/contracts/spacePageShare";
import {
  SPACE_PAGE_SHARE_DATABASE_QUERY_ROUTE,
  SPACE_PAGE_SHARE_DATABASE_ROUTE,
  SPACE_PAGE_SHARE_DATABASE_ROW_ROUTE,
} from "@t2code/contracts/spacePageShareDatabase";
import { SPACE_PAGE_SHARE_FORM_ROUTE } from "@t2code/contracts/spacePageShareForm";
import * as C from "@t2code/contracts/spaces";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as Settings from "../serverSettings.ts";
import type { Json } from "./databases/Json.ts";
import * as FormLinkService from "./FormLinkService.ts";
import {
  httpHarness,
  hostname,
  ids,
  layerTest,
  options,
  reason,
} from "./PageShareDatabases.testkit.ts";
import { sharedForm } from "./PageShareForms.testkit.ts";

type Form = Effect.Success<ReturnType<typeof sharedForm>>;

const target = (f: Form) => ({ pageId: f.host, blockId: f.blockId, viewId: f.formId });
const credentialOf = (url: string) => url.slice(url.indexOf("#") + 1);
const submission = (f: Form, answers: Record<string, Json>, id = "sub-0123456789abcdef") => ({
  block: f.blockId,
  view: f.formId,
  submissionId: id,
  answers,
});
const json = (response: Response) =>
  Effect.promise(() => response.json() as Promise<Record<string, unknown>>);
const rows = (f: Form) =>
  f.spaces
    .queryDatabase({
      environmentId: f.common.environmentId,
      dataSourceId: f.dataSourceId,
      mode: "rows",
      timeZone: "UTC",
    })
    .pipe(Effect.map((result) => result.rows));
const linkFor = Effect.fn("FormLinkTest.linkFor")(function* (f: Form) {
  const links = yield* FormLinkService.SpaceFormLinkService;
  const created = yield* links.create(target(f));
  return { links, created, token: credentialOf(created.url) };
});

it.effect("loads only its form, with or without the page link accepting responses", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* sharedForm({ accept: false });
      const { created, token } = yield* linkFor(f);
      assert.match(created.url, /^https:\/\/env\.t2\.test\/shared-page\?form=1#f\.[\w-]+\.[\w-]+$/);
      const { get } = yield* httpHarness();
      const response = yield* get(SPACE_PAGE_SHARE_FORM_ROUTE, {}, token);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = yield* json(response);
      assert.equal(body.blockId, f.blockId);
      assert.equal(body.viewId, f.formId);
      assert.deepEqual(
        (body.questions as ReadonlyArray<{ propertyId: string }>).map((q) => q.propertyId),
        ["title", ids.status, ids.note, ids.points],
      );
      const text = JSON.stringify(body);
      for (const leak of [ids.secret, "Row one", f.host, f.databaseId])
        assert.notInclude(text, leak);
      // The page link still decides for itself: responses are off there.
      const viaPage = yield* get(
        SPACE_PAGE_SHARE_FORM_ROUTE,
        { block: f.blockId, view: f.formId },
        f.token,
      );
      assert.deepEqual([viaPage.status, (yield* json(viaPage)).reason], [403, "closed"]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("writes one row, ignores a repeat and refuses another block or view", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* sharedForm({ accept: false });
      const { token } = yield* linkFor(f);
      const other = yield* f.createView("Other form", "form", {
        layout: { questions: [{ propertyId: C.SpacePropertyId.make("title") }] },
        block: { pageId: f.host, blockId: f.blockId },
      });
      const { postJson } = yield* httpHarness();
      const send = (body: unknown) => postJson(SPACE_PAGE_SHARE_FORM_ROUTE, body, token);
      const answers = { title: "Hello", [ids.status]: options.b };
      const first = yield* send(submission(f, answers));
      assert.deepEqual([first.status, yield* json(first)], [200, { status: "received" }]);
      yield* send(submission(f, answers));
      assert.lengthOf(yield* rows(f), 4);
      for (const body of [
        { ...submission(f, { title: "x" }, "sub-other-0123456789"), view: other.viewId },
        { ...submission(f, { title: "x" }, "sub-block-0123456789"), block: "nope" },
        { ...submission(f, { title: "x" }, "sub-page-0123456789"), page: f.rowIds[0] },
      ]) {
        const refused = yield* send(body);
        assert.deepEqual([refused.status, (yield* json(refused)).reason], [403, "unavailable"]);
      }
      // Each authorized attempt counts against the link, so the rejection gets a fresh one.
      const fresh = yield* linkFor(f);
      const rejected = yield* postJson(
        SPACE_PAGE_SHARE_FORM_ROUTE,
        submission(f, { [ids.note]: "n" }, "sub-bad-0123456789ab"),
        fresh.token,
      );
      assert.deepEqual([rejected.status, (yield* json(rejected)).problem], [422, "required"]);
      assert.lengthOf(yield* rows(f), 4);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("is refused by every route that is not the form", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const f = yield* sharedForm();
      const { token } = yield* linkFor(f);
      const { get } = yield* httpHarness();
      const block = { block: f.blockId, view: f.formId };
      const refused: ReadonlyArray<readonly [string, Record<string, string>]> = [
        [SPACE_PAGE_SHARE_PAGE_ROUTE, {}],
        [SPACE_PAGE_SHARE_DATABASE_ROUTE, { block: f.blockId }],
        [SPACE_PAGE_SHARE_DATABASE_QUERY_ROUTE, block],
        [SPACE_PAGE_SHARE_DATABASE_ROW_ROUTE, { ...block, row: f.rowIds[0]! }],
      ];
      for (const [route, params] of refused) {
        const response = yield* get(route, params, token);
        assert.deepEqual([response.status, (yield* json(response)).reason], [403, "invalid"]);
      }
      const asset = yield* get(SPACE_PAGE_SHARE_ASSET_ROUTE, { share: token, id: "asset" });
      assert.deepEqual([asset.status, (yield* json(asset)).reason], [403, "invalid"]);
      assert.equal(yield* reason(f.shares.page(token)), "invalid");
      assert.equal(yield* reason(f.shares.form(token, f.request({ viewId: f.formId }))), "invalid");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps page and form credentials in separate signing domains", () =>
  Effect.gen(function* () {
    const f = yield* sharedForm();
    const { links, token } = yield* linkFor(f);
    const [, linkId, signature] = token.split(".");
    const pageToken = f.token;
    const [shareId, pageSignature] = pageToken.split(".");
    // Same id and signature, the other kind's shape: nothing verifies.
    assert.equal(yield* reason(links.form(`f.${shareId}.${pageSignature}`)), "invalid");
    assert.equal(yield* reason(links.form(`f.${linkId}.${pageSignature}`)), "invalid");
    assert.equal(yield* reason(f.shares.page(`${linkId}.${signature}`)), "invalid");
    assert.equal(
      yield* reason(f.shares.form(`${shareId}.${signature}`, f.request({ viewId: f.formId }))),
      "invalid",
    );
    for (const forged of [
      "",
      "f.",
      "f..",
      `f.${linkId}`,
      `${token}.x`,
      `f.${linkId}.AAAA`,
      pageToken,
    ])
      assert.equal(yield* reason(links.form(forged)), "invalid");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a new link ends the old one and stop ends the link", () =>
  Effect.gen(function* () {
    const f = yield* sharedForm();
    const first = yield* linkFor(f);
    assert.equal((yield* first.links.get(target(f))).link?.url, first.created.url);
    const second = yield* linkFor(f);
    assert.notEqual(second.token, first.token);
    assert.equal(yield* reason(first.links.form(first.token)), "inactive");
    assert.equal((yield* second.links.form(second.token)).viewId, f.formId);
    yield* second.links.stop(target(f));
    assert.equal(yield* reason(second.links.form(second.token)), "inactive");
    assert.isNull((yield* second.links.get(target(f))).link);
    // Stopping the form link leaves the page link alone.
    assert.equal((yield* f.shares.page(f.token)).page.title, "Host");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ends at expiry, with the Labs setting and with the Connect hostname", () =>
  Effect.gen(function* () {
    const f = yield* sharedForm();
    const settings = yield* Settings.ServerSettingsService;
    const { links, token } = yield* linkFor(f);
    yield* settings.updateSettings({ spacesPageSharingEnabled: false });
    assert.equal(yield* reason(links.form(token)), "inactive");
    assert.equal(yield* reason(links.create(target(f))), "disabled");
    yield* settings.updateSettings({ spacesPageSharingEnabled: true });
    assert.equal((yield* links.form(token)).viewId, f.formId);
    yield* Ref.set(hostname, null);
    assert.equal(yield* reason(links.form(token)), "inactive");
    assert.equal(yield* reason(links.create(target(f))), "connect_unavailable");
    yield* Ref.set(hostname, "other.t2.test");
    assert.equal(yield* reason(links.form(token)), "inactive");
    yield* Ref.set(hostname, "env.t2.test");
    yield* TestClock.adjust(Duration.millis(SPACE_PAGE_SHARE_TTL_MS - 1));
    assert.equal((yield* links.form(token)).viewId, f.formId);
    yield* TestClock.adjust(Duration.millis(1));
    assert.equal(yield* reason(links.form(token)), "inactive");
    assert.isNotNull((yield* links.get(target(f))).link);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("is unavailable once its page, view or form type is gone", () =>
  Effect.gen(function* () {
    const f = yield* sharedForm();
    const { links, token } = yield* linkFor(f);
    const submit = links.submitForm(token, submission(f, { title: "t" }));
    yield* f.recover(f.host, "trash");
    assert.equal(yield* reason(links.form(token)), "unavailable");
    assert.equal(yield* reason(submit), "unavailable");
    yield* f.recover(f.host, "restore");
    assert.equal((yield* links.form(token)).viewId, f.formId);
    yield* f.spaces.updateView({
      ...f.common,
      mutationId: "to-table",
      viewId: f.formId,
      type: "table",
    });
    assert.equal(yield* reason(links.form(token)), "unavailable");
    yield* f.spaces.deleteView({ ...f.common, mutationId: "drop-view", viewId: f.formId });
    assert.equal(yield* reason(links.form(token)), "unavailable");
    assert.lengthOf(yield* rows(f), 3);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("only a live form view of the page can get a link", () =>
  Effect.gen(function* () {
    const f = yield* sharedForm();
    const links = yield* FormLinkService.SpaceFormLinkService;
    const table = { ...target(f), viewId: f.viewId };
    assert.equal(yield* reason(links.create(table)), "page_unavailable");
    assert.equal(
      yield* reason(links.create({ ...target(f), blockId: C.SpaceBlockId.make("x") })),
      "page_unavailable",
    );
    const outside = yield* f.rootPage("Outside");
    assert.equal(
      yield* reason(links.create({ ...target(f), pageId: outside })),
      "page_unavailable",
    );
    assert.isNull((yield* links.get(target(f))).link);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("limits submissions per link and starts over after the window", () =>
  Effect.gen(function* () {
    const f = yield* sharedForm({ accept: false });
    const { links, token } = yield* linkFor(f);
    const send = (n: number) =>
      links.submitForm(token, submission(f, { title: `t${n}` }, `sub-${n}-0123456789abcdef`));
    for (let n = 0; n < 5; n++) yield* send(n);
    assert.equal(yield* reason(send(5)), "busy");
    yield* TestClock.adjust(Duration.seconds(61));
    yield* send(6);
    assert.lengthOf(yield* rows(f), 3 + 5 + 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a form link needs no page link", () =>
  Effect.gen(function* () {
    const f = yield* sharedForm();
    yield* f.shares.stop({ pageId: f.host });
    const { links, token } = yield* linkFor(f);
    assert.equal((yield* links.form(token)).viewId, f.formId);
  }).pipe(Effect.provide(layerTest)),
);
