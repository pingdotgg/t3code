import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  GitCommandError,
  type GitCommandFailureReason,
  type VcsOriginInput,
  type VcsOriginResult,
  type VcsRemoteTestFailure,
  type VcsSetOriginInput,
  type VcsSetOriginResult,
  type VcsTestRemoteInput,
  type VcsTestRemoteResult,
} from "@t3tools/contracts";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { isHostedGitRemote } from "@t3tools/shared/git";

import * as GitVcsDriver from "./GitVcsDriver.ts";

const ORIGIN = "origin";
// A host that has not answered by then is no use for pushing either.
const TEST_TIMEOUT_MS = 20_000;
// Without a terminal a credential or passphrase prompt would wait until the timeout.
const NON_INTERACTIVE_ENV = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv;

const TEST_FAILURES: Partial<Record<GitCommandFailureReason, VcsRemoteTestFailure>> = {
  authentication_failed: "authentication",
  host_key_unverified: "host-key",
  remote_unreachable: "not-found",
};

/** The `origin` remote of a project folder: read it, point it somewhere, and test an address. */
export class VcsOrigin extends Context.Service<
  VcsOrigin,
  {
    readonly read: (input: VcsOriginInput) => Effect.Effect<VcsOriginResult, GitCommandError>;
    readonly set: (input: VcsSetOriginInput) => Effect.Effect<VcsSetOriginResult, GitCommandError>;
    readonly test: (input: VcsTestRemoteInput) => Effect.Effect<VcsTestRemoteResult>;
  }
>()("t3/vcs/VcsOrigin") {}

/** `git rev-parse --show-toplevel --show-prefix`: the work tree, and where `cwd` sits in it. */
export function parseWorkTreeLocation(stdout: string): {
  readonly root: string;
  readonly isRoot: boolean;
} | null {
  const [root = "", prefix = ""] = stdout.split("\n");
  return root.trim().length === 0 ? null : { root: root.trim(), isRoot: prefix.trim() === "" };
}

/** `git ls-remote --symref <url> HEAD`: the branch HEAD names, null for an empty repository. */
export function parseRemoteHeadBranch(stdout: string): string | null {
  const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(stdout);
  return match?.[1] ?? null;
}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;

  const failure = (operation: string, cwd: string, detail: string) =>
    new GitCommandError({ operation, command: "git", cwd, detail });

  const locateWorkTree = (operation: string, cwd: string) =>
    git
      .execute({
        operation,
        cwd,
        args: ["rev-parse", "--show-toplevel", "--show-prefix"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 ? parseWorkTreeLocation(result.stdout) : null,
        ),
      );

  const readOriginUrl = (operation: string, cwd: string) =>
    git
      .execute({
        operation,
        cwd,
        // The configured value: `remote get-url` would apply `insteadOf` rewrites.
        args: ["config", "--get", `remote.${ORIGIN}.url`],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) => {
          const url = result.stdout.trim();
          return result.exitCode === 0 && url.length > 0 ? url : null;
        }),
      );

  const read: VcsOrigin["Service"]["read"] = Effect.fn("VcsOrigin.read")(function* (input) {
    const location = yield* locateWorkTree("VcsOrigin.read.workTree", input.cwd);
    if (location === null) return { repositoryRoot: null, isRepositoryRoot: false, url: null };
    return {
      repositoryRoot: location.root,
      isRepositoryRoot: location.isRoot,
      url: location.isRoot
        ? yield* readOriginUrl("VcsOrigin.read.url", input.cwd).pipe(
            // A login in the address stays in the repository's config, not on screen.
            Effect.map((url) => (url === null ? null : withoutRemoteUrlCredentials(url))),
          )
        : null,
    };
  });

  const set: VcsOrigin["Service"]["set"] = Effect.fn("VcsOrigin.set")(function* (input) {
    const url = input.url.trim();
    if (!isHostedGitRemote(url)) {
      return yield* failure(
        "VcsOrigin.set",
        input.cwd,
        "Enter the address of a repository on a host, such as https://github.com/owner/repo.git.",
      );
    }
    const location = yield* locateWorkTree("VcsOrigin.set.workTree", input.cwd);
    if (location !== null && !location.isRoot) {
      // Changing it would move every other project in that repository too.
      return yield* failure(
        "VcsOrigin.set",
        input.cwd,
        `This folder is inside the Git repository at ${location.root}. Set the remote there.`,
      );
    }
    if (location === null) yield* git.initRepo({ cwd: input.cwd });
    const current = location === null ? null : yield* readOriginUrl("VcsOrigin.set.url", input.cwd);
    // The address as read leaves out a login, so saving it back keeps the one configured.
    if (current === null || withoutRemoteUrlCredentials(current) !== url) {
      yield* git.execute({
        operation: "VcsOrigin.set",
        cwd: input.cwd,
        args:
          current === null
            ? ["remote", "add", "--", ORIGIN, url]
            : ["remote", "set-url", "--", ORIGIN, url],
        writesSharedConfig: true,
      });
    }
    yield* git.invalidateRefs(input.cwd);
    return { createdRepository: location === null };
  });

  const test: VcsOrigin["Service"]["test"] = Effect.fn("VcsOrigin.test")(function* (input) {
    const url = input.url.trim();
    if (!isHostedGitRemote(url)) return { failure: "invalid-address", defaultBranch: null };
    return yield* git
      .execute({
        operation: "VcsOrigin.test",
        cwd: input.cwd,
        args: ["ls-remote", "--symref", "--", url, "HEAD"],
        env: NON_INTERACTIVE_ENV,
        timeoutMs: TEST_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024,
      })
      .pipe(
        Effect.map((result): VcsTestRemoteResult => ({
          failure: null,
          defaultBranch: parseRemoteHeadBranch(result.stdout),
        })),
        // Git's own text can echo credentials from the address, so only the kind goes back.
        Effect.catch((error) =>
          Effect.succeed<VcsTestRemoteResult>({
            failure: (error.reason && TEST_FAILURES[error.reason]) ?? "unreachable",
            defaultBranch: null,
          }),
        ),
      );
  });

  return VcsOrigin.of({ read, set, test });
});

export const layer = Layer.effect(VcsOrigin, make);
