// @effect-diagnostics-next-line nodeBuiltinImport:off -- this portable adapter must not load a second Effect runtime.
import * as NodeCrypto from "node:crypto";
import {
  ACCOUNT_ID,
  RECENT_RETENTION_MS,
  isoAfter,
  EXCLUDED_HANDLES,
  type Cursor,
  type HistoryPage,
  type Page,
  type Post,
  type Sources,
} from "./domain.ts";

export interface Reader {
  streams: (lane: Post["lane"]) => Promise<ReadonlyArray<string>>;
  page: (lane: Post["lane"], query: string, cursor: Cursor) => Promise<Page>;
  post: (postId: string, lane: Post["lane"]) => Promise<Post>;
  contactPage: (cursor: Cursor) => Promise<HistoryPage>;
  history: (post: Post) => Promise<{ complete: boolean; replied: boolean }>;
  sources: () => Promise<Sources>;
  blockedIds: () => Promise<ReadonlyArray<string>>;
  now: () => string;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected text");
  return value;
}
function id(value: unknown): string {
  const result = text(value);
  if (!/^\d+$/.test(result)) throw new Error("Invalid X ID");
  return result;
}
function array(value: unknown): ReadonlyArray<unknown> {
  if (!Array.isArray(value)) throw new Error("Expected a list");
  return value;
}
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

export function createReader(token: string, request: typeof fetch = fetch): Reader {
  // @effect-diagnostics-next-line globalDate:off -- wall clock at the external reader boundary, journaled by the workflow.
  const now = () => new Date().toISOString();
  const get = async (url: string, authenticated = false) => {
    const response = await request(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: authenticated
        ? { Authorization: `Bearer ${token}` }
        : { Accept: "application/json" },
    });
    if (!response.ok) {
      const reset = response.headers.get("x-rate-limit-reset");
      throw new Error(
        `Read failed (${response.status})${reset === null ? "" : `; rate reset ${reset}`}`,
      );
    }
    if (response.body === null) throw new Error("Empty read response");
    const stream = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await stream.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 2_000_000) throw new Error("Read response exceeds 2 MB");
        chunks.push(chunk.value);
      }
    } finally {
      await stream.cancel();
    }
    return Buffer.concat(chunks).toString("utf8");
  };
  const x = async (path: string, parameters: Record<string, string> = {}) => {
    if (token.length === 0) throw new Error("FRAME_X_READ_TOKEN is missing; no X request was made");
    const url = new URL(`https://api.x.com/2/${path}`);
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    const result = object(JSON.parse(await get(url.href, true)));
    if (result.errors !== undefined)
      throw new Error("X returned partial/error results; coverage is incomplete");
    return result;
  };
  const fields = {
    "tweet.fields": "author_id,created_at,conversation_id,referenced_tweets,lang",
    expansions: "author_id",
    "user.fields": "username",
  };
  const user = async (userId: string) => {
    const result = await x(`users/${id(userId)}`);
    return object(result.data);
  };
  const normalize = async (raw: unknown, includes: unknown, lane: Post["lane"]): Promise<Post> => {
    const tweet = object(raw);
    const authorId = id(tweet.author_id);
    const users = includes === undefined ? [] : array(object(includes).users ?? []);
    const author =
      users.map(object).find((candidate) => candidate.id === authorId) ?? (await user(authorId));
    const postId = id(tweet.id);
    const rootId = id(tweet.conversation_id);
    let rootAuthorId: string | null = null;
    let rootHandle: string | null = null;
    if (rootId === postId) {
      rootAuthorId = authorId;
      rootHandle = text(author.username);
    } else {
      try {
        const root = await x(`tweets/${rootId}`, fields);
        const rootTweet = object(root.data);
        rootAuthorId = id(rootTweet.author_id);
        const rootUsers = array(object(root.includes).users).map(object);
        rootHandle = text(rootUsers.find((candidate) => candidate.id === rootAuthorId)?.username);
      } catch {
        // A blocked/deleted root is not a clean thread. Persist it without offering a draft.
        rootAuthorId = null;
        rootHandle = null;
      }
    }
    return {
      id: postId,
      authorId,
      handle: text(author.username),
      text: text(tweet.text),
      language: tweet.lang === undefined ? null : text(tweet.lang),
      createdAt: text(tweet.created_at),
      rootAuthorId,
      rootHandle,
      lane,
    };
  };
  return {
    now,
    streams: async (lane) => {
      if (lane === "outreach")
        return [
          '"Steam Frame" ("my" OR "bought" OR "own" OR "ordered") ("APK" OR "clipboard" OR "files" OR "battery" OR "screenshots") -is:retweet',
          '"Steam Frame" (買った OR 購入 OR 届いた) (APK OR クリップボード OR ファイル OR バッテリー OR スクショ) -is:retweet',
        ];
      const own = await x(`users/${ACCOUNT_ID}/tweets`, {
        max_results: "100",
        start_time: isoAfter(now(), -72 * 60 * 60 * 1000),
      });
      if (object(own.meta).next_token !== undefined)
        throw new Error("Quote discovery exceeds 100 own posts; coverage requires manual backfill");
      return ["mentions", ...array(own.data ?? []).map((post) => `quotes/${id(object(post).id)}`)];
    },
    post: async (postId, lane) => {
      const result = await x(`tweets/${id(postId)}`, fields);
      return normalize(result.data, result.includes, lane);
    },
    blockedIds: async () => {
      const ids = [];
      for (const handle of EXCLUDED_HANDLES) {
        const result = await x(`users/by/username/${handle}`);
        ids.push(id(object(result.data).id));
      }
      return ids;
    },
    page: async (lane, query, cursor) => {
      if (
        lane === "outreach" &&
        cursor.startedAt !== null &&
        Date.parse(now()) - Date.parse(cursor.startedAt) >= RECENT_RETENTION_MS
      )
        throw new Error(
          "Discovery continuation expired; start a new scan to record the coverage gap and reset it",
        );
      const quoteId =
        lane === "mentions" && query.startsWith("quotes/") ? id(query.slice(7)) : null;
      const result = await x(
        quoteId !== null
          ? `tweets/${quoteId}/quote_tweets`
          : lane === "mentions"
            ? `users/${ACCOUNT_ID}/mentions`
            : "tweets/search/recent",
        {
          ...fields,
          max_results: "100",
          ...(lane === "mentions" ? {} : { query }),
          ...(cursor.nextToken === null
            ? {}
            : { [lane === "mentions" ? "pagination_token" : "next_token"]: cursor.nextToken }),
          ...(cursor.startedAt === null || quoteId !== null
            ? {}
            : { start_time: cursor.startedAt }),
        },
      );
      const meta = object(result.meta);
      const posts: Post[] = [];
      for (const raw of array(result.data ?? []))
        posts.push(await normalize(raw, result.includes, lane));
      if (typeof meta.result_count !== "number" || meta.result_count !== posts.length)
        throw new Error("X page is incomplete");
      return { posts, nextToken: meta.next_token === undefined ? null : text(meta.next_token) };
    },
    contactPage: async (cursor) => {
      const result = await x(`users/${ACCOUNT_ID}/tweets`, {
        max_results: "100",
        exclude: "retweets",
        "tweet.fields": "in_reply_to_user_id",
        ...(cursor.sinceId === null ? {} : { since_id: cursor.sinceId }),
        ...(cursor.nextToken === null ? {} : { pagination_token: cursor.nextToken }),
      });
      const posts = array(result.data ?? []).map(object);
      const meta = object(result.meta);
      if (meta.result_count !== posts.length)
        throw new Error("Reply timeline coverage is incomplete");
      const replies = posts
        .filter((post) => post.in_reply_to_user_id !== undefined)
        .map((post) => ({ postId: id(post.id), targetId: id(post.in_reply_to_user_id) }));
      const newestId = posts.reduce<string | null>(
        (newest, post) =>
          newest === null || BigInt(id(post.id)) > BigInt(newest) ? id(post.id) : newest,
        null,
      );
      return {
        replies,
        newestId,
        nextToken: meta.next_token === undefined ? null : text(meta.next_token),
      };
    },
    history: async (post) => {
      if (post.authorId === null) return { complete: false, replied: false };
      const account = await user(ACCOUNT_ID);
      const handle = text(account.username);
      if (id(account.id) !== ACCOUNT_ID || !/^[A-Za-z0-9_]{1,15}$/.test(handle))
        throw new Error("Account identity could not be verified");
      // A recent-search miss cannot establish an all-topic, all-time no-contact rule.
      const result = await x("tweets/search/all", {
        query: `from:${handle} (to:${post.handle} OR @${post.handle} OR to:${post.authorId})`,
        max_results: "10",
        start_time: "2006-03-21T00:00:00Z",
      });
      const count = object(result.meta).result_count;
      if (typeof count !== "number") return { complete: false, replied: false };
      if (count > 0) return { complete: true, replied: true };
      return {
        complete:
          count === 0 &&
          result.meta !== undefined &&
          object(result.meta).next_token === undefined &&
          (result.data === undefined || array(result.data).length === 0),
        replied: false,
      };
    },
    sources: async () => {
      const siteHtml = await get("https://framecontrol.fun/");
      const site = siteHtml
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
        .replace(/<[^>]*>/gu, " ")
        .replace(/&#39;|&apos;/gu, "'")
        .replace(/&quot;/gu, '"')
        .replace(/&amp;/gu, "&")
        .replace(/\s+/gu, " ")
        .trim();
      const release = object(
        JSON.parse(await get("https://api.github.com/repos/saphid/frame-control/releases/latest")),
      );
      if (
        release.draft !== false ||
        release.prerelease !== false ||
        typeof release.published_at !== "string"
      )
        throw new Error("Release is not published stable evidence");
      const notes = text(release.body);
      if (/withdrawn/iu.test(notes)) throw new Error("Release is withdrawn");
      return {
        site,
        release: notes,
        releaseTag: text(release.tag_name),
        releaseUrl: text(release.html_url),
        siteHash: digest(site),
        releaseHash: digest(notes),
        fetchedAt: now(),
      };
    },
  };
}
