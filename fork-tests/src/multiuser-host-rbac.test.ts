/**
 * What each person may do on a machine someone shared with them, and how that ends. The machine is
 * the production server in its own process, linked to the production cloud and reached through its
 * tunnel, over real WebSockets.
 */
// oxlint-disable effecttsgo/node-builtin-import -- plays the people and their browsers, outside the server.
import * as NodeCrypto from "node:crypto";

import {
  epochSeconds,
  type HostConnection,
  type Machine,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import { AuthStandardClientScopes, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  CABRICODE_CLOUD_REVOKE_TYP,
  type CabriCodeGrantAccessLevel,
  type CabriCodeThreadAuthorsSnapshot,
} from "@t3tools/contracts/cabricodeEnvironment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { RELAY_MINT_REQUEST_TYP } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import * as CloudMintSigner from "../../apps/cloud/src/auth/CloudMintSigner.ts";
import {
  type Host,
  makeBrowser,
  type Rpc,
  type SecureCloud,
  startHost,
  startSecureCloud,
} from "../../apps/server/testkit/CabriCodeHost.ts";

type Cloud = SecureCloud["cloud"];
type CloudUser = Awaited<ReturnType<Cloud["signUp"]>>;
/** Starting a server takes a few seconds, and the first request to a new link a few more. */
const SLOW = 60_000;
/** A socket that only the next check of a tunnel, 15 seconds apart, would close is a failure. */
const AT_ONCE_MS = 10_000;

let secure: SecureCloud;
let cloud: Cloud;
let host: Host;
let root: CloudUser;
let owner: CloudUser;
let ownerRpc: Rpc;
let threadId: ThreadId;

const newMember = async (name: string, role = "member") => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  await who.auth("POST", "/api/auth/organization/set-active", { organizationId: owner.orgId });
  return who;
};
const grantsPath = (environmentId: string) =>
  `/v1/admin/orgs/${owner.orgId}/environments/${environmentId}/grants`;
const grant = async (
  who: CloudUser,
  accessLevel: CabriCodeGrantAccessLevel,
  environmentId = host.environmentId,
) => {
  const path = grantsPath(environmentId);
  const input = { subjectType: "user", subjectId: who.id, accessLevel };
  const reply = await owner.api("POST", path, input);
  expect(reply.status, reply.text).toBe(200);
  return `${path}/${reply.json.id}`;
};
const revoke = async (path: string) => {
  expect((await owner.api("DELETE", path)).status).toBe(204);
};
const connectPath = (environmentId = host.environmentId) =>
  `/v1/environments/${environmentId}/connect`;

/** Asks the cloud for a credential and dials the machine it names. */
const askFor = async (who: CloudUser, browser = makeBrowser(cloud, secure.publicOrigin)) => {
  const reply = await (await cloud.dpopClient(who, browser.key))(connectPath());
  expect(reply.status, reply.text).toBe(200);
  return {
    credential: reply.json.credential as string,
    machine: browser.dial(reply.json.endpoint.httpBaseUrl),
  };
};
type Machines = Awaited<ReturnType<typeof askFor>>["machine"];
const enter = async (who: CloudUser, client?: Readonly<Record<string, string>>) => {
  const { credential, machine } = await askFor(who);
  const session = await machine.redeem(credential, undefined, client);
  expect(session.status, session.text).toBe(200);
  const token = session.json.access_token as string;
  return { credential, machine, token, rpc: await machine.openRpc(token) };
};
const sessionReply = ({ machine, token }: { machine: Machines; token: string }) =>
  machine.request("GET", "/api/auth/session", { token });
const sessionOf = async (machine: Machines, token: string) =>
  (await sessionReply({ machine, token })).json as {
    authenticated: boolean;
    permissions?: ReadonlyArray<string>;
  };

const run = Effect.runPromise;
const commandId = () => CommandId.make(NodeCrypto.randomUUID());
const dispatch = ({ client }: Rpc, text: string) => {
  const messageId = MessageId.make(NodeCrypto.randomUUID());
  return client["orchestration.dispatchCommand"]({
    type: "message.dispatch",
    commandId: commandId(),
    createdBy: "user",
    creationSource: "web",
    threadId,
    messageId,
    text,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  }).pipe(Effect.as(messageId));
};
const say = (rpc: Rpc, text: string) => run(dispatch(rpc, text));

/** One harmless request behind each scope. Reads outside a scope and writes are refused alike. */
const ATTEMPTS: Record<string, (rpc: Rpc) => Effect.Effect<unknown, { readonly _tag: string }>> = {
  "orchestration:read": ({ client }) => client["orchestration.getThreadProjection"]({ threadId }),
  "filesystem:read": ({ client }) =>
    client["projects.readFile"]({ cwd: host.workspace, relativePath: "README.md" }),
  "filesystem:write": ({ client }) =>
    client["projects.writeFile"]({ cwd: host.workspace, relativePath: "new.md", contents: "new" }),
  "orchestration:operate": (rpc) => dispatch(rpc, "Go on."),
  "terminal:operate": ({ client }) =>
    client["terminal.open"]({ threadId, terminalId: NodeCrypto.randomUUID(), cwd: host.workspace }),
  "settings:write": ({ client }) => client["server.updateSettings"]({ patch: {} }),
  "providers:manage": ({ client }) => client["tools.agentMcpServers"]({}),
  // Nothing is open, being cloned or running under these names.
  "preview:operate": ({ client }) => client["preview.close"]({ threadId }),
  "source-control:write": ({ client }) =>
    client["projectClone.cancel"]({ projectId: ProjectId.make(NodeCrypto.randomUUID()) }),
  "environment:maintain": ({ client }) =>
    client["server.signalProcess"]({ pid: 2 ** 30, startTimeMs: 0, signal: "SIGINT" }),
  "diagnostics:read": ({ client }) => client["server.getProcessDiagnostics"]({}),
};
/** What reaches past the machine or the thread: what each asks of a grantee, and of its owner. */
const elsewhere = {
  environmentId: EnvironmentId.make("linked-machine"),
  threadId: ThreadId.make("their-thread"),
};
const REACHING: Record<
  string,
  readonly [string, (rpc: Rpc) => Effect.Effect<unknown, { readonly _tag: string }>]
> = {
  "a linked machine's thread": [
    "access:read",
    ({ client }) =>
      client["peerLinks.subscribeThread"]({
        ...elsewhere,
      }).pipe(Stream.runDrain),
  ],
  "the turns before it": [
    "access:read",
    ({ client }) =>
      client["peerLinks.threadHistoryPage"]({
        ...elsewhere,
        cursor: "cursor",
      }),
  ],
  "one of its items": [
    "access:read",
    ({ client }) =>
      client["peerLinks.threadItem"]({
        ...elsewhere,
        itemId: TurnItemId.make("item"),
      }),
  ],
  "the projects of linked machines": [
    "orchestration:operate",
    ({ client }) => client["threadHandoff.options"]({ threadId }),
  ],
  "a repository the owner's account may see": [
    "orchestration:operate",
    ({ client }) =>
      client["sourceControl.lookupRepository"]({
        provider: SourceControlProviderKind.make("github"),
        repository: "acme/secret",
      }),
  ],
  "every folder an agent ran in": [
    "orchestration:operate",
    ({ client }) => client["agentSessions.scan"]({}),
  ],
};
/** Over HTTP: what would let someone stay, or change whose machine it is. */
const OWNERS_ALONE = {
  "access:write": ["/api/auth/pairing-token", {}],
  "relay:write": ["/api/connect/preferences", { publishAgentActivity: false }],
  "relay:configure": [
    "/api/connect/link-proof",
    {
      challenge: "challenge",
      relayIssuer: "https://elsewhere.test",
      endpoint: {
        httpBaseUrl: "http://127.0.0.1:1",
        wsBaseUrl: "ws://127.0.0.1:1/ws",
        providerKind: "cloudflare_tunnel",
      },
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 1 },
    },
  ],
} as const;

const isRefusal = Schema.is(EnvironmentAuthorizationError);
const attempt = async (rpc: Rpc) => {
  const outcomes: Record<string, string> = {};
  for (const [scope, call] of Object.entries(ATTEMPTS)) {
    outcomes[scope] = await run(
      call(rpc).pipe(
        Effect.as("allowed"),
        Effect.catchIf(isRefusal, ({ requiredPermission }) =>
          Effect.succeed(requiredPermission === scope ? "denied" : `needs ${requiredPermission}`),
        ),
      ),
    );
  }
  return outcomes;
};

beforeAll(async () => {
  secure = await startSecureCloud();
  ({ cloud } = secure);
  // The first account of an instance manages it.
  root = await cloud.signUp("Root");
  owner = await cloud.signUp("Olive");
  await cloud.db.execute(`update "user" set role = 'superadmin' where id = '${root.id}'`);
  host = await startHost(secure);
  await host.link(owner);
  // Until its tunnel is up, the cloud answers that it is not.
  ({ rpc: ownerRpc } = await vi.waitFor(() => enter(owner), {
    timeout: AT_ONCE_MS,
    interval: 100,
  }));
  const projectId = ProjectId.make(NodeCrypto.randomUUID());
  await run(
    ownerRpc.client["projects.mutate"]({
      type: "project.create",
      commandId: commandId(),
      projectId,
      title: "Shared",
      workspaceRoot: host.workspace,
    }),
  );
  const launched = await run(
    ownerRpc.client["orchestration.launchThread"]({
      commandId: commandId(),
      projectId,
      title: "Work together",
      modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "multi-turn" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    }),
  );
  threadId = launched.threadId;
}, SLOW);
afterAll(async () => {
  await ownerRpc?.close();
  await host?.goOffline();
  await secure?.stop();
}, SLOW);

describe("each grant level, on the machine itself", () => {
  const OPERATE = [
    "orchestration:read",
    "filesystem:read",
    "filesystem:write",
    "orchestration:operate",
    "terminal:operate",
    "preview:operate",
    "source-control:write",
  ];
  const ALLOWED: Record<CabriCodeGrantAccessLevel, ReadonlyArray<string>> = {
    connect: ["orchestration:read"],
    operate: OPERATE,
    admin: [
      ...OPERATE,
      "settings:write",
      "providers:manage",
      "environment:maintain",
      "diagnostics:read",
    ],
  };

  it.each(["connect", "operate", "admin"] as const)(
    "%s opens exactly what it names",
    async (level) => {
      const guest = await newMember(`Guest-${level}`);
      const path = await grant(guest, level);
      const { machine, token, rpc } = await enter(guest);
      expect(await attempt(rpc)).toEqual(
        Object.fromEntries(
          Object.keys(ATTEMPTS).map((scope) => [
            scope,
            ALLOWED[level].includes(scope) ? "allowed" : "denied",
          ]),
        ),
      );
      for (const [scope, [route, body]] of Object.entries(OWNERS_ALONE)) {
        const reply = await machine.request("POST", route, { token, body });
        expect(reply.status, `${scope}: ${reply.text}`).toBe(403);
        expect(reply.json).toMatchObject({ requiredPermission: scope });
      }
      const { permissions } = await sessionOf(machine, token);
      expect(permissions!.filter((scope) => /^(access|relay):/.test(scope))).toEqual([]);
      await revoke(path);
      await rpc.close();
    },
    SLOW,
  );

  it(
    "M2, L6: reaches no linked machine, and with connect none of the owner's other work",
    async () => {
      /** The scope each call was refused for. Any other end, a missing link say, is past the gate. */
      const refusals = async (rpc: Rpc) =>
        Object.fromEntries(
          await Promise.all(
            Object.entries(REACHING).map(async ([what, [, call]]) => {
              const error = await run(
                call(rpc).pipe(Effect.as(null), Effect.catch(Effect.succeed)),
              );
              return [what, isRefusal(error) ? error.requiredPermission : "allowed"] as const;
            }),
          ),
        );
      const expected = (allowed: ReadonlyArray<string>) =>
        Object.fromEntries(
          Object.entries(REACHING).map(([what, [scope]]) => [
            what,
            allowed.includes(scope) ? "allowed" : scope,
          ]),
        );
      for (const [level, allowed] of [
        ["connect", []],
        ["operate", ["orchestration:operate"]],
        ["admin", ["orchestration:operate"]],
      ] as const) {
        const guest = await newMember(`Reacher-${level}`);
        const path = await grant(guest, level);
        const { rpc } = await enter(guest);
        expect(await refusals(rpc), level).toEqual(expected(allowed));
        await revoke(path);
        await rpc.close();
      }
      expect(await refusals(ownerRpc)).toEqual(expected(["orchestration:operate", "access:read"]));
    },
    SLOW,
  );

  it("cannot be talked up when the credential is redeemed", async () => {
    const guest = await newMember("Greedy");
    const path = await grant(guest, "connect");
    const { credential, machine } = await askFor(guest);
    const greedy = await machine.redeem(credential, "orchestration:read settings:write");
    expect(await sessionOf(machine, greedy.json.access_token)).toMatchObject({
      permissions: ["orchestration:read"],
    });
    const only = await askFor(guest);
    expect((await only.machine.redeem(only.credential, "settings:write")).status).toBe(400);
    // And it is good for one browser alone.
    const thief = makeBrowser(cloud, secure.publicOrigin).dial(`https://${await hostname()}`);
    expect((await thief.redeem((await askFor(guest)).credential)).status).toBe(401);
    await revoke(path);
  });

  it("leaves the owner with everything the cloud ever gave them", async () => {
    expect(new Set(Object.values(await attempt(ownerRpc)))).toEqual(new Set(["allowed"]));
    const { machine, token, rpc } = await enter(owner);
    expect((await sessionOf(machine, token)).permissions).toEqual(AuthStandardClientScopes);
    await rpc.close();
  });
});

/** The public name of the machine's tunnel. */
const hostname = async () => {
  const { endpoint } = (await (await cloud.dpopClient(owner))(connectPath())).json;
  return new URL(endpoint.httpBaseUrl).hostname;
};
/** Signs with the cloud's own key, for what the cloud itself never asks. */
const sendSigned = async (path: string, typ: string, scope: string, claims: object) => {
  const iat = epochSeconds();
  const payload = {
    iss: secure.publicOrigin,
    aud: `t3-env:${host.environmentId}`,
    sub: owner.id,
    jti: NodeCrypto.randomUUID(),
    iat,
    exp: iat + 120,
    environmentId: host.environmentId,
    nonce: NodeCrypto.randomUUID(),
    scope: [scope],
    ...claims,
  };
  const proof = await cloud.run(
    CloudMintSigner.CloudMintSigner.pipe(Effect.flatMap((signer) => signer.sign({ typ, payload }))),
  );
  const send = async () => cloud.send("POST", path, { host: await hostname(), body: { proof } });
  return { send, reply: await send() };
};
const mint = (claims: object) => {
  const { thumbprint: jkt } = makeBrowser(cloud, secure.publicOrigin).key;
  return sendSigned(
    "/api/t3-connect/mint-credential",
    RELAY_MINT_REQUEST_TYP,
    "environment:connect",
    { clientProofKeyThumbprint: jkt, cnf: { jkt }, ...claims },
  );
};
const revokeActor = (claims: object) =>
  sendSigned(
    "/api/cabricode/cloud/revoke-actor",
    CABRICODE_CLOUD_REVOKE_TYP,
    "environment:revoke-actor",
    claims,
  );

describe("a request that names who connects", () => {
  it("is one of four shapes, and refused in any other", async () => {
    const accepted = [
      {},
      { actorUserId: owner.id },
      { actorUserId: "someone", grantAccessLevel: "connect" },
      // Linked the machine, which has another owner now.
      { actorUserId: owner.id, grantAccessLevel: "connect" },
    ];
    const refused = [
      { actorUserId: "someone" },
      { grantAccessLevel: "connect" },
      { grantAccessLevel: "admin" },
      { actorUserId: "someone", grantAccessLevel: "owner" },
      { actorUserId: "", grantAccessLevel: "admin" },
      { actorUserId: " ", grantAccessLevel: "admin" },
      { sub: "someone", actorUserId: "someone" },
    ];
    for (const claims of accepted) {
      const { reply } = await mint(claims);
      expect(reply.status, JSON.stringify(claims)).toBe(200);
    }
    for (const claims of refused) {
      const { reply } = await mint(claims);
      expect(reply.status, JSON.stringify(claims)).toBe(401);
      expect(reply.text).not.toContain('"credential"');
    }
  });

  it("works once, as does one that ends their access", async () => {
    for (const { reply, send } of [
      await mint({ actorUserId: "someone", grantAccessLevel: "connect" }),
      await revokeActor({ actorUserId: "someone" }),
    ]) {
      expect(reply.status, reply.text).toBe(200);
      expect((await send()).status).toBe(409);
    }
    // Neither can stand in for the other, whoever signed it.
    const crossed = await sendSigned(
      "/api/cabricode/cloud/revoke-actor",
      RELAY_MINT_REQUEST_TYP,
      "environment:connect",
      { actorUserId: "someone" },
    );
    expect(crossed.reply.status).toBe(401);
  });
});

describe("what ends someone's access closes their live connection", () => {
  const memberPath = async (who: CloudUser) => {
    const { rows } = (await cloud.db.execute(
      `select id from member where organization_id = '${owner.orgId}' and user_id = '${who.id}'`,
    )) as { rows: Array<{ id: string }> };
    return `/v1/admin/orgs/${owner.orgId}/members/${rows[0]!.id}`;
  };
  const ENDINGS: Record<string, (who: CloudUser, grant: string) => ReturnType<CloudUser["api"]>> = {
    "their grant is revoked": (_, path) => owner.api("DELETE", path),
    "their grant is lowered": (who) =>
      owner.api("POST", grantsPath(host.environmentId), {
        subjectType: "user",
        subjectId: who.id,
        accessLevel: "connect",
      }),
    "they are demoted": async (who) =>
      owner.api("PATCH", `${await memberPath(who)}/role`, { role: "viewer" }),
    "they are removed": async (who) => owner.api("DELETE", await memberPath(who)),
    "they are banned": (who) => root.api("POST", `/v1/admin/users/${who.id}/ban`, {}),
  };

  it.each(Object.keys(ENDINGS))(
    "when %s",
    async (how) => {
      const guest = await newMember(`Live-${Object.keys(ENDINGS).indexOf(how)}`);
      const path = await grant(guest, "operate");
      const { machine, token, rpc } = await enter(guest);
      let open = true;
      void rpc.closed.then(() => (open = false));
      const unspent = await askFor(guest);
      await say(rpc, "Still here.");

      const reply = await ENDINGS[how]!(guest, path);
      expect(reply.status, reply.text).toBeLessThan(300);
      await expect.poll(() => open, { timeout: AT_ONCE_MS }).toBe(false);
      expect((await sessionOf(machine, token)).authenticated).toBe(false);
      const ticket = await machine.request("POST", "/api/auth/websocket-ticket/rpc", { token });
      expect(ticket.status).toBe(401);
      // Nor does a credential they had not used yet let them back in.
      expect((await unspent.machine.redeem(unspent.credential)).status).toBe(401);
      await rpc.close();
      // Nobody else noticed.
      await run(ownerRpc.client["orchestration.getThreadProjection"]({ threadId }));
    },
    SLOW,
  );
});

describe("a dictation socket", () => {
  it("L3: closes with the access of whoever speaks, and takes no one who only reads", async () => {
    const reader = await newMember("Rhea");
    const readerGrant = await grant(reader, "connect");
    const reading = await enter(reader);
    const refused = await reading.machine.openVoice(reading.token);
    const status = await new Promise((resolve) => {
      refused.on("error", () => {});
      refused.on("unexpected-response", (_, response) => resolve(response.statusCode));
    });
    expect(status).toBe(403);

    const speaker = await newMember("Spike");
    const speakerGrant = await grant(speaker, "operate");
    const { machine, token, rpc } = await enter(speaker);
    const voice = await machine.openVoice(token);
    let open = false;
    voice.on("open", () => (open = true));
    voice.on("close", () => (open = false));
    await expect.poll(() => open).toBe(true);
    await revoke(speakerGrant);
    // Silence would close it as well, but only after 15 seconds.
    await expect.poll(() => open, { timeout: AT_ONCE_MS }).toBe(false);
    await revoke(readerGrant);
    await Promise.all([rpc.close(), reading.rpc.close()]);
  });
});

describe("two accounts in one browser", () => {
  it("never get each other's waiting request, though the device key is the same", async () => {
    const local = await host.openLocalRpc();
    const requireApproval = (requireConnectDeviceApproval: boolean) =>
      run(local.client["server.updateSettings"]({ patch: { requireConnectDeviceApproval } }));
    await requireApproval(true);
    const browser = makeBrowser(cloud, secure.publicOrigin);
    const [first, second] = [await newMember("Fay"), await newMember("Sam")];
    const paths = [await grant(first, "admin"), await grant(second, "connect")];

    const asked = await askFor(first, browser);
    // Asking again while it waits is the same request, for the same person only.
    expect((await askFor(first, browser)).credential).toBe(asked.credential);
    const other = await askFor(second, browser);
    expect(other.credential).not.toBe(asked.credential);
    expect((await askFor(owner, browser)).credential).not.toBe(asked.credential);

    expect((await other.machine.redeem(other.credential)).json.code).toBe(
      "connect_approval_pending",
    );
    await requireApproval(false);
    await local.close();
    await Promise.all(paths.map(revoke));
  });
});

describe("a thread several people write in", () => {
  it("says who sent each message, and which are the reader's own", async () => {
    const [ann, bob] = [await newMember("Ann"), await newMember("Bob")];
    const paths = [await grant(ann, "operate"), await grant(bob, "operate")];
    const phone = { client_label: "CabriCode Nitro", client_os: "iOS" };
    const [asAnn, asBob] = [(await enter(ann, phone)).rpc, (await enter(bob)).rpc];
    const fromPhone = await say(asAnn, "From Ann");
    const sent = {
      [fromPhone]: ann.id,
      [await say(asBob, "From Bob")]: bob.id,
      [await say(ownerRpc, "From Olive")]: owner.id,
    };
    const authorsFor = async ({ client }: Rpc) => {
      const [first] = await run(
        client["cabricode.subscribeThreadAuthors"]({ threadId }).pipe(
          Stream.take(1),
          Stream.runCollect,
        ),
      );
      expect(first!.type).toBe("snapshot");
      return (first as { snapshot: CabriCodeThreadAuthorsSnapshot }).snapshot;
    };
    for (const [rpc, reader] of [
      [asAnn, ann],
      [asBob, bob],
      [ownerRpc, owner],
    ] as const) {
      const { authorsByMessageId, authorsByUserId, deviceLabelsByMessageId } =
        await authorsFor(rpc);
      expect(authorsByMessageId).toMatchObject(sent);
      expect(deviceLabelsByMessageId).toEqual({ [fromPhone]: "iOS" });
      for (const [who, name] of [
        [ann, "Ann"],
        [bob, "Bob"],
        [owner, "Olive"],
      ] as const) {
        expect(authorsByUserId[who.id]).toEqual({
          userId: who.id,
          displayName: name,
          self: who === reader,
        });
      }
    }

    // Live, to someone who is already reading.
    const reading = Promise.withResolvers<void>();
    const events = run(
      asBob.client["cabricode.subscribeThreadAuthors"]({ threadId }).pipe(
        Stream.tap(() => Effect.sync(reading.resolve)),
        Stream.take(2),
        Stream.runCollect,
      ),
    );
    await reading.promise;
    const messageId = await say(asAnn, "One more");
    expect((await events)[1]).toEqual({
      type: "attributed",
      messageId,
      author: { userId: ann.id, displayName: "Ann", self: false },
      actorDeviceLabel: "iOS",
    });
    await Promise.all(paths.map(revoke));
    await Promise.all([asAnn.close(), asBob.close()]);
  });
});

describe("guest links, by the policy of the org", () => {
  it(
    "open only as many, for as long, as it allows, and guests write only when it says so",
    async () => {
      const other = await run(
        ownerRpc.client["orchestration.launchThread"]({
          commandId: commandId(),
          projectId: (await run(ownerRpc.client["orchestration.getThreadProjection"]({ threadId })))
            .thread.projectId!,
          title: "Another",
          modelSelection: {
            instanceId: ProviderInstanceId.make("devReplay"),
            model: "multi-turn",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
        }),
      );
      const settings = `/v1/admin/orgs/${owner.orgId}/settings`;
      const allow = async (policy: object) => {
        const reply = await owner.api("PATCH", settings, policy);
        expect(reply.status, reply.text).toBe(200);
      };
      const open = (id = threadId) =>
        run(
          ownerRpc.client["guestShare.create"]({ threadId: id }).pipe(
            Effect.map(({ url, share }) => ({
              url,
              hours: (Date.parse(share.expiresAt) - Date.parse(share.createdAt)) / 3_600_000,
            })),
            Effect.catchTags({ GuestShareCreateError: (error) => Effect.succeed(error.message) }),
          ),
        );
      await run(ownerRpc.client["server.updateSettings"]({ patch: { guestSharingEnabled: true } }));
      expect(await open()).toMatchObject({ hours: expect.closeTo(24, 1) });

      await allow({ maxGuestLinksPerEnv: 1, maxGuestLinkHours: 2 });
      expect(await open(other.threadId)).toMatch(/allows 1 open guest link on each machine/);
      // A new link for the same conversation takes the place of its old one.
      const link = await open();
      expect(link).toMatchObject({ hours: expect.closeTo(2, 1) });

      const { url } = link as { url: string };
      const { host: hostname, hash } = new URL(url);
      const visit = (path: string, options: object) =>
        cloud.send("POST", path, { host: hostname, ...options });
      const joined = await visit("/api/guest/redeem", {
        body: { credential: hash.slice(1), name: "Gus" },
      });
      expect(joined.status, joined.text).toBe(204);
      const cookie = String(joined.headers["set-cookie"]).split(";")[0]!;
      const shareId = hash.slice(1).split(".")[0]!;
      const write = async () => {
        const form = new FormData();
        form.set("shareId", shareId);
        form.set("text", "May I?");
        const request = new Request("http://guest.test", { method: "POST", body: form });
        return visit(`/api/guest/messages?share=${shareId}`, {
          headers: { cookie, "content-type": request.headers.get("content-type")! },
          body: await request.text(),
        });
      };
      const written = await write();
      expect(written.status, written.text).toBeLessThan(300);

      await allow({ allowGuestLinks: false, maxGuestLinksPerEnv: null });
      expect(await open()).toBe("Your organization does not allow guest links.");
      expect(await open(other.threadId)).toBe("Your organization does not allow guest links.");
      const refused = await write();
      expect(refused.json).toMatchObject({ reason: "read_only" });
      await allow({ allowGuestLinks: true, maxGuestLinkHours: null, maxGuestPermission: "read" });
      expect(await open(other.threadId)).toMatchObject({ hours: expect.closeTo(24, 1) });
      expect((await write()).json).toMatchObject({ reason: "read_only" });
      await allow({ maxGuestPermission: "prompt" });
    },
    SLOW,
  );
});

describe("a machine that was offline", () => {
  it(
    "ends every grantee's sessions when it is back, and keeps the owner's",
    async () => {
      const guest = await newMember("Gone");
      const path = await grant(guest, "operate");
      const theirs = await enter(guest);
      const own = await enter(owner);
      await host.goOffline();
      await expect
        .poll(async () => (await sessionReply(theirs)).status, { timeout: AT_ONCE_MS })
        .toBeGreaterThanOrEqual(500);
      // Nobody can tell the machine now, so it has to be told later.
      await revoke(path);
      await host.start();
      // L1: its very first answer already refuses them.
      let first = await sessionReply(theirs);
      await expect
        .poll(async () => (first = await sessionReply(theirs)).status, { timeout: SLOW })
        .toBe(200);
      expect(first.text).toContain('"authenticated":false');
      expect(await sessionOf(own.machine, own.token)).toMatchObject({ authenticated: true });
      await ownerRpc.close();
      ownerRpc = await own.machine.openRpc(own.token);
      await run(ownerRpc.client["orchestration.getThreadProjection"]({ threadId }));
    },
    2 * SLOW,
  );
});

describe("a machine that connects", () => {
  it("L1: serves no visitor until it has answered who may no longer come in", async () => {
    const machine = makeMachine(undefined, secure.publicOrigin);
    const linked = await cloud.link(owner, machine);
    const tunnel = cloud.connectHost(
      machine,
      linked.environmentCredential,
      linked.endpointRuntime!,
    );
    const answer = Promise.withResolvers<{ ended: number }>();
    tunnel.onRevoke = answer.promise;
    const { hostname: name } = await tunnel.next("welcome");
    await expect.poll(() => tunnel.revocations.length).toBe(1);

    const visit = cloud.send("GET", "/visit", { host: name });
    const socket = cloud.openSocket(name, "/ws");
    socket.on("error", () => {});
    // The cloud's own request, sent after theirs, is the first to arrive.
    const asOwner = await cloud.dpopClient(owner);
    const [status] = await Promise.all([
      asOwner(`/v1/environments/${machine.environmentId}/status`),
      tunnel.answerCloud(machine),
    ]);
    expect(status.json).toMatchObject({ status: "online" });
    expect(tunnel.take("http.open")).toBeUndefined();
    expect(tunnel.take("ws.open")).toBeUndefined();

    answer.resolve({ ended: 1 });
    const { path, streamId } = await tunnel.next("http.open");
    expect(path).toBe("/visit");
    tunnel.respond(streamId, "welcome");
    expect((await visit).text).toBe("welcome");
    await tunnel.next("ws.open");
    tunnel.disconnect();
  });

  it("L1: is not shut away when it never answers, and hangs nobody when it leaves", async () => {
    const machine = makeMachine(undefined, secure.publicOrigin);
    const linked = await cloud.link(owner, machine);
    const connect = async () => {
      const tunnel = cloud.connectHost(
        machine,
        linked.environmentCredential,
        linked.endpointRuntime!,
      );
      tunnel.onRevoke = "silence";
      const { hostname: name } = await tunnel.next("welcome");
      return { tunnel, visit: cloud.send("GET", "/visit", { host: name }) };
    };
    const left = await connect();
    left.tunnel.disconnect();
    expect((await left.visit).status).toBe(530);

    const { tunnel, visit } = await connect();
    const { streamId } = await tunnel.next("http.open");
    tunnel.respond(streamId, "welcome");
    expect((await visit).text).toBe("welcome");
    tunnel.disconnect();
  });

  it("L2: is not on record as told when it does not know the request", async () => {
    const { machine, host: tunnel } = await cloud.onlineMachine(owner);
    await expect.poll(() => tunnel.revocations.length).toBe(1);
    const guest = await newMember("Downgraded");
    const path = await grant(guest, "operate", machine.environmentId);
    tunnel.onRevoke = { status: 404 };
    await revoke(path);
    const log = await owner.api(
      "GET",
      `/v1/admin/audit-logs?limit=50&orgId=${owner.orgId}&action=environment.sessions_revoked`,
    );
    const entry = log.json.items.find(
      ({ targetId }: { targetId: string }) => targetId === machine.environmentId,
    );
    expect(entry.metadata).toEqual({
      actorUserId: guest.id,
      revoked: 0,
      delivered: false,
      unsupported: true,
    });
    tunnel.disconnect();
  });
});

/** Enters a machine other than the shared one, as soon as its tunnel is up. */
const connectTo = async (to: Host, who: CloudUser) => {
  const browser = makeBrowser(cloud, secure.publicOrigin);
  const call = await cloud.dpopClient(who, browser.key);
  const reply = await vi.waitFor(
    async () => {
      const answer = await call(connectPath(to.environmentId));
      expect(answer.status, answer.text).toBe(200);
      return answer;
    },
    { timeout: AT_ONCE_MS, interval: 100 },
  );
  const machine = browser.dial(reply.json.endpoint.httpBaseUrl);
  const session = await machine.redeem(reply.json.credential);
  return { browser, machine, token: session.json.access_token as string, reply };
};

describe("a machine whose org is suspended", () => {
  it(
    "comes back by itself for its owner, and its grantees have to enter again",
    async () => {
      const [boss, guest] = [await cloud.signUp("Sue"), await cloud.signUp("Gus")];
      await cloud.join(boss, guest, "member");
      const activate = () =>
        guest.auth("POST", "/api/auth/organization/set-active", { organizationId: boss.orgId });
      await activate();
      const lent = await startHost(secure);
      try {
        await lent.link(boss);
        const own = await connectTo(lent, boss);
        const org = `/v1/admin/orgs/${boss.orgId}`;
        const input = { subjectType: "user", subjectId: guest.id, accessLevel: "operate" };
        const grants = `${org}/environments/${lent.environmentId}/grants`;
        expect((await boss.api("POST", grants, input)).status).toBe(200);
        const theirs = await connectTo(lent, guest);
        expect(await sessionOf(theirs.machine, theirs.token)).toMatchObject({
          authenticated: true,
        });

        expect((await root.api("POST", `${org}/suspend`, {})).status).toBe(200);
        expect((await sessionReply(own)).status).toBe(530);
        expect((await root.api("POST", `${org}/unsuspend`)).status).toBe(200);
        // Nobody restarts it. The first answer it gives already refuses them.
        let first = await sessionReply(theirs);
        await expect
          .poll(async () => (first = await sessionReply(theirs)).status, { timeout: SLOW })
          .toBe(200);
        expect(first.text).toContain('"authenticated":false');
        expect(await sessionOf(own.machine, own.token)).toMatchObject({ authenticated: true });
        // The grant itself was never taken away.
        await activate();
        const again = await connectTo(lent, guest);
        expect(await sessionOf(again.machine, again.token)).toMatchObject({ authenticated: true });
      } finally {
        await lent.goOffline();
      }
    },
    2 * SLOW,
  );
});

describe("a machine that changes hands", () => {
  it(
    "L7: does not take its old owner for the new one",
    async () => {
      const sold = await startHost(secure);
      try {
        await sold.link(owner);
        const old = await connectTo(sold, owner);
        expect(await sessionOf(old.machine, old.token)).toMatchObject({ authenticated: true });
        await sold.asLocalUser("POST", "/api/connect/unlink");

        const buyer = await cloud.signUp("Bianca");
        await sold.link(buyer);
        const theirs = await connectTo(sold, buyer);
        // The same browser and session, at the address the machine has now.
        const again = old.browser.dial(theirs.reply.json.endpoint.httpBaseUrl);
        expect(await sessionOf(again, old.token)).toMatchObject({ authenticated: false });
        expect(await sessionOf(theirs.machine, theirs.token)).toMatchObject({
          authenticated: true,
        });
      } finally {
        await sold.goOffline();
      }
    },
    2 * SLOW,
  );
});

describe("a machine whose answers cannot be trusted with a grantee", () => {
  let machine: Machine;
  let tunnel: HostConnection;
  beforeAll(async () => {
    ({ machine, host: tunnel } = await cloud.onlineMachine(owner));
  });
  afterAll(() => tunnel.disconnect());

  it("from before there were grantees serves its owner alone", async () => {
    const guest = await newMember("Early");
    await grant(guest, "operate", machine.environmentId);
    const [call, callAsOwner] = [await cloud.dpopClient(guest), await cloud.dpopClient(owner)];
    const old = { actorUserId: undefined, grantAccessLevel: undefined };
    for (const forge of [old, { grantAccessLevel: undefined }, { grantAccessLevel: "admin" }]) {
      const [reply] = await Promise.all([
        call(connectPath(machine.environmentId)),
        tunnel.answerCloud(machine, forge),
      ]);
      expect(reply).toMatchObject({ status: 502, json: { reason: "endpoint_response_invalid" } });
      expect(reply.text).not.toContain("pairing-credential");
    }
    const [own] = await Promise.all([
      callAsOwner(connectPath(machine.environmentId)),
      tunnel.answerCloud(machine, old),
    ]);
    expect(own.json.credential).toBe("pairing-credential");
  });

  it.each(["their grant ends", "they sign out"])(
    "that answers after %s hands out nothing",
    async (how) => {
      const guest = await newMember(how === "they sign out" ? "Racer-1" : "Racer-2");
      const path = await grant(guest, "operate", machine.environmentId);
      const pending = (await cloud.dpopClient(guest))(connectPath(machine.environmentId));
      const open = await tunnel.next("http.open");
      await tunnel.next("http.end", open.streamId);
      const chunk = await tunnel.next("http.chunk", open.streamId);
      if (how === "they sign out") {
        expect((await guest.auth("POST", "/api/auth/sign-out", {})).status).toBe(200);
      } else await revoke(path);
      const answer = machine.answerCloud(open.path, Buffer.from(chunk.data).toString());
      tunnel.respond(open.streamId, answer, [["content-type", "application/json"]]);
      const reply = await pending;
      expect(reply.status).toBe(403);
      expect(reply.text).not.toContain("pairing-credential");
    },
  );
});

describe("a machine's own credential", () => {
  it("reads the org it was linked in, and no other of its owner's", async () => {
    const { linked, host: tunnel } = await cloud.onlineMachine(owner);
    const second = await cloud.signUp("Second");
    await cloud.join(second, owner, "owner");
    // Joining made that one active.
    await owner.api("PUT", "/v1/account/active-org", { organizationId: owner.orgId });
    const orgIds = [owner.orgId, second.orgId];
    for (const [index, orgId] of orgIds.entries()) {
      const scope = { key: `ORG${index}`, name: `Org ${index}` };
      const reply = await owner.api("POST", `/v1/orgs/${orgId}/issue-scopes`, scope);
      expect(reply.status, reply.text).toBe(200);
    }
    const seenBy = async (api: CloudUser["api"]) => ({
      orgs: (await api("GET", "/v1/orgs")).json.orgs.map(({ id }: { id: string }) => id),
      scopes: (await api("GET", "/v1/issue-scopes")).json.scopes.map(
        ({ orgId }: { orgId: string }) => orgId,
      ),
      issues: await Promise.all(
        orgIds.map(
          async (_, index) =>
            (
              await api(
                "GET",
                `/v1/issue-scopes/ORG${index}/issues?state=all&involvement=all&sort=created&limit=1`,
              )
            ).status,
        ),
      ),
    });
    const agent = cloud.client({ authorization: `Bearer ${linked.environmentCredential}` });
    expect(await seenBy(agent)).toEqual({
      orgs: [owner.orgId],
      scopes: expect.not.arrayContaining([orgIds[1]]),
      issues: [200, 404],
    });
    const own = await seenBy(owner.api);
    expect(own.orgs).toEqual(expect.arrayContaining(orgIds));
    expect(own.issues).toEqual([200, 200]);
    tunnel.disconnect();
  });
});
