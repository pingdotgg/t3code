import * as NodeFSP from "node:fs/promises";

import { type CloudConfig, DEFAULT_CLOUD_URL, defaultTokenFile } from "./config.ts";
import { readVocabulary, type Vocabulary, vocabularyPath } from "./vocabulary.ts";

/** What gils-voice keeps: the vocabulary plus who saved which revision when. */
export type SharedVocabulary = Required<Vocabulary> & {
  readonly savedAt: number;
  readonly author: string;
};

export class VocabularyConflictError extends Error {
  readonly current: SharedVocabulary;
  constructor(current: SharedVocabulary) {
    super(
      `The shared vocabulary moved on to revision ${current.revision}; pull, apply the change again, push.`,
    );
    this.name = "VocabularyConflictError";
    this.current = current;
  }
}

/**
 * One shared vocabulary for every host, kept in gils-voice. Each host caches it in
 * `vocabulary.json`, read per recording, so a host still transcribes with the last copy it saw
 * when the Worker is out of reach.
 */
export class VocabularyClient {
  private readonly cloud: CloudConfig;

  constructor(cloud: CloudConfig = {}) {
    this.cloud = cloud;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = (
      await NodeFSP.readFile(this.cloud.tokenFile ?? defaultTokenFile(), "utf8")
    ).trim();
    return fetch(`${this.cloud.url ?? DEFAULT_CLOUD_URL}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...init.headers,
      },
      signal: AbortSignal.timeout(20_000),
    });
  }

  async fetchShared(): Promise<SharedVocabulary> {
    const response = await this.request("/v1/vocabulary");
    if (!response.ok) throw new Error(`gils-voice vocabulary answered ${response.status}`);
    return (await response.json()) as SharedVocabulary;
  }

  /** Writes the shared copy here when it is newer; true when the file changed. */
  async pull(): Promise<boolean> {
    const shared = await this.fetchShared();
    const local = readVocabulary();
    // Revision 0 means nobody saved one yet: a host keeps its own file rather than an empty one.
    if (shared.revision === 0 || shared.revision === local.revision) return false;
    await writeVocabularyFile({
      prompt: shared.prompt,
      corrections: shared.corrections,
      revision: shared.revision,
    });
    return true;
  }

  /** Saves this host's file as the next shared revision, on top of the one it was pulled from. */
  async push(author: string): Promise<SharedVocabulary> {
    const local = readVocabulary();
    const response = await this.request("/v1/vocabulary", {
      method: "PUT",
      body: JSON.stringify({
        baseRevision: local.revision ?? 0,
        prompt: local.prompt,
        corrections: local.corrections,
        author,
      }),
    });
    const body = (await response.json().catch(() => ({}))) as SharedVocabulary & {
      readonly error?: string;
    };
    if (response.status === 409) throw new VocabularyConflictError(body);
    if (!response.ok) {
      throw new Error(`gils-voice refused the vocabulary: ${body.error ?? response.status}`);
    }
    await writeVocabularyFile({
      prompt: body.prompt,
      corrections: body.corrections,
      revision: body.revision,
    });
    return body;
  }
}

export async function writeVocabularyFile(vocabulary: Vocabulary): Promise<void> {
  const temporary = `${vocabularyPath()}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify(vocabulary, null, 2)}\n`);
  await NodeFSP.rename(temporary, vocabularyPath());
}
