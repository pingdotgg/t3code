import { describe, expect, it } from "vite-plus/test";

import { buildBaseRefChoices, filterBaseRefChoices } from "./baseRefChoices";

const makeRef = (name: string, remoteName?: string) => ({
  name,
  isRemote: remoteName !== undefined,
  current: false,
  isDefault: false,
  worktreePath: null,
  ...(remoteName !== undefined ? { remoteName } : {}),
});

describe("buildBaseRefChoices", () => {
  it("pairs local branches preferring origin and keeps unpaired remotes in order", () => {
    const localMain = makeRef("main");
    const localFeat = makeRef("feature/foo");
    const localOnly = makeRef("local-only");
    const upstreamMain = makeRef("upstream/main", "upstream");
    const originMain = makeRef("origin/main", "origin");
    const forkFeat = makeRef("fork/feature/foo", "fork");
    const upstreamFeat = makeRef("upstream/feature/foo", "upstream");
    const orphanRemote = makeRef("origin/release/v1", "origin");

    const choices = buildBaseRefChoices(
      [localMain, localFeat, localOnly],
      [upstreamMain, originMain, forkFeat, upstreamFeat, orphanRemote],
    );

    expect(choices).toEqual([
      { id: "local:main", label: "main", local: localMain, remote: originMain },
      { id: "local:feature/foo", label: "feature/foo", local: localFeat, remote: forkFeat },
      { id: "local:local-only", label: "local-only", local: localOnly, remote: null },
      { id: "remote:upstream/main", label: "upstream/main", local: null, remote: upstreamMain },
      {
        id: "remote:upstream/feature/foo",
        label: "upstream/feature/foo",
        local: null,
        remote: upstreamFeat,
      },
      {
        id: "remote:origin/release/v1",
        label: "origin/release/v1",
        local: null,
        remote: orphanRemote,
      },
    ]);
  });
});

describe("filterBaseRefChoices", () => {
  it("finds branches for a search with a space as the branch picker does", () => {
    const choices = buildBaseRefChoices(
      [makeRef("fix-login"), makeRef("release")],
      [makeRef("origin/fix-login-page", "origin")],
    );
    expect(filterBaseRefChoices(choices, "fix login").map((choice) => choice.label)).toEqual([
      "fix-login",
      "origin/fix-login-page",
    ]);
  });

  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    const choices = buildBaseRefChoices(
      [
        {
          name: "feature/ΟΣΑ",
          isRemote: false,
          current: false,
          isDefault: false,
          worktreePath: null,
        },
      ],
      [],
    );
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterBaseRefChoices(choices, query).map((choice) => choice.label)).toEqual([
        "feature/ΟΣΑ",
      ]);
    }
  });
});
