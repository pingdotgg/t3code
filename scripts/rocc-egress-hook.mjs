// rocc egress hook, preloaded only by rocc-egress-check.mjs (`node --import`): appends a JSON line to
// $ROCC_EGRESS_LOG for every TCP connect, DNS lookup and fetch() the server makes.
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

const logPath = process.env.ROCC_EGRESS_LOG;

if (logPath) {
  const record = (entry) => {
    try {
      NodeFS.appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
    } catch {
      // A failed write must never change what the server does.
    }
  };

  // Patch the CommonJS objects: namespace bindings are read-only, and Node's own net/dns use these.
  const dns = NodeDns.default;
  const connect = NodeNet.Socket.prototype.connect;
  NodeNet.Socket.prototype.connect = function (...args) {
    // net.connect passes a normalized [options, callback] array; direct calls pass options or (port, host).
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options =
      first !== null && typeof first === "object"
        ? first
        : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    if (options.path === undefined) {
      record({ kind: "socket", host: options.host ?? "localhost", port: options.port });
    }
    return connect.apply(this, args);
  };

  const lookup = dns.lookup;
  dns.lookup = function (hostname, ...rest) {
    record({ kind: "dns", host: hostname });
    return lookup.call(this, hostname, ...rest);
  };
  const lookupPromise = dns.promises.lookup;
  dns.promises.lookup = function (hostname, ...rest) {
    record({ kind: "dns", host: hostname });
    return lookupPromise.call(this, hostname, ...rest);
  };

  const fetch = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    record({ kind: "fetch", url: String(url) });
    return fetch.call(this, input, init);
  };
  NodeModule.syncBuiltinESMExports();
}
