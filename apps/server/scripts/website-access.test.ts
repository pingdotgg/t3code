import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { manageWebsite, SetupError } from "./website-access.ts";

const simulate = Effect.fn("WebsiteAccess.test")(
  function* (publish: boolean, read = false, hosted = false, supervised = false) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped();
    const root = path.join(state, "server-browser", "website-grants");
    const site = path.join(root, "reports");
    const grant = path.join(site, "grant.json");
    const answers = [
      "Add website",
      "1",
      "reports",
      "testing",
      "https://example.test/report",
      "",
      supervised ? "Review form submissions" : read ? "Read pages on this site" : "Only this page",
      "",
      ...(supervised ? [] : hosted ? ["Allow Muse", ""] : ["Keep Muse off"]),
      "",
    ];
    let launched = false;
    const result = yield* manageWebsite(state, "test-chromium", (name, args) => {
      if (name === "sqlite3") {
        assert.include(args, "-readonly");
        return Effect.succeed('[{"project_id":"demo","title":"Demo"}]');
      }
      if (name === "test-chromium") {
        launched = true;
        assert.match(args[0]!, /--user-data-dir=.*\.setup-.*\/site\/[a-f0-9]{64}$/);
        return fs.exists(site).pipe(
          Effect.map((exists) => {
            assert.isFalse(exists);
            return "";
          }),
        );
      }
      assert.equal(name, "zenity");
      if (args.includes("--question") && !publish)
        return Effect.fail(new SetupError({ message: "cancelled" }));
      return Effect.succeed(answers.shift()!);
    }).pipe(Effect.result);
    assert.isTrue(launched);
    if (!publish) {
      assert.equal(result._tag, "Failure");
      assert.deepEqual(yield* fs.readDirectory(root), []);
      return;
    }
    assert.equal(result._tag, "Success");
    assert.deepEqual(JSON.parse(yield* fs.readFileString(grant)), {
      allow: supervised ? "supervised" : read ? "read" : "snapshot",
      ...(hosted ? { hosted: true } : {}),
      projectId: "demo",
      account: "testing",
      url: "https://example.test/report",
    });
    const manage = (actions: string[]) =>
      manageWebsite(state, "test-chromium", (name, args) => {
        if (name === "sqlite3") return Effect.succeed('[{"project_id":"demo","title":"Demo"}]');
        const action = actions.shift()!;
        if (action !== "Revoke reports") return Effect.succeed(action);
        return Effect.succeed(args.find((arg) => arg.startsWith(action))!);
      });
    yield* manage(["Revoke reports", ""]);
    assert.isFalse(yield* fs.exists(grant));
    assert.lengthOf(yield* fs.readDirectory(site), 2);
    yield* manage(["Manage reports", "Grant access", "Only this page", "", "Keep Muse off"]);
    const renewed = JSON.parse(yield* fs.readFileString(grant));
    assert.equal(renewed.allow, "snapshot");
    assert.isUndefined(renewed.hosted);
    yield* manage(["Revoke reports", ""]);
    yield* manage(["Manage reports", "Remove profile", ""]);
    assert.isFalse(yield* fs.exists(site));
  },
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);
it.effect(
  "publishes only after confirmation and revokes without deleting a signed-in profile",
  () => simulate(true),
);
it.effect("cancelling after sign in leaves no grant or profile", () => simulate(false));

it.effect("requires an explicit selection for site-wide script rendering", () =>
  simulate(true, true),
);

it.effect("requires separate opt-in for Muse and clears it when granting again", () =>
  simulate(true, true, true),
);
it.effect("publishes supervised forms without sharing with Muse", () =>
  simulate(true, false, false, true),
);
