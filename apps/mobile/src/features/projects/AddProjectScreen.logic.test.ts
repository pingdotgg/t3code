import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentId, FilesystemBrowseError } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { newTaskFlowKey } from "../threads/new-task-flow-state";
import {
  chooserDraftKey,
  isMissingBrowsePathFailure,
  resolveAddProjectEnvironment,
  resolveNewProjectLocation,
  isWholeHostLocationPath,
  willCreateBrowsedFolder,
} from "./AddProjectScreen.logic";

const ENVIRONMENT_A = EnvironmentId.make("environment-a");
const ENVIRONMENT_B = EnvironmentId.make("environment-b");

function environment(environmentId: EnvironmentId, connectionState: EnvironmentConnectionPhase) {
  return { environmentId, connectionState };
}

describe("resolveAddProjectEnvironment", () => {
  it("does not redirect an explicit unavailable environment to another environment", () => {
    expect(
      resolveAddProjectEnvironment(
        [environment(ENVIRONMENT_A, "offline"), environment(ENVIRONMENT_B, "connected")],
        ENVIRONMENT_A,
      ),
    ).toBeNull();
  });
});

describe("chooserDraftKey", () => {
  const home = { key: "home", name: "Home" };
  const draftRoute = { key: "thread", name: "Thread", params: { draft: { requestId: "r1" } } };
  const chooser = { key: "chooser", name: "NewTaskProject" };
  const addProject = [
    { key: "add", name: "AddProject" },
    { key: "local", name: "AddProjectLocal" },
  ];
  const flowDraftKeys = new Map([[newTaskFlowKey(draftRoute), "new-task:typed"]]);
  const readFlowDraftKey = (flowKey: string) => flowDraftKeys.get(flowKey) ?? null;

  it("picks the added project for the draft whose chooser opened Add project", () => {
    expect(chooserDraftKey([home, draftRoute, chooser, ...addProject], readFlowDraftKey)).toBe(
      "new-task:typed",
    );
    const savedChooser = { ...chooser, params: { draftId: "new-task:saved" } };
    expect(chooserDraftKey([home, savedChooser, ...addProject], readFlowDraftKey)).toBe(
      "new-task:saved",
    );
  });

  it("picks no draft when Add project opened outside the chooser", () => {
    expect(chooserDraftKey([home, draftRoute, ...addProject], readFlowDraftKey)).toBeNull();
  });
});

const missingFolder = new FilesystemBrowseError({
  partialPath: "/work/new-idea/",
  failure: "read_directory_failed",
  pathMissing: true,
});
const unreadableFolder = new FilesystemBrowseError({
  partialPath: "/root/",
  failure: "read_directory_failed",
});

describe("isMissingBrowsePathFailure", () => {
  it("separates a folder that is not there from one that cannot be read", () => {
    expect(isMissingBrowsePathFailure(missingFolder)).toBe(true);
    expect(isMissingBrowsePathFailure(unreadableFolder)).toBe(false);
    expect(isMissingBrowsePathFailure(new Error("offline"))).toBe(false);
    expect(isMissingBrowsePathFailure(null)).toBe(false);
  });
});

describe("willCreateBrowsedFolder", () => {
  const listed = { isPending: false, failure: null, entryNames: ["Developer", ".config"] };

  it.each([
    {
      name: "a typed folder that is missing",
      input: { ...listed, failure: missingFolder, entryNames: null, filterQuery: "" },
      creates: true,
    },
    {
      name: "a new name in a listed folder",
      input: { ...listed, filterQuery: "new-idea" },
      creates: true,
    },
    {
      name: "a name that only starts like a listed folder",
      input: { ...listed, filterQuery: "Dev" },
      creates: true,
    },
    { name: "the listed folder itself", input: { ...listed, filterQuery: "" }, creates: false },
    { name: "an existing folder", input: { ...listed, filterQuery: "Developer" }, creates: false },
    {
      name: "an existing folder typed in another case",
      input: { ...listed, filterQuery: "developer" },
      creates: false,
    },
    {
      name: "an existing hidden folder",
      input: { ...listed, filterQuery: ".config" },
      creates: false,
    },
    {
      name: "an existing folder Finder stores decomposed",
      input: { ...listed, entryNames: ["Cafe\u0301"], filterQuery: "Caf\u00e9" },
      creates: false,
    },
    {
      name: "a folder that cannot be read",
      input: { ...listed, failure: unreadableFolder, entryNames: null, filterQuery: "" },
      creates: false,
    },
    {
      name: "a listing that has not loaded",
      input: { ...listed, entryNames: null, filterQuery: "new-idea" },
      creates: false,
    },
    {
      name: "the listed folder's parent, as in `/work/..`",
      input: { ...listed, filterQuery: ".." },
      creates: false,
    },
    {
      name: "the listed folder, as in `/work/.`",
      input: { ...listed, filterQuery: "." },
      creates: false,
    },
    {
      name: "`..` under a folder that is missing",
      input: { ...listed, failure: missingFolder, entryNames: null, filterQuery: ".." },
      creates: false,
    },
    {
      name: "a listing that is still loading",
      input: { ...listed, isPending: true, failure: missingFolder, filterQuery: "new-idea" },
      creates: false,
    },
  ])("reports $creates for $name", ({ input, creates }) => {
    expect(willCreateBrowsedFolder(input)).toBe(creates);
  });

  it.each([
    { caseSensitive: false, filterQuery: "developer", creates: false },
    { caseSensitive: true, filterQuery: "developer", creates: true },
    { caseSensitive: true, filterQuery: "Developer", creates: false },
  ])(
    "reports $creates for $filterQuery when caseSensitive is $caseSensitive",
    ({ caseSensitive, filterQuery, creates }) => {
      expect(willCreateBrowsedFolder({ ...listed, filterQuery, caseSensitive })).toBe(creates);
    },
  );

  it("matches a decomposed name exactly on a case-sensitive volume", () => {
    expect(
      willCreateBrowsedFolder({
        ...listed,
        entryNames: ["Cafe\u0301"],
        filterQuery: "Caf\u00e9",
        caseSensitive: true,
      }),
    ).toBe(false);
  });
});

describe("isWholeHostLocationPath", () => {
  it.each([
    { path: "/srv/projects", whole: true },
    { path: "~", whole: true },
    { path: " ~/dev ", whole: true },
    { path: "~\\dev", whole: true },
    { path: "C:\\dev", whole: true },
    { path: "dev", whole: false },
    { path: "dev/client", whole: false },
    { path: "~dev", whole: false },
    { path: "./dev", whole: false },
  ])("reports $whole for $path", ({ path, whole }) => {
    expect(isWholeHostLocationPath(path)).toBe(whole);
  });
});

describe("resolveNewProjectLocation", () => {
  const defaultRoot = "/Users/tester/.t3/projects";

  it.each([null, "", "   ", defaultRoot, `${defaultRoot}/`])(
    "stays on the default root for %j",
    (browsedPath) => {
      expect(resolveNewProjectLocation({ defaultRoot, browsedPath })).toEqual({
        parentPath: defaultRoot,
        customParentPath: null,
      });
    },
  );

  it.each([
    ["/Users/tester/Developer/", "/Users/tester/Developer"],
    ["  ~/Developer  ", "~/Developer"],
    ["~/", "~"],
    ["/", "/"],
  ])("sends %j as the parent %j", (browsedPath, parentPath) => {
    expect(resolveNewProjectLocation({ defaultRoot, browsedPath })).toEqual({
      parentPath,
      customParentPath: parentPath,
    });
  });

  it("matches a Windows default root typed with other slashes and case", () => {
    expect(
      resolveNewProjectLocation({
        defaultRoot: "C:\\Users\\Tester\\.t3\\projects",
        browsedPath: "c:/users/tester/.t3/projects/",
      }).customParentPath,
    ).toBeNull();
  });
});
