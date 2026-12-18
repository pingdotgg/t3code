import { describe, expect, it } from "vite-plus/test";

import { gitLabMediaApiUrl, gitLabMediaUrl, gitLabRepositoryMediaUrl } from "./gitLabMedia.ts";
import { definition } from "./definition.ts";

const SECRET = "648d97c6eef5fc5df8d1004565b3ee5a";

describe("GitLab media URLs", () => {
  it("claims rendered project upload links by project id", () => {
    const url = new URL(`https://gitlab.example.test/-/project/1234/uploads/${SECRET}/sample.jpg`);
    expect(gitLabMediaUrl(url)).toEqual({
      fetchUrl: `https://gitlab.example.test/-/project/1234/uploads/${SECRET}/sample.jpg`,
      fileName: "sample.jpg",
      kind: "unknown",
    });
    expect(gitLabMediaApiUrl(url)).toBe(
      `https://gitlab.example.test/api/v4/projects/1234/uploads/${SECRET}/sample.jpg`,
    );
  });

  it("claims project path upload links and encodes the project for the API", () => {
    const url = new URL(
      `http://gitlab.internal/group/sub/project/uploads/${SECRET}/shot%20one.png?v=1`,
    );
    expect(gitLabMediaUrl(url)).toEqual({
      fetchUrl: `http://gitlab.internal/group/sub/project/uploads/${SECRET}/shot%20one.png`,
      fileName: "shot one.png",
      kind: "unknown",
    });
    expect(gitLabMediaApiUrl(url)).toBe(
      `http://gitlab.internal/api/v4/projects/group%2Fsub%2Fproject/uploads/${SECRET}/shot%20one.png`,
    );
  });

  it("does not claim paths that are not project uploads", () => {
    for (const url of [
      `https://gitlab.example.test/uploads/-/system/user/avatar/42/${SECRET}/avatar.png`,
      `https://gitlab.example.test/group/project/-/issues/1031`,
      `https://gitlab.example.test/group/project/uploads/${SECRET}`,
      `https://gitlab.example.test/group/project/-/raw/main/shot.png`,
      `ftp://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`,
      `https://user:pass@gitlab.example.test/group/project/uploads/${SECRET}/shot.png`,
    ]) {
      expect(gitLabMediaUrl(new URL(url)), url).toBeNull();
    }
  });

  it("resolves raw project upload paths below the repository", () => {
    expect(
      gitLabRepositoryMediaUrl(
        `/uploads/${SECRET}/sample.jpg?raw=1`,
        "https://gitlab.example.test/group/sub/project",
      ),
    ).toBe(`https://gitlab.example.test/group/sub/project/uploads/${SECRET}/sample.jpg?raw=1`);
    expect(
      gitLabRepositoryMediaUrl(
        `/-/project/1234/uploads/${SECRET}/sample.jpg`,
        "https://x.test/a/b",
      ),
    ).toBeNull();
    expect(
      gitLabRepositoryMediaUrl(
        `/uploads/-/system/user/avatar/42/${SECRET}/avatar.png`,
        "https://x.test/a/b",
      ),
    ).toBeNull();
  });
});

describe("GitLab definition media hooks", () => {
  it("exposes GitLab media URL resolution through the shared definition", () => {
    const url = new URL(`https://gitlab.example.test/group/project/uploads/${SECRET}/shot.png`);
    expect(definition.mediaUrl?.(url)).toEqual({
      fetchUrl: url.href,
      fileName: "shot.png",
      kind: "unknown",
    });
    expect(
      definition.resolveRootRelativeMediaUrl?.(
        `/uploads/${SECRET}/shot.png`,
        "https://gitlab.example.test/group/project",
      ),
    ).toBe(url.href);
  });
});
