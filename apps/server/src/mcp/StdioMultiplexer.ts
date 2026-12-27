// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import * as Predicate from "effect/Predicate";
import type { Connect } from "./StdioMcp.ts";

type Push = Parameters<Connect>[0];
type Message = Parameters<Push>[0];
type Connection = Awaited<ReturnType<Connect>>;

function makeUpstream(connect: Connect) {
  const clients = new Set<Push>();
  const progress = new Map<unknown, { push: Push; token: unknown }>();
  const requests = new Map<unknown, Push>();
  const serverRequests = new Map<string | number, Push>();
  let serial = 0;
  let handshake: Promise<Message> | undefined;
  let connection: Connection | undefined;
  const open = async () => {
    connection = await connect((event) => {
      if (event.method === "notifications/progress") {
        const owner = progress.get(event.params?.progressToken);
        owner?.push({ ...event, params: { ...event.params, progressToken: owner.token } });
        return;
      }
      if (event.id === undefined && event.method?.endsWith("/list_changed")) {
        for (const push of clients) push(event);
        return;
      }
      // A server request without a related call cannot safely be delegated to an arbitrary agent.
      const meta = event.params?._meta;
      const recipient =
        Predicate.isReadonlyObject(meta) && meta.relatedRequestId !== undefined
          ? requests.get(meta.relatedRequestId)
          : clients.size === 1
            ? clients.values().next().value
            : undefined;
      if (recipient) {
        if (event.id !== undefined) serverRequests.set(event.id, recipient);
        recipient(event);
      } else if (event.id !== undefined)
        connection?.send({
          jsonrpc: "2.0",
          id: event.id,
          error: { code: -32601, message: "No unique MCP client for server request." },
        });
    });
    return connection;
  };
  const pending = open();
  return {
    get closed() {
      return connection?.closed === true;
    },
    async attach(push: Push, retire: () => void): Promise<Connection> {
      clients.add(push);
      const upstream = await pending;
      const ids = new Map<unknown, number>();
      let released = false;
      const send = (message: Message) => {
        if (released || message.method === "notifications/initialized") return;
        if (!message.method && message.id !== undefined) {
          if (serverRequests.get(message.id) !== push) return;
          serverRequests.delete(message.id);
        }
        if (message.method === "notifications/cancelled") {
          const id = ids.get(message.params?.requestId);
          if (id !== undefined)
            upstream.send({ ...message, params: { ...message.params, requestId: id } });
          return;
        }
        upstream.send(message);
      };
      const ask: Connection["ask"] = async (message, signal) => {
        if (released || signal?.aborted || ids.has(message.id))
          throw new Error("MCP request unavailable");
        const id = ++serial;
        if (message.method === "initialize") {
          handshake ??= upstream.ask({ ...message, id }).then((reply) => {
            if (reply.result)
              upstream.send({ jsonrpc: "2.0", method: "notifications/initialized" });
            else upstream.close();
            return reply;
          });
          return { ...(await handshake), id: message.id! };
        }
        ids.set(message.id, id);
        requests.set(id, push);
        const meta = message.params?._meta;
        const params = message.params;
        let request = { ...message, id };
        if (Predicate.isReadonlyObject(meta) && meta.progressToken !== undefined) {
          progress.set(id, { push, token: meta.progressToken });
          request = { ...request, params: { ...params, _meta: { ...meta, progressToken: id } } };
        }
        try {
          const reply = await upstream.ask(request, signal);
          return { ...reply, id: message.id! };
        } finally {
          progress.delete(id);
          requests.delete(id);
          ids.delete(message.id);
        }
      };
      return {
        ask,
        send,
        initialize: async (message) => {
          const reply = await ask(message);
          if (!reply.result) throw new Error("MCP initialization failed");
          return reply.result;
        },
        get closed() {
          return released || upstream.closed;
        },
        close() {
          if (released) return;
          released = true;
          clients.delete(push);
          for (const [id, owner] of serverRequests) {
            if (owner !== push) continue;
            serverRequests.delete(id);
            upstream.send({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "MCP client disconnected." },
            });
          }
          for (const id of ids.values()) {
            progress.delete(id);
            requests.delete(id);
            upstream.send({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: id },
            });
          }
          if (!clients.size) {
            retire();
            upstream.close();
          }
        },
      };
    },
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (Predicate.isReadonlyObject(value)) {
    const keys = Object.keys(value).toSorted();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function handshakePartitionKey(message: Message): string {
  if (message.method !== "initialize") return "";
  const params = Predicate.isReadonlyObject(message.params) ? message.params : {};
  return canonicalJson({
    protocolVersion: params.protocolVersion ?? null,
    capabilities: params.capabilities ?? null,
  });
}

export class StdioMultiplexer {
  private readonly upstreams = new Map<string, ReturnType<typeof makeUpstream>>();

  private attachPartition(partitionKey: string, connect: Connect, push: Push): Promise<Connection> {
    let current = this.upstreams.get(partitionKey);
    if (!current || current.closed) {
      current = makeUpstream(connect);
      this.upstreams.set(partitionKey, current);
    }
    const retire = () => {
      if (this.upstreams.get(partitionKey) === current) this.upstreams.delete(partitionKey);
    };
    return current.attach(push, retire).catch((error) => {
      retire();
      throw error;
    });
  }

  share(key: string, connect: Connect): Connect {
    return async (push) => {
      // Partition upstream processes by MCP initialize protocolVersion & capabilities so clients
      // negotiating different protocol versions never receive an incompatible cached handshake.
      let attached: Promise<Connection> | undefined;
      let resolved: Connection | undefined;
      let closedBeforeAttach = false;

      const ensureAttached = (message?: Message): Promise<Connection> => {
        if (attached) return attached;
        if (closedBeforeAttach) return Promise.reject(new Error("MCP connection closed"));
        const partitionKey = `${key}\0${message ? handshakePartitionKey(message) : ""}`;
        attached = this.attachPartition(partitionKey, connect, push).then((conn) => {
          if (closedBeforeAttach) {
            conn.close();
            throw new Error("MCP connection closed");
          }
          resolved = conn;
          return conn;
        });
        return attached;
      };

      const ask: Connection["ask"] = async (message, signal) => {
        const conn = await ensureAttached(message);
        return conn.ask(message, signal);
      };

      const send: Connection["send"] = (message) => {
        if (closedBeforeAttach) return;
        if (resolved) {
          resolved.send(message);
          return;
        }
        if (message.method === "notifications/initialized" && !attached) return;
        void ensureAttached(message).then(
          (conn) => conn.send(message),
          () => {},
        );
      };

      return {
        ask,
        send,
        initialize: async (message) => {
          const reply = await ask(message);
          if (!reply.result) throw new Error("MCP initialization failed");
          return reply.result;
        },
        get closed() {
          return closedBeforeAttach || resolved?.closed === true;
        },
        close() {
          if (closedBeforeAttach) return;
          closedBeforeAttach = true;
          if (resolved) {
            resolved.close();
          } else if (attached) {
            void attached.then(
              (conn) => conn.close(),
              () => {},
            );
          }
        },
      };
    };
  }
}
