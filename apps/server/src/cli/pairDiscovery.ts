import { isSharedAddressSpaceHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const service = "_t3code._tcp.local";

export function pairingAdvertisement(baseUrl: string, address: string | undefined) {
  const url = URL.parse(baseUrl);
  if (
    !url ||
    url.protocol !== "https:" ||
    (url.origin !== baseUrl && url.origin + "/" !== baseUrl) ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net$/i.test(url.hostname) ||
    !address ||
    !isSharedAddressSpaceHost(address)
  )
    return null;
  // NSD needs to resolve the SRV target. Only advertise the tailnet address, never LAN interfaces.
  const label = "t3code-" + address.replaceAll(".", "-");
  const name = label + "." + service;
  const target = label + ".local";
  return [
    { name: service, type: "PTR" as const, data: name },
    {
      name,
      type: "SRV" as const,
      data: { priority: 0, weight: 0, port: Number(url.port || 443), target },
    },
    { name, type: "TXT" as const, data: [Buffer.from("v=1"), Buffer.from("host=" + url.hostname)] },
    { name: target, type: "A" as const, data: address },
  ];
}

const unavailable = Console.warn(
  "Could not advertise this host nearby. You can still enter its Tailscale address.",
);

export const announcePairing = Effect.fn("pair.announcePairing")(
  function* (baseUrl: string, address: string | undefined, expiresAt: DateTime.Utc) {
    const records = pairingAdvertisement(baseUrl, address);
    if (!records) return yield* unavailable;
    const { default: multicastDns } = yield* Effect.tryPromise({
      try: () => import("multicast-dns"),
      catch: () => "unavailable" as const,
    });
    const duration = Math.min(
      300_000,
      DateTime.toEpochMillis(expiresAt) - (yield* Clock.currentTimeMillis),
    );
    if (duration <= 0) return;
    yield* Console.warn(
      "Nearby devices can see this host and its Tailscale address. Ctrl+C stops discovery and leaves the service running.",
    );
    yield* Effect.callback<never, Error>((resume) => {
      const dns = multicastDns();
      const answers = records.map((record) => ({ ...record, ttl: 10 }));
      let ready = false;
      dns.on("error", (error) => {
        dns.destroy();
        resume(Effect.fail(error));
      });
      dns.on("ready", () => {
        ready = true;
        dns.respond({ answers });
      });
      dns.on("query", (packet) => {
        if (
          packet.questions?.some((question) =>
            records.some(
              (record) =>
                question.name.toLowerCase() === record.name &&
                (String(question.type) === "ANY" || question.type === record.type),
            ),
          )
        )
          dns.respond({ answers });
      });
      return Effect.sync(() => {
        if (ready) {
          dns.respond({ answers: records.map((record) => ({ ...record, ttl: 0 })) }, () =>
            dns.destroy(),
          );
        } else {
          dns.destroy();
        }
      });
    }).pipe(Effect.timeoutOption(duration));
  },
  Effect.catch(() => unavailable),
);
