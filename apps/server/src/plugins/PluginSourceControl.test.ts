import {
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  IssueTrackerAccountId,
  PLUGIN_MANIFEST_FILENAME,
  type PluginManifest,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  IssueTrackerHost,
  asIssueTrackerAccount,
  IssueTrackerAccount,
} from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import { SourceControlDrivers } from "../sourceControl/builtInDrivers.ts";
import { PluginCatalog, layer as pluginLayer } from "./PluginCatalog.ts";
import { PluginProtocolFetch } from "./PluginSourceControl.ts";

const manifest: PluginManifest = {
  apiVersion: 1,
  id: "example-tracker",
  name: "Example tracker plugin",
  version: "0.1.0",
  contributes: {
    issueTracker: {
      protocol: "t3-read-v1",
      endpoint: "https://tracker.example.test/read",
      displayName: "Example tracker",
      scopeNoun: "project",
      credentialLabel: "API token",
    },
  },
};

const scopes = [
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
] as const;

it.effect("the plugin manager adds and removes a standalone tracker from the live registry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped();
    const directory = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      path.join(directory, PLUGIN_MANIFEST_FILENAME),
      JSON.stringify(manifest),
    );
    const selected = IssueTrackerAccountId.make("fixture-account");
    const issue = {
      key: "EX-42",
      displayKey: "EX-42",
      title: "Read from fixture",
      url: "https://tracker.example.test/issues/work/EX/EX-42",
      author: null,
      state: { category: "open", name: "Open" },
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: "2026-11-01T00:00:00Z",
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
    };
    const calls: string[] = [];
    const fetchProtocol: typeof fetch = async (url, init) => {
      assert.equal(url, "https://tracker.example.test/read");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer account-token");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.version, 1);
      assert.notProperty(body.input, "cwd");
      assert.notProperty(body.input, "host");
      assert.notProperty(body.input, "token");
      calls.push(body.operation);
      switch (body.operation) {
        case "probeCredential":
          return Response.json({
            account: "example",
            workspace: "work",
            scopes: [{ key: "EX", name: "Example" }],
          });
        case "listIssues":
          return Response.json({ items: [issue], nextCursor: null });
        case "getIssue":
          return Response.json({
            ...issue,
            body: "Fixture body",
            viewer: "example",
            comments: [],
            commentsCursor: null,
          });
        case "getComments":
          return Response.json({ comments: [], nextCursor: null });
        default:
          return new Response(null, { status: 404 });
      }
    };

    yield* Effect.gen(function* () {
      const catalog = yield* PluginCatalog;
      const registry = yield* IssueTrackerRegistry.make;
      yield* catalog.install({ source: "local", directory }, scopes);
      assert.isFalse(
        registry.standalone.some((tracker) => tracker.standalone.displayName === "Example tracker"),
      );
      assert.include(
        yield* catalog
          .setEnabled({ id: manifest.id, enabled: true }, [AuthEnvironmentMaintainScope])
          .pipe(Effect.flip),
        { requiredPermission: AuthProvidersManageScope },
      );
      yield* catalog.setEnabled({ id: manifest.id, enabled: true }, scopes);
      const api = registry.standalone.find(
        (tracker) => tracker.standalone.displayName === "Example tracker",
      );
      if (!api) return yield* Effect.die("Plugin registry did not expose the tracker");
      assert.deepEqual(
        (yield* api.probeCredential({ token: "account-token", fields: {} })).scopes,
        [{ key: "EX", name: "Example" }],
      );
      const tracker = asIssueTrackerAccount(registry.get(api.kind)!, selected);
      const target = {
        cwd: "/local/checkout",
        host: api.standalone.host,
        scope: "EX",
        key: "EX-42",
      };
      assert.isTrue(
        yield* Effect.isFailure(tracker.getIssue({ ...target, host: "other.example.test" })),
      );
      const list = yield* tracker.listIssues({
        ...target,
        state: "all",
        involvement: "all",
        sort: "updated",
        limit: 20,
      });
      assert.equal(list.items[0]?.title, issue.title);
      const detail = yield* tracker.getIssue(target);
      assert.equal(detail.body, "Fixture body");
      assert.isFalse(detail.viewerPermissions.setState);
      assert.isFalse(tracker.capabilities.create);
      assert.isUndefined(tracker.create);
      assert.deepEqual(yield* tracker.getComments({ ...target, cursor: "page-2" }), {
        comments: [],
        nextCursor: null,
      });
      yield* catalog.setEnabled({ id: manifest.id, enabled: false }, scopes);
      assert.isNull(registry.get(api.kind));
      assert.isFalse(registry.standalone.some((tracker) => tracker.kind === api.kind));
      assert.isTrue(yield* Effect.isFailure(tracker.getIssue(target)));
      assert.deepEqual(calls, ["probeCredential", "listIssues", "getIssue", "getComments"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          pluginLayer.pipe(Layer.provide(ServerConfig.layerTest(directory, state))),
          FetchHttpClient.layer,
          Layer.succeed(SourceControlDrivers, []),
          Layer.succeed(IssueTrackerHost, {
            credentials: {
              get: () =>
                Effect.map(IssueTrackerAccount, (account) =>
                  account === selected
                    ? Option.some({ token: "account-token", fields: {} })
                    : Option.none(),
                ),
            },
          }),
          Layer.succeed(PluginProtocolFetch, fetchProtocol),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
