import { describe, expect, it, vi } from "vite-plus/test";

import {
  postStudioSave,
  resolveStudioSaveTarget,
  studioBasename,
  studioDirname,
  studioHandoffDocument,
  studioReason,
  studioAgentExport,
  studioSaveNeedsConfirmation,
} from "./studioDocumentLogic";

const document = { environmentId: "env", cwd: "/repo", relativePath: "art/logo.svg" };
const save = { name: "logo.svg", saveAs: false, export: false };

describe("studio paths", () => {
  it("splits either separator", () => {
    expect(studioBasename("art/logo.svg")).toBe("logo.svg");
    expect(studioBasename("art\\logo.svg")).toBe("logo.svg");
    expect(studioBasename("logo.svg")).toBe("logo.svg");
    expect(studioDirname("art/icons/logo.svg")).toBe("art/icons");
    expect(studioDirname("logo.svg")).toBe("");
  });

  it("drops a reason's own closing period", () => {
    expect(studioReason(" This connection saves files up to 50 MB.\n")).toBe(
      "This connection saves files up to 50 MB",
    );
  });
});

describe("resolveStudioSaveTarget", () => {
  it("writes Save over the open document", () => {
    expect(resolveStudioSaveTarget({ document, workspaceRoot: "/other", file: save })).toEqual({
      cwd: "/repo",
      relativePath: "art/logo.svg",
      becomesDocument: false,
    });
  });

  // VectorCraft saves an opened SVG as `logo.vectorcraft` without marking it Save As; writing it
  // over `logo.svg` replaced the user's SVG with the app's own format.
  it("never writes a Save named differently over the open document", () => {
    expect(
      resolveStudioSaveTarget({
        document,
        workspaceRoot: null,
        file: { name: "logo.vectorcraft", saveAs: false, export: false },
      }),
    ).toEqual({ cwd: "/repo", relativePath: "art/logo.vectorcraft", becomesDocument: true });
  });

  it("writes Save As beside the document and adopts it", () => {
    expect(
      resolveStudioSaveTarget({
        document,
        workspaceRoot: null,
        file: { name: "../logo-2.svg", saveAs: true, export: false },
      }),
    ).toEqual({ cwd: "/repo", relativePath: "art/logo-2.svg", becomesDocument: true });
  });

  it("writes an export beside the document without adopting it", () => {
    expect(
      resolveStudioSaveTarget({
        document: { ...document, relativePath: "logo.svg" },
        workspaceRoot: null,
        file: { name: "logo.png", saveAs: false, export: true },
      }),
    ).toEqual({ cwd: "/repo", relativePath: "logo.png", becomesDocument: false });
  });

  it("writes a new file at the workspace root", () => {
    expect(resolveStudioSaveTarget({ document: null, workspaceRoot: "/repo", file: save })).toEqual(
      { cwd: "/repo", relativePath: "logo.svg", becomesDocument: true },
    );
    expect(
      resolveStudioSaveTarget({
        document: null,
        workspaceRoot: "/repo",
        file: { ...save, export: true },
      }),
    ).toEqual({ cwd: "/repo", relativePath: "logo.svg", becomesDocument: false });
  });

  it("has nowhere to write without a workspace or a file name", () => {
    expect(resolveStudioSaveTarget({ document: null, workspaceRoot: null, file: save })).toBe(null);
    expect(
      resolveStudioSaveTarget({
        document,
        workspaceRoot: null,
        file: { name: "art/", saveAs: true, export: false },
      }),
    ).toBe(null);
  });
});

describe("studioSaveNeedsConfirmation", () => {
  it("writes a Save of the open document under its own name unasked", () => {
    expect(studioSaveNeedsConfirmation({ document, file: save })).toBe(false);
  });

  it.each([
    ["Save As", { ...save, saveAs: true }],
    ["Export", { ...save, name: "logo.png", export: true }],
    ["a Save under another name", { ...save, name: "logo.vectorcraft" }],
  ])("asks before %s", (_label, file) => {
    expect(studioSaveNeedsConfirmation({ document, file })).toBe(true);
  });

  it("asks before a Save with no open document, which creates a file", () => {
    expect(studioSaveNeedsConfirmation({ document: null, file: save })).toBe(true);
  });
});

describe("studioAgentExport", () => {
  const film = { ...document, relativePath: "promo/film.fcproj" };
  it.each([
    ["a file under another name than the project", { ...save, name: "film.mp4" }],
    ["a file the app marks as an export", { ...save, name: "film.fcproj", export: true }],
  ])("is %s, sent while an agent's call runs", (_label, file) => {
    expect(studioAgentExport({ document: film, file, agentCall: true })).toBe(true);
  });

  it.each([
    ["no agent call runs", film, { ...save, name: "film.mp4" }, false],
    ["it saves the project itself", film, { ...save, name: "film.fcproj" }, true],
    ["it is a Save As", film, { ...save, name: "cut.fcproj", saveAs: true }, true],
    ["no document is open", null, { ...save, name: "film.mp4" }, true],
  ])("is not when %s", (_label, open, file, agentCall) => {
    expect(studioAgentExport({ document: open, file, agentCall })).toBe(false);
  });
});

describe("studioHandoffDocument", () => {
  it("puts the handed-off file beside the document it came from", () => {
    expect(studioHandoffDocument({ source: document, name: "logo.vectorcraft" })).toEqual({
      environmentId: "env",
      cwd: "/repo",
      relativePath: "art/logo.vectorcraft",
    });
    expect(
      studioHandoffDocument({
        source: { ...document, relativePath: "logo.svg" },
        name: "../x/logo.png",
      }),
    ).toEqual({ environmentId: "env", cwd: "/repo", relativePath: "logo.png" });
  });

  it("has no place for a file that came from no document", () => {
    expect(studioHandoffDocument({ source: null, name: "logo.svg" })).toBeNull();
    expect(studioHandoffDocument({ source: document, name: "art/" })).toBeNull();
  });
});

describe("postStudioSave", () => {
  it("posts the bytes and reads the server's sentence on failure", async () => {
    const bytes = new ArrayBuffer(3);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ relativePath: "out/film (2).mp4" }))
      .mockResolvedValueOnce(
        new Response("This connection saves files up to 50 MB.", { status: 413 }),
      );
    await expect(postStudioSave({ url: "https://h/api/s", bytes, fetch })).resolves.toEqual({
      ok: true,
    });
    expect(fetch).toHaveBeenCalledWith("https://h/api/s", expect.objectContaining({ body: bytes }));
    expect(fetch.mock.contexts[0]).toBeUndefined();
    // A save that keeps existing files says the name it took.
    await expect(postStudioSave({ url: "https://h/api/s", bytes, fetch })).resolves.toEqual({
      ok: true,
      relativePath: "out/film (2).mp4",
    });
    await expect(postStudioSave({ url: "https://h/api/s", bytes, fetch })).resolves.toEqual({
      ok: false,
      status: 413,
      detail: "This connection saves files up to 50 MB.",
    });
  });
});
