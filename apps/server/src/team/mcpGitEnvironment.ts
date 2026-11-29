import { GitCommandError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { gitConfigEnv } from "../vcs/VcsProcess.ts";

export const McpGitEnvironment = Context.Reference<NodeJS.ProcessEnv | null>(
  "t3/team/McpGitEnvironment",
  { defaultValue: () => null },
);

export const isolateTeamMcpPush = Effect.fn("TeamMcpGit.isolatePush")(function* (
  input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly pushes?: boolean | undefined;
  },
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  if (!input.pushes || (yield* McpGitEnvironment) === null) return env;
  const refused = () =>
    new GitCommandError({
      operation: input.operation,
      cwd: input.cwd,
      command: "git",
      argumentCount: input.args.length,
      detail:
        "Team GitHub push refused repository authentication that could bypass your member account. Remove credentials from remote URLs and retry.",
    });
  const hasUnsafeAuthentication = (value: string) => {
    if (/^[a-z0-9+._-]+::/i.test(value)) return true;
    if (!/^(?:https?|ftps?):\/\//i.test(value)) return false;
    try {
      const url = new URL(value);
      return url.username !== "" || url.password !== "";
    } catch {
      return true;
    }
  };
  if (input.args.some(hasUnsafeAuthentication)) return yield* refused();
  const text = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("git", ["config", "--null", "--list", "--includes"], {
          cwd: input.cwd,
          env,
          stdin: "ignore",
          stderr: "ignore",
        }),
      );
      const [output, code] = yield* Effect.all(
        [
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (all, chunk) => all + chunk,
            ),
          ),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (code !== 0 || output.length > 4 * 1024 * 1024) return yield* refused();
      return output;
    }),
  ).pipe(Effect.mapError(() => refused()));
  const isolated = { ...env };
  for (const entry of text.split("\0")) {
    const split = entry.indexOf("\n");
    if (split < 0) continue;
    const key = entry.slice(0, split);
    const value = entry.slice(split + 1);
    const rewrite = /^url\.(.*)\.(?:insteadof|pushinsteadof)$/i.exec(key)?.[1];
    if (
      (/^remote\..*\.(?:url|pushurl)$/i.test(key) && hasUnsafeAuthentication(value)) ||
      (rewrite !== undefined &&
        (hasUnsafeAuthentication(rewrite) || hasUnsafeAuthentication(value)))
    )
      return yield* refused();
    if (
      /^http(?:\..*)?\.(?:extraheader|cookiefile)$/i.test(key) ||
      /^credential(?:\..*)?\.helper$/i.test(key)
    )
      Object.assign(isolated, gitConfigEnv(isolated, key, "", platform));
  }
  return isolated;
});
