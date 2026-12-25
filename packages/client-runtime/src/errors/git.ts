import { GitCommandError, GitManagerError, TextGenerationError } from "@t3tools/contracts/git";
import {
  SourceControlProviderError,
  SourceControlRepositoryError,
} from "@t3tools/contracts/sourceControl";
import * as Schema from "effect/Schema";

const isGitCommandError = Schema.is(GitCommandError);
const isGitActionError = Schema.is(
  Schema.Union([
    GitManagerError,
    SourceControlProviderError,
    SourceControlRepositoryError,
    TextGenerationError,
  ]),
);

// Toasts clamp to a line or a few, so a Git failure shows its detail and reason
// rather than the message's internal operation and cwd prefix. `errorDisplayMessage` and
// `thrownErrorMessage` already apply this.
export function gitCommandErrorDetail(error: unknown): string | null {
  if (isGitActionError(error)) return error.detail;
  if (!isGitCommandError(error)) return null;
  return error.reason === undefined ? error.detail : `${error.detail} (${error.reason})`;
}
