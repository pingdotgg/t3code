import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";

import { definition, settings as settingsSchema } from "../shared/definition.ts";

export class CodeCommitCliError extends Schema.TaggedError<CodeCommitCliError>()(
  "CodeCommitCliError",
  {
    operation: Schema.String,
    cwd: Schema.String,
    detail: Schema.String,
    reason: Schema.optional(
      Schema.Literals([
        "missing-cli",
        "authentication",
        "forbidden",
        "not-found",
        "rate-limited",
        "failed",
      ]),
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  get userFacingDetail() {
    return this.detail;
  }
}

const decodeJson = Schema.decodeOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
function failure(stderr: string) {
  if (/throttl|rate exceeded/iu.test(stderr))
    return ["rate-limited", "AWS request limit reached. Try again later."] as const;
  if (
    /config profile|credential|sign.?in|expiredtoken|invalidclienttokenid|sso session/iu.test(
      stderr,
    )
  )
    return ["authentication", "Check the configured AWS profile and credentials."] as const;
  if (/not authorized|accessdenied|forbidden/iu.test(stderr))
    return ["forbidden", "AWS denied access to this operation."] as const;
  if (/not found|does not exist|DoesNotExistException/iu.test(stderr))
    return ["not-found", "AWS resource not found."] as const;
  return ["failed", "AWS CLI request failed."] as const;
}
export const isCodeCommitCliError = Schema.is(CodeCommitCliError);

export interface CodeCommitCommandInput {
  readonly cwd: string;
  readonly region?: string;
  readonly service?: "sts";
  readonly args: ReadonlyArray<string>;
  readonly operation: string;
}

export class CodeCommitCli extends Context.Service<CodeCommitCli>()(
  "@t3tools/source-control-aws-codecommit/server/CodeCommitCli",
  {
    make: Effect.gen(function* () {
      const host = yield* SourceControlHost.SourceControlHost;
      const configuration = host.settings.get.pipe(
        Effect.flatMap((value) => {
          const saved = value.sourceControlHosts[definition.kind];
          const config = readSourceControlHostSettings(settingsSchema, saved);
          // Never silently switch accounts if a saved profile or region is malformed.
          if (
            (saved?.profile !== undefined && saved.profile !== config.profile) ||
            (saved?.region !== undefined && saved.region !== config.region)
          )
            return Effect.fail(
              new CodeCommitCliError({
                operation: "settings",
                cwd: "",
                reason: "authentication",
                detail: "Check the AWS profile and region in source control settings.",
              }),
            );
          return Effect.succeed(config);
        }),
      );
      const run = Effect.fn("CodeCommitCli.run")(function* (input: CodeCommitCommandInput) {
        const { profile, region: defaultRegion } = yield* configuration;
        const region = input.region || defaultRegion;
        const args = [
          "--no-cli-pager",
          "--no-cli-auto-prompt",
          "--output",
          "json",
          ...(profile ? ["--profile", profile] : []),
          ...(region ? ["--region", region] : []),
          input.service ?? "codecommit",
          ...input.args,
        ];
        const result = yield* host.process
          .run({
            operation: input.operation,
            command: "aws",
            args,
            cwd: input.cwd,
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            env: { AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" },
            allowNonZeroExit: true,
          })
          .pipe(
            Effect.mapError((cause) =>
              isMissingExecutable(cause)
                ? new CodeCommitCliError({
                    operation: input.operation,
                    cwd: input.cwd,
                    detail: "Install AWS CLI v2 to use CodeCommit.",
                    reason: "missing-cli",
                    cause,
                  })
                : cause,
            ),
          );
        if (result.exitCode !== 0) {
          const [reason, detail] = failure(result.stderr);
          return yield* new CodeCommitCliError({
            operation: input.operation,
            cwd: input.cwd,
            reason,
            detail,
          });
        }
        const decoded = decodeJson(result.stdout);
        if (decoded._tag === "None") {
          return yield* new CodeCommitCliError({
            operation: input.operation,
            cwd: input.cwd,
            detail: "AWS CLI returned invalid JSON.",
          });
        }
        return decoded.value;
      });
      return { run, configuration };
    }),
  },
) {}

export const layer = Layer.effect(CodeCommitCli, CodeCommitCli.make);

export const codeCommitError = (operation: string, cwd: string, cause: unknown) =>
  new SourceControlProviderError({
    provider: SourceControlProviderKind.make("aws-codecommit"),
    operation,
    cwd,
    detail: isCodeCommitCliError(cause) ? cause.detail : "AWS CodeCommit operation failed.",
    cause,
  });
