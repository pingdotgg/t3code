import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  RequirementIssueError,
  type IssueSource,
  type RequirementIssueDetail,
  ProjectId,
  SourceControlProviderKind,
  SourceControlProviderError,
  VcsDriverKind,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Projects from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as Providers from "./SourceControlProviderRegistry.ts";
import * as Provider from "@t3tools/source-control-core/server/SourceControlProvider";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Service from "./IssueService.ts";

describe("IssueService", () => {
  it.effect.each([
    ["github.com", "https://github.com/me/fork.git", "origin"],
    ["forge.example.test", "https://forge.example.test/me/fork.git", "origin"],
    ["forge.example.test:8443", "https://forge.example.test:8443/me/fork.git", "origin"],
    ["forge.example.test", "https://forge.example.test/me/fork.git", "origin", true],
    ["github.com", "git@work:me/fork.git", "origin"],
    ["github.com", "git@unresolved.test:me/fork.git", "origin"],
    ["github.com", "file://127.0.0.1/mirror/fork.git", "origin"],
    ["github.com", "https://gitlab.com/me/fork.git", "origin"],
    ["github.com", "https://github.com/me/fork.git", "fork"],
    ["github.com", "https://gitlab.com/me/fork.git", "fork"],
  ] as const)(
    "creates a %s fork issue in the repository offered for %s (remote %s)",
    ([host, remoteUrl, remoteName, legacyAliases]) =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("fork");
        const otherId = ProjectId.make("other-checkout");
        const project = {
          title: "fork",
          workspaceRoot: "/fork",
          scripts: [],
          defaultModelSelection: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        };
        const originHost = remoteUrl.startsWith("https:")
          ? new URL(remoteUrl).host
          : remoteUrl.includes("unresolved.test")
            ? "unresolved.test"
            : host;
        const fork = { remoteName, remoteUrl };
        const provider = fakeSourceControlProvider("github", {
          issueBoard: {
            search: () => Effect.succeed({ issues: [], hasMore: false }),
            read: () => Effect.die("unexpected read"),
            people: () => Effect.die("unexpected people"),
            metadata: () => Effect.die("unexpected metadata"),
            setState: () => Effect.die("unexpected state change"),
            create: ({ source, title }) =>
              Effect.succeed({
                id: "1",
                url: `https://${source.host}/${source.scope}/issues/1`,
                title,
                state: "open",
                stateCategory: "todo",
                type: "",
                assignees: [],
                priority: "",
                updatedAt: "",
              }),
          },
        });
        const github = { kind: provider.kind, name: "GitHub", baseUrl: `https://${host}` };
        const service = yield* Service.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              KeyValueStore.layerMemory,
              NodeCrypto.layer,
              Settings.ServerSettingsService.layerTest(
                legacyAliases
                  ? {
                      issueProjectSources: {
                        [projectId]: [
                          { provider: "github", host, scope: "me/fork" },
                          {
                            provider: "github",
                            host: `${host.toUpperCase()}:443`,
                            scope: "Me/Fork",
                          },
                        ],
                        [otherId]: [{ provider: "github", host, scope: "ME/FORK" }],
                      },
                    }
                  : {},
              ),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                scratchRoot: Effect.succeedNone,
              }),
              Layer.mock(Projects.ProjectService)({
                listShells: () =>
                  Effect.succeed([projectId, otherId].map((id) => ({ ...project, id }))),
                getShell: (id, _cwd, lookup) =>
                  Effect.succeedSome({
                    ...project,
                    id,
                    repositoryIdentity: lookup
                      ? {
                          provider: provider.kind,
                          canonicalKey: `${host}/org/repo`,
                          locator: {
                            source: "git-remote",
                            remoteName: "upstream",
                            remoteUrl: `https://${host}/org/repo.git`,
                          },
                          ...(remoteUrl.startsWith("file:")
                            ? { hasLocalOrigin: true }
                            : remoteName === "origin"
                              ? {
                                  origin: {
                                    canonicalKey: `${originHost}/me/fork`,
                                    remoteUrl,
                                  },
                                }
                              : {}),
                        }
                      : null,
                  }),
              }),
              Layer.mock(Providers.SourceControlProviderRegistry)({
                resolveLink: () => Effect.undefined,
                get: () => Effect.succeed(provider),
                resolveHandle: ({ context }) => {
                  context ??= {
                    ...fork,
                    provider:
                      originHost === "gitlab.com"
                        ? {
                            kind: SourceControlProviderKind.make("gitlab"),
                            name: "GitLab",
                            baseUrl: "https://gitlab.com",
                          }
                        : github,
                  };
                  const anonymous =
                    context?.provider.baseUrl === "https://work" ||
                    context?.provider.baseUrl === "https://unresolved.test";
                  if (context?.provider.kind === "gitlab")
                    return Effect.succeed({
                      provider: fakeSourceControlProvider("gitlab", {}),
                      context,
                    });
                  return Effect.succeed({
                    provider: anonymous ? fakeSourceControlProvider("unknown", {}) : provider,
                    context: {
                      ...context,
                      provider: anonymous ? context.provider : github,
                    },
                  });
                },
              }),
            ),
          ),
        );
        const [listed] = yield* service.sources({ projectIds: [projectId] });
        const [refreshed] = yield* service.sources({ projectIds: [projectId], refresh: true });
        expect(refreshed?.sources).toEqual(listed?.sources);
        if (originHost !== host || remoteUrl.startsWith("file:")) {
          const result = yield* service
            .create({
              projectId,
              provider: "github",
              title: "Fork issue",
              type: "DEVTASK",
              subtype: "",
              body: "",
              assignees: [],
              fields: {},
            })
            .pipe(Effect.result);
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-target" } });
          expect(listed?.sources).toEqual([]);
          return;
        }
        const source = listed!.sources[0]!;
        expect(listed!.sources).toHaveLength(1);
        expect(source.scope).toBe("me/fork");
        expect(source.host).toBe(host);
        const created = yield* service.create({
          provider: "github",
          projectId,
          ...(legacyAliases ? { scope: "mE/fOrK", host: `${host}:443` } : {}),
          title: "Fork issue",
          type: "DEVTASK",
          subtype: "",
          body: "",
          assignees: [],
          fields: {},
        });
        expect(created.url).toBe(`https://${host}/me/fork/issues/1`);
        if (legacyAliases) {
          const result = yield* service.list({
            provider: "github",
            assignee: "all",
            query: "",
            page: 1,
          });
          expect(result.failures).toEqual([]);
          expect(result.groups).toMatchObject([{ source, projectIds: [projectId, otherId] }]);
        }
      }),
  );

  it.effect(
    "retries failed discoveries while persisting empty results across service restarts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-issue-sources-" });
        const projectId = ProjectId.make("project");
        let discoveries = 0;
        const provider = yield* Provider.SourceControlProvider.pipe(
          Effect.provide(
            Layer.mock(Provider.SourceControlProvider)({
              kind: SourceControlProviderKind.make("meituan"),
              repositoryNameFromRemoteUrl: Provider.repositoryPathFromRemoteUrl,
              discoverIssueSources: () => {
                discoveries++;
                return discoveries === 1
                  ? Effect.fail(
                      new SourceControlProviderError({
                        provider: SourceControlProviderKind.make("meituan"),
                        cwd: "/project",
                        operation: "discoverIssueSources",
                        detail: "Temporarily offline",
                      }),
                    )
                  : Effect.succeed(
                      discoveries === 2
                        ? []
                        : [
                            {
                              provider: "meituan" as const,
                              host: "mep.sankuai.com",
                              scope: "6259",
                            },
                          ],
                    );
              },
            }),
          ),
        );
        const create = Service.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              KeyValueStore.layerFileSystem(directory),
              Settings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: true }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                scratchRoot: Effect.succeedNone,
              }),
              Layer.mock(Projects.ProjectService)({
                getShell: () =>
                  Effect.succeedSome({
                    id: projectId,
                    title: "project",
                    workspaceRoot: "/project",
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00Z",
                    updatedAt: "2026-01-01T00:00:00Z",
                  }),
              }),
              Layer.mock(Providers.SourceControlProviderRegistry)({
                resolveLink: () => Effect.undefined,
                resolveHandle: () =>
                  Effect.succeed({
                    provider,
                    context: {
                      provider: {
                        kind: provider.kind,
                        name: "Meituan",
                        baseUrl: "https://git.sankuai.com",
                      },
                      remoteName: "origin",
                      remoteUrl: "https://git.sankuai.com/team/project.git",
                    },
                  }),
              }),
            ),
          ),
        );
        const input = { projectIds: [projectId] };
        const first = yield* create;
        expect((yield* first.sources(input))[0]?.error).toBe(
          "Could not discover issue sources for this repository. Check its issue associations or configure a source in Requirements settings.",
        );
        expect(
          yield* first.read({ provider: "meituan", projectId, id: "1" }).pipe(Effect.flip),
        ).toMatchObject({ operation: "discovery", reason: "unavailable" });
        expect((yield* (yield* create).sources(input))[0]?.error).toBeDefined();
        expect(discoveries).toBe(1);
        yield* TestClock.adjust("31 seconds");
        expect((yield* first.sources(input))[0]?.error).toBeUndefined();
        expect((yield* (yield* create).sources(input))[0]?.sources).toEqual([]);
        yield* TestClock.adjust("365 days");
        const restarted = yield* create;
        expect((yield* restarted.sources(input))[0]?.sources).toEqual([]);
        expect(discoveries).toBe(2);
        const refreshed = yield* restarted.sources({ ...input, refresh: true });
        expect(refreshed[0]?.sources).toEqual([
          { provider: "meituan", host: "mep.sankuai.com", scope: "6259" },
        ]);
        expect(yield* (yield* create).sources(input)).toEqual(refreshed);
        expect(discoveries).toBe(3);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "deduplicates shared sources, isolates failures and resolves targets from fresh settings",
    () =>
      Effect.gen(function* () {
        const projects = [
          "first",
          "shared",
          "offline",
          "invalid",
          "scratch",
          "archived",
          "not-a-repository",
          "discovery-offline",
          "manual-offline",
          "local-folder",
        ].map((name) => ({
          id: ProjectId.make(name),
          title: name,
          workspaceRoot: `/${name}`,
          defaultModelSelection: null,
          scripts: [],
          archivedAt: name === "archived" ? "2026-01-01T00:00:00Z" : null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        }));
        const sources: Record<string, IssueSource[]> = Object.fromEntries(
          projects.slice(0, 4).map((project, index) => [
            project.id,
            [
              {
                provider: "meituan" as const,
                host: "mep.sankuai.com",
                scope: index < 2 ? "1031008" : index === 2 ? "123" : "invalid",
              },
            ],
          ]),
        );
        sources[projects[8]!.id] = [{ provider: "meituan", host: "mep.sankuai.com", scope: "999" }];
        const searched: string[] = [];
        const resolved: string[] = [];
        let discovered = false;
        let movedToGithub = false;
        let discoveries = 0;
        sources[projects[0]!.id]!.push({
          provider: "meituan",
          host: "mep.sankuai.com",
          scope: "456",
        });
        sources[projects[0]!.id]!.push({
          provider: "github",
          host: "github.com",
          scope: "acme/legacy",
        });
        const provider = yield* Provider.SourceControlProvider.pipe(
          Effect.provide(
            Layer.mock(Provider.SourceControlProvider)({
              kind: SourceControlProviderKind.make("meituan"),
              discoverIssueSources: ({ cwd }) => {
                if (cwd === "/discovery-offline")
                  return Effect.fail(
                    new SourceControlProviderError({
                      provider: SourceControlProviderKind.make("meituan"),
                      cwd,
                      operation: "discoverIssueSources",
                      detail: "Temporarily offline",
                    }),
                  );
                discoveries++;
                return Effect.succeed(
                  discovered
                    ? [{ provider: "meituan", host: "mep.sankuai.com", scope: "789" }]
                    : [],
                );
              },
              issueBoard: {
                read: ({ source }) =>
                  Effect.succeed({
                    id: "1",
                    url: "https://mep.sankuai.com/",
                    title: source.scope,
                    state: "",
                    stateCategory: "todo",
                    type: "",
                    assignees: [],
                    priority: "",
                    updatedAt: "",
                    body: "",
                    bodyFormat: "markdown",
                    transitions: [],
                  }),
                people: () => Effect.die("unexpected people"),
                metadata: () => Effect.die("unexpected metadata"),
                create: () => Effect.die("unexpected create"),
                setState: () => Effect.die("unexpected state change"),
                search: ({ source }) => {
                  searched.push(source.scope);
                  return source.scope === "123"
                    ? Effect.fail(
                        new RequirementIssueError({ operation: "search", reason: "unavailable" }),
                      )
                    : Effect.succeed({ issues: [], hasMore: false });
                },
              },
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* Service.IssueService;
          const repoProject = {
            ...projects[0]!,
            repositoryIdentity: {
              provider: SourceControlProviderKind.make("meituan"),
              canonicalKey: "git.sankuai.com/team/shared",
              locator: {
                source: "git-remote" as const,
                remoteName: "origin",
                remoteUrl: "https://git.sankuai.com/team/shared.git",
              },
            },
          };
          expect(
            (yield* service.sources({ projectIds: [ProjectId.make("local-folder")] }))[0],
          ).toEqual({
            projectId: ProjectId.make("local-folder"),
            repository: null,
            sources: [],
            manual: false,
          });
          expect((yield* service.sources({ projectIds: [ProjectId.make("scratch")] }))[0]).toEqual({
            projectId: ProjectId.make("scratch"),
            repository: null,
            sources: [],
            manual: false,
          });
          expect(resolved).not.toContain("/scratch");
          const expectedSpaces = sources[repoProject.id]!.filter(
            (source) => source.provider === "meituan",
          );
          expect((yield* (yield* service.trackerSources).forProject(repoProject)).sources).toEqual(
            expectedSpaces,
          );
          const sidebar = yield* service.trackerSources;
          expect(
            (yield* sidebar.forProject({
              ...repoProject,
              repositoryIdentity: {
                ...repoProject.repositoryIdentity,
                provider: SourceControlProviderKind.make("gitlab"),
                issueRepository: {
                  ...repoProject.repositoryIdentity,
                  provider: SourceControlProviderKind.make("github"),
                },
              },
            })).sources,
          ).toEqual([{ provider: "github", host: "github.com", scope: "acme/legacy" }]);
          expect((yield* service.sources({ projectIds: [repoProject.id] }))[0]?.sources).toEqual(
            expectedSpaces,
          );
          expect(
            (yield* service
              .read({ provider: "github", projectId: repoProject.id, id: "1" })
              .pipe(Effect.flip)).reason,
          ).toBe("invalid-target");
          const result = yield* service.list({
            provider: "meituan",
            assignee: "all",
            query: "",
            page: 1,
          });
          expect(resolved).not.toContain("/scratch");
          expect(resolved).not.toContain("/archived");
          expect(searched.toSorted()).toEqual(["1031008", "123", "456", "999"]);
          expect(discoveries).toBe(1);
          expect(result.groups.map((group) => group.projectIds)).toEqual([
            [projects[0]!.id, projects[1]!.id],
            [projects[0]!.id],
            [projects[8]!.id],
          ]);
          expect(
            (yield* service.read({
              provider: "meituan",
              projectId: projects[0]!.id,
              scope: "456",
              id: "1",
            })).title,
          ).toBe("456");
          expect(
            (yield* service
              .read({
                provider: "meituan",
                projectId: projects[0]!.id,
                scope: "456",
                host: "changed.example",
                id: "1",
              })
              .pipe(Effect.flip)).reason,
          ).toBe("invalid-target");
          expect(
            (yield* service
              .read({ provider: "meituan", projectId: projects[0]!.id, id: "1" })
              .pipe(Effect.flip)).reason,
          ).toBe("invalid-target");
          expect(result.failures).toEqual(
            expect.arrayContaining([
              {
                projectId: projects[2]!.id,
                reason: new RequirementIssueError({ operation: "search", reason: "unavailable" })
                  .message,
              },
              {
                projectId: projects[6]!.id,
                reason:
                  "Could not resolve this project's repository. Check that its workspace exists and is a Git repository.",
              },
              {
                projectId: projects[7]!.id,
                reason:
                  "Could not discover issue sources for this repository. Check its issue associations or configure a source in Requirements settings.",
              },
            ]),
          );
          expect(result.failures).toHaveLength(3);
          expect(
            yield* service.list({
              provider: "meituan",
              projectId: projects[4]!.id,
              assignee: "me",
              query: "",
              page: 1,
            }),
          ).toEqual({ groups: [], failures: [] });
          expect(
            (yield* service
              .read({ provider: "meituan", projectId: ProjectId.make("missing"), id: "1" })
              .pipe(Effect.flip)).reason,
          ).toBe("invalid-target");
          const settings = yield* Settings.ServerSettingsService;
          for (const setting of [
            "meituanIntegrationEnabled",
            "meituanRequirementsEnabled",
          ] as const) {
            yield* settings.updateSettings({ [setting]: false });
            const searches = searched.length;
            const probes = discoveries;
            expect(
              yield* service.list({ provider: "meituan", assignee: "all", query: "", page: 1 }),
            ).toEqual({ groups: [], failures: [] });
            expect(
              (yield* service.sources({ projectIds: [projects[0]!.id], refresh: true }))[0]
                ?.sources,
            ).toEqual([]);
            expect(
              (yield* service
                .read({ provider: "meituan", projectId: projects[0]!.id, scope: "456", id: "1" })
                .pipe(Effect.flip)).reason,
            ).toBe("invalid-target");
            expect(searched).toHaveLength(searches);
            expect(discoveries).toBe(probes);
            yield* settings.updateSettings({ [setting]: true });
            expect(
              (yield* service.read({
                provider: "meituan",
                projectId: projects[0]!.id,
                scope: "456",
                id: "1",
              })).title,
            ).toBe("456");
          }
          yield* settings.updateSettings({ issueProjectSources: { [projects[0]!.id]: [] } });
          expect(
            (yield* service
              .read({ provider: "meituan", projectId: projects[0]!.id, id: "1" })
              .pipe(Effect.flip)).reason,
          ).toBe("invalid-target");
          discovered = true;
          const before = discoveries;
          yield* TestClock.adjust("1 hour");
          yield* service.sources({ projectIds: [projects[0]!.id] });
          expect(discoveries).toBe(before);
          expect(
            (yield* service.sources({ projectIds: [projects[0]!.id], refresh: true }))[0]?.sources,
          ).toEqual([{ provider: "meituan", host: "mep.sankuai.com", scope: "789" }]);
          expect(
            (yield* service.read({
              provider: "meituan",
              projectId: projects[0]!.id,
              scope: "789",
              id: "1",
            })).title,
          ).toBe("789");
          movedToGithub = true;
          const stale = { provider: "meituan" as const, projectId: projects[0]!.id, scope: "789" };
          expect(
            (yield* service
              .create({
                ...stale,
                title: "Test",
                type: "DEVTASK",
                subtype: "",
                body: "",
                assignees: [],
                fields: {},
              })
              .pipe(Effect.flip)).reason,
          ).toBe("invalid-target");
          expect(
            (yield* service.setState({ ...stale, id: "1", state: "done" }).pipe(Effect.flip))
              .reason,
          ).toBe("invalid-target");
        }).pipe(
          Effect.provide(
            Layer.effect(Service.IssueService, Service.make).pipe(
              Layer.provide(Layer.mergeAll(KeyValueStore.layerMemory, NodeCrypto.layer)),
              Layer.provide(
                Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                  namedProjectsRoot: "/projects",
                  scratchRoot: Effect.succeedSome("/scratch"),
                }),
              ),
              Layer.provide(
                Layer.mock(Projects.ProjectService)({
                  getShell: (id, _cwd, refresh) =>
                    Effect.succeed(
                      Option.fromUndefinedOr(projects.find((project) => project.id === id)).pipe(
                        Option.map((project) =>
                          refresh === "refresh" && movedToGithub
                            ? {
                                ...project,
                                repositoryIdentity: {
                                  provider: SourceControlProviderKind.make("github"),
                                  canonicalKey: "github.com/acme/moved",
                                  locator: {
                                    source: "git-remote" as const,
                                    remoteName: "origin",
                                    remoteUrl: "https://github.com/acme/moved.git",
                                  },
                                },
                              }
                            : project,
                        ),
                      ),
                    ),
                  listShells: (options) =>
                    Effect.succeed(
                      projects.filter(
                        (project) =>
                          !options?.projectIds || options.projectIds.includes(project.id),
                      ),
                    ),
                }),
              ),
              Layer.provide(
                Layer.mock(Providers.SourceControlProviderRegistry)({
                  resolveLink: () => Effect.undefined,
                  get: () => Effect.succeed(provider),
                  resolveHandle: ({ cwd }) => {
                    resolved.push(cwd);
                    if (cwd === "/local-folder")
                      return Effect.fail(
                        new SourceControlProviderError({
                          provider: SourceControlProviderKind.make("unknown"),
                          cwd,
                          operation: "detectProvider",
                          detail: "Failed to detect source control provider.",
                          cause: new VcsUnsupportedOperationError({
                            operation: "VcsDriverRegistry.resolve",
                            kind: VcsDriverKind.make("unknown"),
                            detail: "No supported VCS repository was detected.",
                          }),
                        }),
                      );
                    if (
                      ["/scratch", "/archived", "/not-a-repository", "/manual-offline"].includes(
                        cwd,
                      )
                    )
                      return Effect.fail(
                        new SourceControlProviderError({
                          provider: SourceControlProviderKind.make("unknown"),
                          cwd,
                          operation: "detectProvider",
                          detail: "Not a Git repository",
                        }),
                      );
                    return Effect.succeed({
                      provider,
                      context: {
                        provider: {
                          kind: provider.kind,
                          name: "Meituan",
                          baseUrl: "https://git.sankuai.com",
                        },
                        remoteName: "origin",
                        remoteUrl: `https://git.sankuai.com/team/${cwd === "/discovery-offline" ? "discovery-offline" : "shared"}.git`,
                      },
                    });
                  },
                }),
              ),
              Layer.provideMerge(
                Settings.ServerSettingsService.layerTest({
                  issueProjectSources: sources,
                  meituanIntegrationEnabled: true,
                }),
              ),
            ),
          ),
        );
      }),
  );
});

describe("IssueService Meituan cache", () => {
  const projectId = ProjectId.make("project");
  const issueDetail = (
    overrides: Partial<RequirementIssueDetail> = {},
  ): RequirementIssueDetail => ({
    id: "1",
    url: "https://mep.sankuai.com/",
    title: "Issue",
    state: "open",
    stateCategory: "todo",
    type: "",
    assignees: [],
    priority: "",
    updatedAt: "",
    body: "",
    bodyFormat: "markdown",
    transitions: [
      { value: "doing", label: "Doing", category: "DOING" },
      { value: "done", label: "Done", category: "DONE" },
    ],
    ...overrides,
  });

  const makeCachedService = (input: {
    readonly detail: () => RequirementIssueDetail;
    readonly failSetState?: () => boolean;
  }) => {
    const calls = {
      reads: 0,
      setStates: 0,
    };
    const provider = fakeSourceControlProvider("meituan", {
      issueBoard: {
        read: (readInput) =>
          Effect.sync(() => {
            calls.reads++;
            const detail = input.detail();
            return readInput.includeTransitions === false ? { ...detail, transitions: [] } : detail;
          }),
        people: () => Effect.die("unexpected people"),
        metadata: () => Effect.die("unexpected metadata"),
        create: () => Effect.die("unexpected create"),
        setState: () =>
          Effect.suspend(() => {
            calls.setStates++;
            return input.failSetState?.() === true
              ? Effect.fail(
                  new RequirementIssueError({ operation: "setState", reason: "unavailable" }),
                )
              : Effect.void;
          }),
        search: () => Effect.succeed({ issues: [], hasMore: false }),
      },
    });
    const settings = Settings.ServerSettingsService.layerTest({
      meituanIntegrationEnabled: true,
      meituanRequirementsEnabled: true,
      issueProjectSources: {
        [projectId]: [{ provider: "meituan", host: "mep.sankuai.com", scope: "6259" }],
      },
    });
    const sqlite = SqlitePersistence.layerMemory;
    const cache = MeituanExternalStatusCache.layer.pipe(
      Layer.provide(sqlite),
      Layer.provide(settings),
    );
    const layer = Layer.effect(Service.IssueService, Service.make).pipe(
      Layer.provideMerge(cache),
      Layer.provide(
        Layer.mergeAll(
          KeyValueStore.layerMemory,
          NodeCrypto.layer,
          settings,
          Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
            namedProjectsRoot: "/projects",
            scratchRoot: Effect.succeedNone,
          } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
          Layer.succeed(Projects.ProjectService, {
            getShell: () =>
              Effect.succeedSome({
                id: projectId,
                title: "project",
                workspaceRoot: "/project",
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
              }),
          } as unknown as Projects.ProjectService["Service"]),
          Layer.succeed(Providers.SourceControlProviderRegistry, {
            resolveLink: () => Effect.undefined,
            get: () => Effect.succeed(provider),
            resolveHandle: () => Effect.succeed({ provider, context: null }),
          } as unknown as Providers.SourceControlProviderRegistry["Service"]),
        ),
      ),
    );
    return { layer, calls };
  };

  const readInput = {
    provider: "meituan" as const,
    projectId,
    id: "1",
  };

  it.effect(
    "caches done Meituan issues for 10 minutes, ignores legacy is_terminal=1, and detects reopens",
    () => {
      let detail = issueDetail({ state: "closed", stateCategory: "done" });
      const test = makeCachedService({ detail: () => detail });
      return Effect.gen(function* () {
        const service = yield* Service.IssueService;
        const cache = yield* MeituanExternalStatusCache.MeituanExternalStatusCache;
        const initial = yield* service.read(readInput);
        expect(initial.stateCategory).toBe("done");
        expect(test.calls.reads).toBe(1);

        yield* TestClock.adjust(MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS - 1);
        yield* service.read(readInput);
        expect(test.calls.reads).toBe(1);

        detail = issueDetail({ state: "open", stateCategory: "todo" });
        yield* TestClock.adjust(1);
        const reopened = yield* service.read(readInput);
        expect(reopened.stateCategory).toBe("todo");
        expect(test.calls.reads).toBe(2);

        const legacyKey = MeituanExternalStatusCache.meituanMepIssueCacheKey({
          scope: "6259",
          id: "1",
          includeTransitions: true,
        });
        yield* cache.put({
          service: "requirements",
          kind: "mep_issue",
          canonicalKey: legacyKey,
          state: "done",
          isTerminal: true,
          payloadJson: JSON.stringify(issueDetail({ state: "closed", stateCategory: "done" })),
        });
        expect((yield* service.read(readInput)).stateCategory).toBe("done");
        expect(test.calls.reads).toBe(2);
        yield* TestClock.adjust(MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS);
        expect((yield* service.read(readInput)).stateCategory).toBe("todo");
        expect(test.calls.reads).toBe(3);
      }).pipe(Effect.provide(test.layer), Effect.scoped);
    },
  );

  it.effect("expires non-terminal todo and doing issues after 45 seconds", () => {
    let detail = issueDetail({ stateCategory: "todo" });
    const test = makeCachedService({ detail: () => detail });
    return Effect.gen(function* () {
      const service = yield* Service.IssueService;
      yield* service.read(readInput);
      expect(test.calls.reads).toBe(1);
      yield* TestClock.adjust("44 seconds");
      yield* service.read(readInput);
      expect(test.calls.reads).toBe(1);
      yield* TestClock.adjust("1 second");
      yield* service.read(readInput);
      expect(test.calls.reads).toBe(2);

      detail = issueDetail({ stateCategory: "doing" });
      yield* service.read({ ...readInput, forceRefresh: true });
      expect(test.calls.reads).toBe(3);
      yield* TestClock.adjust("44 seconds");
      yield* service.read(readInput);
      expect(test.calls.reads).toBe(3);
      yield* TestClock.adjust("1 second");
      yield* service.read(readInput);
      expect(test.calls.reads).toBe(4);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  });

  it.effect("keeps basic and transitions caches separate", () => {
    const detail = issueDetail();
    const test = makeCachedService({ detail: () => detail });
    return Effect.gen(function* () {
      const service = yield* Service.IssueService;
      const basic = yield* service.read({ ...readInput, includeTransitions: false });
      expect(basic.transitions).toEqual([]);
      expect(test.calls.reads).toBe(1);
      const full = yield* service.read({ ...readInput, includeTransitions: true });
      expect(full.transitions).toHaveLength(2);
      expect(test.calls.reads).toBe(2);
      const basicAgain = yield* service.read({ ...readInput, includeTransitions: false });
      expect(basicAgain.transitions).toEqual([]);
      expect(test.calls.reads).toBe(2);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  });

  it.effect("forceRefresh bypasses cache and cleans stale transitions and tracker variants", () => {
    let detail = issueDetail();
    const test = makeCachedService({ detail: () => detail });
    return Effect.gen(function* () {
      const service = yield* Service.IssueService;
      yield* service.read({ ...readInput, includeTransitions: true });
      expect(test.calls.reads).toBe(1);
      detail = issueDetail({
        title: "Updated",
        stateCategory: "doing",
        transitions: [{ value: "reopened", label: "Reopened", category: "TODO" }],
      });
      const refreshed = yield* service.read({
        ...readInput,
        includeTransitions: false,
        forceRefresh: true,
      });
      expect(refreshed.title).toBe("Updated");
      expect(refreshed.transitions).toEqual([]);
      expect(test.calls.reads).toBe(2);
      const full = yield* service.read({ ...readInput, includeTransitions: true });
      expect(full.transitions.map((transition) => transition.value)).toEqual(["reopened"]);
      expect(test.calls.reads).toBe(3);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  });

  it.effect(
    "invalidates cached issue variants after setState, including outcome-unknown failures",
    () => {
      let detail = issueDetail({ title: "Before" });
      let failSetState = false;
      const test = makeCachedService({
        detail: () => detail,
        failSetState: () => failSetState,
      });
      return Effect.gen(function* () {
        const service = yield* Service.IssueService;
        yield* service.read({ ...readInput, includeTransitions: false });
        expect(test.calls.reads).toBe(1);
        detail = issueDetail({ title: "After" });
        yield* service.setState({ ...readInput, state: "done" });
        expect(test.calls.setStates).toBe(1);
        const updated = yield* service.read({ ...readInput, includeTransitions: false });
        expect(updated.title).toBe("After");
        expect(test.calls.reads).toBe(2);

        detail = issueDetail({ title: "AfterFailure" });
        failSetState = true;
        yield* service.setState({ ...readInput, state: "done" }).pipe(Effect.flip);
        expect(test.calls.setStates).toBe(2);
        const retried = yield* service.read({ ...readInput, includeTransitions: false });
        expect(retried.title).toBe("AfterFailure");
        expect(test.calls.reads).toBe(3);
      }).pipe(Effect.provide(test.layer), Effect.scoped);
    },
  );

  it.effect("forceRefresh with transitions clears the tracker issue cache variant", () => {
    const detail = issueDetail();
    const test = makeCachedService({ detail: () => detail });
    return Effect.gen(function* () {
      const service = yield* Service.IssueService;
      const cache = yield* MeituanExternalStatusCache.MeituanExternalStatusCache;
      const canonicalKey = MeituanExternalStatusCache.meituanMepTrackerIssueCacheKey({
        scope: "6259",
        id: "1",
      });
      yield* cache.put({
        service: "requirements",
        kind: "mep_tracker_issue",
        canonicalKey,
        state: "todo",
        isTerminal: false,
        payloadJson: "{}",
      });
      const readTrackerCache = () =>
        cache.get({
          service: "requirements",
          kind: "mep_tracker_issue",
          canonicalKey,
          ttlMs: MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
        });
      expect(Option.isSome(yield* readTrackerCache())).toBe(true);
      yield* service.read({ ...readInput, includeTransitions: true, forceRefresh: true });
      expect(Option.isNone(yield* readTrackerCache())).toBe(true);
      expect(test.calls.reads).toBe(1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  });
});
