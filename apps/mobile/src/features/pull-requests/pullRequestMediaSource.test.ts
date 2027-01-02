import { describe, expect, it } from "vite-plus/test";
import { AssetSourceControlMediaUrlValidationError } from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import {
  pullRequestImageGallery,
  pullRequestImageSource,
  pullRequestMediaUri,
  resolvePullRequestImageUri,
} from "./pullRequestMediaSource";

const location = {
  environmentId: EnvironmentId.make("test"),
  cwd: "/repo",
  repository: "enterprise/private",
};
const url = "https://github.com/user-attachments/assets/abc-123";

describe("PR media previews", () => {
  it("keeps every gallery image resolvable and the tapped image appears only once", () => {
    const protocolRelative =
      "//dev.azure.com/org/project/_apis/git/repositories/repo/pullRequests/42/attachments/demo.gif";
    for (const changeRequest of [
      null,
      {
        provider: "azure-devops",
        url: "https://dev.azure.com/org/project/_git/repo/pullrequest/42",
      },
    ]) {
      expect(
        pullRequestImageGallery(
          `![Azure](${protocolRelative}) ![Video](${protocolRelative.replace(".gif", ".mp4")})`,
          location,
          changeRequest,
        ),
      ).toEqual([pullRequestImageSource(`https:${protocolRelative}`, location)]);
    }
    expect(
      pullRequestImageGallery(
        "![Upload](/uploads/0123456789abcdef0123456789abcdef/shot.png)",
        location,
        {
          provider: "gitlab",
          url: "https://gitlab.example/group/repo/-/merge_requests/42",
        },
      ),
    ).toEqual([
      pullRequestImageSource(
        "https://gitlab.example/group/repo/uploads/0123456789abcdef0123456789abcdef/shot.png",
        location,
      ),
    ]);
    const first = pullRequestImageSource(url, location);
    const second = pullRequestImageSource(`${url}-second`, location);
    const selected = { ...second, sourceIdentifier: "tapped" };
    const gallery = filePreviewGallery(selected, [first, second]);
    expect(gallery).toEqual([first, selected]);
    expect(gallery).toMatchObject([
      { resource: { url, repository: location.repository } },
      { resource: { url: `${url}-second`, repository: location.repository } },
    ]);
  });
  it("resolves a native image directly only when the connected server will not proxy its host", async () => {
    const refused = new AssetSourceControlMediaUrlValidationError({});
    const denied = new Error("Permission denied");
    const resolve = (connected: boolean, refresh: () => Promise<string | null>) =>
      resolvePullRequestImageUri(url, location, connected, refresh);
    expect(await resolve(true, async () => "https://host/signed")).toBe("https://host/signed");
    expect(await resolve(true, () => Promise.reject(refused))).toBe(url);
    await expect(resolve(true, () => Promise.reject(denied))).rejects.toBe(denied);
    await expect(resolve(true, async () => null)).rejects.toThrow("unavailable");
    await expect(resolve(false, async () => "https://host/signed")).rejects.toThrow("unavailable");
  });
  it("loads media directly when the connected server will not proxy its host", () => {
    const source = "https://source.tanstack.com/acme/app/assets/shot.png";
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
    expect(pullRequestMediaUri(source, true, { _tag: "Loading" })).toEqual({
      uri: null,
      proxied: true,
      unavailable: false,
    });
  });
});
