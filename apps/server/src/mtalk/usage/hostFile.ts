import { decodeUsageHostChoice, type UsageHostChoice } from "@t3tools/contracts";
import {
  GitHubRepoWriteError,
  readGitHubRepoFile,
  writeGitHubRepoFile,
} from "@t3tools/shared/mtalk/githubApp";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

const isRepoWriteError = Schema.is(GitHubRepoWriteError);
const filePath = "usage-host.json";
type Repo = { readonly accessToken: string; readonly owner: string; readonly repo: string };

export function usageHostRecord(
  environmentId: UsageHostChoice["environmentId"],
  label: string | null,
  savedAt: string,
): UsageHostChoice {
  return { version: 1, environmentId, label, savedAt };
}
function decode(content: string): UsageHostChoice | null {
  try {
    return Option.getOrNull(decodeUsageHostChoice(JSON.parse(content)));
  } catch {
    return null;
  }
}
export async function readUsageHost(input: Repo, fetchImpl: typeof fetch = fetch) {
  const file = await readGitHubRepoFile({ ...input, filePath }, fetchImpl);
  return file ? decode(file.content) : null;
}
export async function saveUsageHost(
  input: Repo,
  choice: UsageHostChoice,
  fetchImpl: typeof fetch = fetch,
): Promise<UsageHostChoice> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const file = await readGitHubRepoFile({ ...input, filePath }, fetchImpl);
    const previous = file ? decode(file.content) : null;
    // A successful retry is a later save even if the writer's clock is behind.
    const savedAt = DateTime.formatIso(
      DateTime.makeUnsafe(
        Math.max(Date.parse(choice.savedAt), previous ? Date.parse(previous.savedAt) + 1 : 0),
      ),
    );
    const next = { ...choice, savedAt };
    try {
      await writeGitHubRepoFile(
        {
          ...input,
          filePath,
          sha: file?.sha ?? null,
          content: `${JSON.stringify(next, null, 2)}\n`,
          message: "chore(mtalk): save usage host",
        },
        fetchImpl,
      );
      return next;
    } catch (error) {
      if (
        attempt === 0 &&
        isRepoWriteError(error) &&
        (error.status === 409 || error.status === 422)
      )
        continue;
      throw error;
    }
  }
  throw new Error("Usage host save failed.");
}
