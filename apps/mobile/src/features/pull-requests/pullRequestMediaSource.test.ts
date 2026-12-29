import { assetUrlStateFromResult } from "@t3tools/client-runtime/state/assets";
import { AssetSourceControlMediaUrlValidationError } from "@t3tools/contracts/assets";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";
import { deriveAssetUrlState } from "../../state/asset-url-state";
import { pullRequestMediaUri } from "./pullRequestMediaSource";

describe("PR media previews", () => {
  it("loads media directly when the connected server will not proxy its host", () => {
    const source = "https://source.tanstack.com/acme/app/assets/shot.png";
    const unproxied = deriveAssetUrlState({
      connectionPhase: "connected",
      shared: assetUrlStateFromResult(
        AsyncResult.failure(Cause.fail(new AssetSourceControlMediaUrlValidationError({}))),
        "https://host.test",
      ),
    });
    expect(unproxied).toEqual({ _tag: "Failure", reason: "refused" });
    expect(pullRequestMediaUri(source, true, unproxied)).toEqual({
      uri: source,
      proxied: false,
      unavailable: false,
    });
    expect(pullRequestMediaUri(source, true, { _tag: "Failure", reason: "failed" })).toEqual({
      uri: source,
      proxied: false,
      unavailable: false,
    });
    expect(pullRequestMediaUri(source, true, { _tag: "Failure", reason: "disconnected" })).toEqual({
      uri: null,
      proxied: true,
      unavailable: true,
    });
    expect(
      pullRequestMediaUri(source, true, { _tag: "Failure", reason: "missing-file-access" }),
    ).toEqual({
      uri: null,
      proxied: true,
      unavailable: true,
    });
    expect(pullRequestMediaUri(source, true, { _tag: "Loading" })).toEqual({
      uri: null,
      proxied: true,
      unavailable: false,
    });
  });
});
