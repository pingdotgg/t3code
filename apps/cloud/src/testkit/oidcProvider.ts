// oxlint-disable effecttsgo/node-builtin-import -- plays the identity provider outside the server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";

export type Forgery = "key" | "nonce" | "audience" | "issuer";

const DISCOVERY_PATH = "/.well-known/openid-configuration";

interface Grant {
  readonly claims: JWTPayload;
  readonly query: URLSearchParams;
  readonly forged?: Forgery;
}

/** An OpenID provider on this machine. `authorize` plays the person who signs in there. */
export const startOidcProvider = async () => {
  const keys = await generateKeyPair("RS256");
  const strangers = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "key-1", alg: "RS256", use: "sig" };
  const grants = new Map<string, Grant>();
  const state = {
    /** Replaces parts of the discovery document. */
    discovery: {} as object,
    /** Answers for the discovery document with a redirect to it. */
    moved: false,
    discoveryRequests: 0,
    tokenRequests: 0,
  };

  const answer = async (request: NodeHttp.IncomingMessage): Promise<object | undefined> => {
    switch (request.url) {
      case DISCOVERY_PATH:
      case "/moved":
        state.discoveryRequests++;
        return {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          id_token_signing_alg_values_supported: ["RS256"],
          ...state.discovery,
        };
      case "/jwks":
        return { keys: [jwk] };
      case "/token": {
        state.tokenRequests++;
        const form = new URLSearchParams(await NodeStreamConsumers.text(request));
        const grant = grants.get(form.get("code") ?? "");
        const challenge = NodeCrypto.createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        if (!grant || grant.query.get("code_challenge") !== challenge) return undefined;
        const { claims, query, forged } = grant;
        const idToken = await new SignJWT({
          nonce: forged === "nonce" ? "another" : (query.get("nonce") ?? undefined),
          ...claims,
        })
          .setProtectedHeader({ alg: "RS256", kid: "key-1" })
          .setIssuer(forged === "issuer" ? "http://evil.test" : issuer)
          .setAudience(forged === "audience" ? "another-client" : query.get("client_id")!)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(forged === "key" ? strangers.privateKey : keys.privateKey);
        return { access_token: "access", token_type: "Bearer", id_token: idToken };
      }
    }
    return undefined;
  };
  const server = NodeHttp.createServer((request, response) => {
    if (state.moved && request.url === DISCOVERY_PATH) {
      response.writeHead(302, { location: "/moved" }).end();
      return;
    }
    void answer(request).then((body) => {
      response.writeHead(body ? 200 : 400, { "content-type": "application/json" });
      response.end(JSON.stringify(body ?? { error: "invalid_grant" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const issuer = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  return {
    issuer,
    state,
    authorize: (url: string, claims: JWTPayload, forged?: Forgery) => {
      const code = NodeCrypto.randomUUID();
      const query = new URL(url).searchParams;
      grants.set(code, { claims, query, ...(forged && { forged }) });
      return { code, state: query.get("state")! };
    },
    stop: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
};
