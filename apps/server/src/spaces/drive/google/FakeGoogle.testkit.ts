// oxlint-disable effecttsgo/node-builtin-import -- the fake verifies PKCE the way Google does, synchronously.
// An in-memory Google: OAuth token endpoint, Drive files and changes, and Docs with revisions and
// UTF-16 index-accurate batchUpdate. It refuses what the real API documents as invalid, and every
// request it does not know, so a wrong request fails the test.
import * as NodeCrypto from "node:crypto";

import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  applyRequest,
  buildDoc,
  type FakeBlock,
  type FakeDoc,
  invalid,
  Refused,
  renderDocument,
} from "./FakeGoogleDocs.testkit.ts";

export type { FakeBlock };

const isRefused = Schema.is(Refused);

const DOC_MIME = "application/vnd.google-apps.document";
const SCOPE = "https://www.googleapis.com/auth/drive.file";

interface FakeFile {
  name: string;
  readonly mimeType: string;
  bytes: Uint8Array;
  trashed: boolean;
  /** Deleted, or access lost. */
  removed: boolean;
  doc?: FakeDoc;
}

export interface FakeFault {
  /** Matched against "METHOD url". */
  readonly match: string | RegExp;
  /** 0 drops the connection. */
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly times?: number;
  /** Do the work, then answer with the fault: a write whose response is lost. */
  readonly afterApply?: boolean;
  /** Runs before the request is handled, for edits that race it. */
  readonly before?: () => void;
}

const randomText = () => NodeCrypto.randomBytes(12).toString("base64url");

export function makeFakeGoogle(
  app = { clientId: "fake-client-id", clientSecret: "fake-client-secret" },
) {
  const files = new Map<string, FakeFile>();
  const images = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const changeLog: Array<string> = [];
  const accounts = new Map<string, string>();
  const codes = new Map<
    string,
    { redirectUri: string; challenge: string; account: string; scope: string }
  >();
  const refreshTokens = new Map<string, string>();
  const accessTokens = new Map<string, string>();
  const faults: Array<FakeFault & { left: number }> = [];
  const requests: Array<{
    method: string;
    url: string;
    authorization: string | null;
    body: string;
  }> = [];

  const file = (id: string) => {
    const found = files.get(id);
    if (found === undefined || found.removed)
      throw new Refused({ status: 404, reason: "NOT_FOUND", message: "File not found." });
    return found;
  };
  const docFile = (id: string) => {
    const found = file(id);
    if (found.doc === undefined) throw invalid("Not a Google Doc.");
    return found as FakeFile & { doc: FakeDoc };
  };
  const metadata = (id: string, found: FakeFile) => ({
    id,
    name: found.name,
    mimeType: found.mimeType,
    ...(found.doc === undefined ? { size: String(found.bytes.byteLength) } : {}),
    trashed: found.trashed,
    webViewLink: `https://docs.google.com/document/d/${id}/edit`,
  });

  /** All requests or none, at a new revision. */
  const apply = (id: string, batch: ReadonlyArray<unknown>) => {
    const found = docFile(id);
    const draft: FakeDoc = {
      atoms: found.doc.atoms.map((atom) => structuredClone(atom)),
      revision: found.doc.revision + 1,
      lists: new Map(found.doc.lists),
      images: found.doc.images,
    };
    for (const request of batch) applyRequest(draft, request);
    found.doc = draft;
    changeLog.push(id);
    return `rev-${draft.revision}`;
  };

  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const oauthError = (error: string, status = 400) => json({ error }, status);

  const issueAccess = (account: string) => {
    const token = `access-${randomText()}`;
    accessTokens.set(token, account);
    return token;
  };

  const token = (form: URLSearchParams) => {
    if (form.get("client_id") !== app.clientId || form.get("client_secret") !== app.clientSecret)
      return oauthError("invalid_client", 401);
    if (form.get("grant_type") === "refresh_token") {
      const account = refreshTokens.get(form.get("refresh_token") ?? "");
      return account === undefined
        ? oauthError("invalid_grant")
        : json({ access_token: issueAccess(account), expires_in: 3600, scope: SCOPE });
    }
    const code = form.get("code") ?? "";
    const grant = codes.get(code);
    codes.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    if (
      grant === undefined ||
      grant.redirectUri !== form.get("redirect_uri") ||
      grant.challenge !== NodeCrypto.createHash("sha256").update(verifier).digest("base64url")
    )
      return oauthError("invalid_grant");
    const refresh = `refresh-${randomText()}`;
    refreshTokens.set(refresh, grant.account);
    return json({
      access_token: issueAccess(grant.account),
      expires_in: 3600,
      refresh_token: refresh,
      scope: grant.scope,
    });
  };

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const method = request.method;
    if (url.href === "https://oauth2.googleapis.com/token" && method === "POST")
      return token(new URLSearchParams(await request.text()));
    if (url.href === "https://oauth2.googleapis.com/revoke" && method === "POST") {
      const value = new URLSearchParams(await request.text()).get("token") ?? "";
      const account = refreshTokens.get(value);
      if (account === undefined) return oauthError("invalid_token");
      for (const [key, owner] of refreshTokens) if (owner === account) refreshTokens.delete(key);
      for (const [key, owner] of accessTokens) if (owner === account) accessTokens.delete(key);
      return json({});
    }
    if (url.hostname.endsWith(".googleusercontent.com")) {
      const image = images.get(url.href);
      return image === undefined
        ? json({}, 404)
        : new Response(new Uint8Array(image.bytes), {
            headers: { "content-type": image.contentType },
          });
    }
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const account = accessTokens.get(bearer);
    if (account === undefined)
      return json({ error: { code: 401, status: "UNAUTHENTICATED" } }, 401);

    if (url.hostname === "docs.googleapis.com") {
      const match = /^\/v1\/documents\/([\w-]+)(:batchUpdate)?$/.exec(url.pathname);
      if (match === null) return json({ error: { code: 404 } }, 404);
      const id = match[1]!;
      const found = docFile(id);
      if (match[2] === undefined && method === "GET") {
        const rendered = renderDocument(id, found.name, found.doc);
        if (url.searchParams.get("includeTabsContent") !== "true") return json(rendered);
        const { body, lists, inlineObjects, namedRanges, ...rest } = rendered;
        const documentTab = { body, lists, inlineObjects, namedRanges };
        return json({ ...rest, tabs: [{ tabProperties: { tabId: "t.0" }, documentTab }] });
      }
      const body = (await request.json()) as {
        requests: Array<unknown>;
        writeControl?: { requiredRevisionId?: string };
      };
      const required = body.writeControl?.requiredRevisionId;
      if (required !== undefined && required !== `rev-${found.doc.revision}`)
        throw invalid("The required revision ID does not match the latest revision.");
      return json({
        documentId: id,
        replies: body.requests.map(() => ({})),
        writeControl: { requiredRevisionId: apply(id, body.requests) },
      });
    }

    if (url.hostname === "www.googleapis.com") {
      const path = url.pathname.replace(/^\/drive\/v3/, "");
      if (path === "/about")
        return json({ user: { permissionId: account, displayName: accounts.get(account) } });
      if (path === "/changes/startPageToken")
        return json({ startPageToken: String(changeLog.length + 1) });
      if (path === "/changes") {
        const from = Number(url.searchParams.get("pageToken")) - 1;
        const size = Number(url.searchParams.get("pageSize") ?? 100);
        const slice = changeLog.slice(from, from + size);
        const next = from + slice.length;
        return json({
          changes: slice.map((fileId) => {
            const found = files.get(fileId)!;
            return found.removed
              ? { fileId, removed: true }
              : { fileId, removed: false, file: metadata(fileId, found) };
          }),
          ...(next < changeLog.length
            ? { nextPageToken: String(next + 1) }
            : { newStartPageToken: String(next + 1) }),
        });
      }
      const match = /^\/files\/([\w-]+)$/.exec(path);
      if (match !== null) {
        const found = file(match[1]!);
        return url.searchParams.get("alt") === "media"
          ? new Response(new Uint8Array(found.bytes), {
              headers: { "content-type": found.mimeType },
            })
          : json(metadata(match[1]!, found));
      }
    }
    return json({ error: { code: 404 } }, 404);
  };

  const respond = async (request: Request) => {
    try {
      return await handle(request);
    } catch (error) {
      if (!isRefused(error)) throw error;
      return json(
        { error: { code: error.status, status: error.reason, message: error.message } },
        error.status,
      );
    }
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const line = `${request.method} ${request.url}`;
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: await request.clone().text(),
    });
    const fault = faults.find(
      (candidate) =>
        candidate.left > 0 &&
        (typeof candidate.match === "string"
          ? line.includes(candidate.match)
          : candidate.match.test(line)),
    );
    if (fault === undefined) return respond(request);
    fault.left--;
    fault.before?.();
    if (fault.status === undefined) return respond(request);
    if (fault.afterApply) await respond(request);
    if (fault.status === 0) throw new TypeError("fetch failed");
    return json(fault.body ?? {}, fault.status, fault.headers);
  };

  return {
    app,
    fetch,
    /** An `HttpClient` that reaches only this fake. */
    // Fresh: a layer memoised elsewhere in a test would keep the fake fetch.
    layer: Layer.fresh(FetchHttpClient.layer).pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    ),
    requests,
    fail: (fault: FakeFault) => void faults.push({ ...fault, left: fault.times ?? 1 }),
    /** Consents on the sign-in page and returns where the browser is sent. */
    authorize: (
      authorizationUrl: string,
      options: {
        readonly accountId?: string;
        readonly pickedFileIds?: ReadonlyArray<string>;
        readonly error?: string;
        readonly scope?: string;
      } = {},
    ) => {
      const asked = new URL(authorizationUrl).searchParams;
      const redirect = new URL(asked.get("redirect_uri")!);
      redirect.searchParams.set("state", asked.get("state")!);
      if (options.error !== undefined) {
        redirect.searchParams.set("error", options.error);
        return redirect.href;
      }
      const account = options.accountId ?? "account-1";
      accounts.set(account, `Test ${account}`);
      const code = `code-${randomText()}`;
      codes.set(code, {
        redirectUri: asked.get("redirect_uri")!,
        challenge: asked.get("code_challenge")!,
        account,
        scope: options.scope ?? SCOPE,
      });
      redirect.searchParams.set("code", code);
      if (options.pickedFileIds !== undefined)
        redirect.searchParams.set("picked_file_ids", options.pickedFileIds.join(","));
      return redirect.href;
    },
    /** Signs an account in without a browser and returns its tokens. */
    grant: (accountId = "account-1") => {
      accounts.set(accountId, `Test ${accountId}`);
      const refreshToken = `refresh-${randomText()}`;
      refreshTokens.set(refreshToken, accountId);
      return { refreshToken, accessToken: issueAccess(accountId) };
    },
    revokeGrants: () => {
      refreshTokens.clear();
      accessTokens.clear();
    },
    expireAccessTokens: () => accessTokens.clear(),
    addDocument: (id: string, name: string, blocks: ReadonlyArray<FakeBlock>) => {
      files.set(id, {
        name,
        mimeType: DOC_MIME,
        bytes: new Uint8Array(),
        trashed: false,
        removed: false,
        doc: buildDoc(blocks),
      });
    },
    addFile: (id: string, name: string, mimeType: string, bytes: Uint8Array) => {
      files.set(id, { name, mimeType, bytes, trashed: false, removed: false });
    },
    addImage: (contentUri: string, bytes: Uint8Array, contentType = "image/png") => {
      images.set(contentUri, { bytes, contentType });
    },
    document: (id: string) => {
      const found = docFile(id);
      return renderDocument(id, found.name, found.doc);
    },
    /** The body's text, table structure left out. */
    text: (id: string) =>
      docFile(id)
        .doc.atoms.map((atom) => (atom.t === "ch" ? atom.ch : ""))
        .join(""),
    /** An edit made in Google Docs, with the same requests the API takes. */
    edit: (id: string, batch: ReadonlyArray<unknown>) => apply(id, batch),
    trash: (id: string, trashed = true) => {
      file(id).trashed = trashed;
      changeLog.push(id);
    },
    remove: (id: string) => {
      file(id).removed = true;
      changeLog.push(id);
    },
  };
}

export type FakeGoogle = ReturnType<typeof makeFakeGoogle>;
