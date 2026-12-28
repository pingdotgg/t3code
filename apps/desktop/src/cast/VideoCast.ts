// oxlint-disable effecttsgo/node-builtin-import -- The OS interface and subnet determine which mDNS replies can be selected.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeTimers from "node:timers";
import Bonjour from "bonjour-service";

import type { VideoCastCommand, VideoCastEvent } from "@t3tools/contracts/ipc";
import { CastChannel } from "./CastChannel.ts";
import { CastReceiver } from "./CastReceiver.ts";
import { CastStream, type CastRoute } from "./CastStream.ts";

type Send = (event: VideoCastEvent) => void;
type Found = (device: CastRoute & { name: string }) => void;
type Scan = (found: Found, done: (ok: boolean) => void) => () => void;

const discover: Scan = (found, done) => {
  const scans: Array<() => void> = [];
  let failed = 0;
  const seen = new Set<string>();
  for (const interfaces of Object.values(NodeOS.networkInterfaces())) {
    for (const iface of interfaces ?? []) {
      const local = iface.address;
      if (iface.family !== "IPv4" || iface.internal || !iface.cidr || local.startsWith("169.254."))
        continue;
      const prefix = Number(iface.cidr.split("/")[1]);
      if (prefix < 1 || prefix > 31) continue;
      const subnet = new NodeNet.BlockList();
      subnet.addSubnet(local, prefix);
      const options = { interface: local, bind: "0.0.0.0", disableIPv6: true };
      let reported = false;
      const service = new Bonjour(options, () => {
        if (!reported) failed++;
        reported = true;
      });
      const browser = service.find({ type: "googlecast" }, (device) => {
        const address = device.referer?.address;
        // Use the announcing peer, never an arbitrary advertised hostname or renderer-supplied IP.
        if (
          !address ||
          !NodeNet.isIPv4(address) ||
          address === local ||
          !subnet.check(address) ||
          !device.addresses?.includes(address) ||
          device.port !== 8009 ||
          !(Number(device.txt?.ca) & 1) ||
          seen.has(address) ||
          seen.size >= 64
        )
          return;
        const friendly: unknown = device.txt?.fn;
        const name = (typeof friendly === "string" ? friendly : device.name).trim().slice(0, 128);
        if (!name) return;
        seen.add(address);
        found({ name, address, local });
      });
      // oxlint-disable-next-line effecttsgo/global-timers -- The mDNS browser owns and cancels its single retry.
      const refresh = NodeTimers.setTimeout(() => browser.update(), 1300);
      scans.push(() => {
        NodeTimers.clearTimeout(refresh);
        browser.stop();
        service.destroy();
      });
    }
  }
  // oxlint-disable-next-line effecttsgo/global-timers -- A bounded mDNS scan lives outside an Effect fiber.
  const timer = NodeTimers.setTimeout(() => done(seen.size > 0 || scans.length > failed), 4000);
  return () => {
    NodeTimers.clearTimeout(timer);
    for (const stop of scans.splice(0)) stop();
  };
};

interface Session {
  id: string;
  devices: Map<string, CastRoute>;
  send: Send;
  cancel?: (() => void) | undefined;
  stream?: CastStream;
  receiver?: CastReceiver;
}

export class VideoCastController {
  private session: Session | undefined;
  private readonly scan: Scan;

  constructor(scan: Scan = discover) {
    this.scan = scan;
  }

  handle(id: string, command: VideoCastCommand, send: Send): boolean {
    if (command.type === "search") {
      if (this.session?.stream) {
        send({ type: "error", code: "busy" });
        return true;
      }
      if (this.session) this.finish(this.session, { type: "ended" });
      const session: Session = { id, send, devices: new Map() };
      this.session = session;
      try {
        session.cancel = this.scan(
          ({ name, address, local }) => {
            if (session !== this.session || session.stream) return;
            const key = NodeCrypto.randomUUID();
            session.devices.set(key, { address, local });
            send({ type: "receiver", id: key, name });
          },
          (ok) => {
            if (session !== this.session || session.stream) return;
            session.cancel?.();
            session.cancel = undefined;
            if (ok) send({ type: "scanned" });
            else this.finish(session, { type: "error", code: "discovery" });
          },
        );
      } catch {
        this.finish(session, { type: "error", code: "discovery" });
      }
      return true;
    }
    const session = this.session;
    if (!session || session.id !== id) return command.type === "stop";
    switch (command.type) {
      case "start": {
        const route = session.devices.get(command.device);
        if (!route || session.stream || !Number.isSafeInteger(command.size) || command.size < 1)
          return false;
        if (!/^video\/(mp4|webm|ogg|quicktime|x-matroska|mp2t)$/.test(command.mime)) {
          this.finish(session, { type: "error", code: "format" });
          return true;
        }
        session.cancel?.();
        session.cancel = undefined;
        session.devices.clear();
        const lost = () => this.finish(session, { type: "error", code: "connection" });
        const stream = new CastStream(session.send, () =>
          this.finish(session, { type: "error", code: "network" }),
        );
        session.stream = stream;
        stream.open(route, command.size, command.mime, (url) => {
          if (this.session !== session) return;
          try {
            const channel = new CastChannel(
              route,
              () => session.receiver?.ready(),
              (packet) => session.receiver?.receive(packet),
              lost,
            );
            session.receiver = new CastReceiver(
              channel,
              {
                url,
                mime: command.mime,
                time: command.time,
                wasRequested: () => stream.requested,
              },
              (event) => {
                if (this.session !== session) return;
                if (event.type === "error" || event.type === "ended") this.finish(session, event);
                else session.send(event);
              },
            );
          } catch {
            lost();
          }
        });
        return true;
      }
      case "chunk":
        session.stream?.deliver(command.id, command.bytes);
        return true;
      case "play":
      case "pause":
      case "seek":
        session.receiver?.control(command.type, command.type === "seek" ? command.time : 0);
        return true;
      case "stop":
        this.close();
        return true;
    }
  }

  private finish(session: Session, event: VideoCastEvent) {
    if (this.session !== session) return;
    this.close();
    session.send(event);
  }

  close() {
    const session = this.session;
    this.session = undefined;
    session?.cancel?.();
    session?.receiver?.close();
    session?.stream?.close();
  }
}
