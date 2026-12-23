// One per VM. Dials the gateway, starts and stops slots when told to, reports load, and carries SSH through the same connection.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { dial } from "./dial.mjs";
const run = promisify(execFile),
  sudo = (...a) => run("sudo", a),
  CLOUD = import.meta.dirname,
  BADGE = "/home/user/box.json",
  RUN = "/run/t3cloud";
while (!fs.existsSync(BADGE)) await delay(20);
const me = JSON.parse(fs.readFileSync(BADGE, "utf8")),
  log = (...a) => console.error(...a);
await sudo("install", "-d", "-o", "user", "-m", "700", RUN); // After a long sleep Boat first shows the disk through a stand-in, then swaps the real one in under running programs. Nothing may work on it until that is over.
const swapping = () => /^\S+ \/srv fuse/m.test(fs.readFileSync("/proc/mounts", "utf8"));
if (swapping()) {
  const t = Date.now();
  while (swapping()) await delay(200);
  log("waited for the disk", Date.now() - t, "ms");
}
const limit = "/etc/systemd/system/t3box.service.d";
if (!fs.existsSync(`${limit}/limit.conf`)) {
  fs.writeFileSync("/tmp/limit.conf", "[Unit]\nStartLimitIntervalSec=0\n");
  await sudo("install", "-D", "-m", "644", "/tmp/limit.conf", `${limit}/limit.conf`);
  await sudo("systemctl", "daemon-reload");
} // several updates in a row must never leave this service off for good
const DATA = "/srv/t3cloud";
await sudo("install", "-d", "-o", "user", "-g", "user", DATA, `${DATA}/s`); // not under /home/user: Boat swaps that folder under running programs shortly after a start
const want = await fetch(`${me.hub}/cloud/manifest.json`, { signal: AbortSignal.timeout(3000) })
    .then((r) => r.json())
    .catch(() => null),
  have = (() => {
    try {
      return JSON.parse(fs.readFileSync(`${CLOUD}/manifest.json`, "utf8")).id;
    } catch {
      return null;
    }
  })();
if (want && want.id !== have) {
  // a newer add-on: take it, then let the service start again
  await Promise.all(
    want.files.map(async (f) => {
      const r = await fetch(`${me.hub}/cloud/${f}?${want.id}`);
      if (!r.ok) throw new Error(`${f} ${r.status}`);
      fs.writeFileSync(`${CLOUD}/${f}.new`, Buffer.from(await r.arrayBuffer()), { mode: 0o755 });
    }),
  );
  for (const f of want.files) fs.renameSync(`${CLOUD}/${f}.new`, `${CLOUD}/${f}`);
  fs.writeFileSync(`${CLOUD}/manifest.json`, JSON.stringify(want));
  log("updated to", want.id);
  process.exit(0);
}
// A new machine fetches its disk piece by piece, on first touch. Touch the big files now, T3 first, so slots that start together do not all wait for the same ones.
{
  const d = "/opt/t3cloud/runtime",
    v = fs.readdirSync(d).sort().at(-1),
    bin = process.execPath.replace(/[^/]*$/, "");
  execFile(
    "bash",
    [
      "-c",
      'find "$1" -type f -size +200k -print0 | xargs -0 -P8 -n4 cat >/dev/null; for f in "$2" /usr/local/bin/codex /usr/bin/git; do cat "$(readlink -f "$f")" >/dev/null; done; cat $(readlink -f "$2" | xargs dirname)/* >/dev/null 2>&1',
      "bash",
      `${d}/${v}`,
      `${bin}claude`,
    ],
    () => log("disk warmed"),
  );
}
// Git with one part exchanged: requests to GitHub go through the gateway, while every address people and tools see stays github.com.
{
  const real = "/usr/lib/git-core",
    d = `${CLOUD}/git-core`;
  if (!fs.existsSync(`${d}/ok`)) {
    fs.mkdirSync(d, { recursive: true });
    for (const f of fs.readdirSync(real)) {
      fs.rmSync(`${d}/${f}`, { recursive: true, force: true });
      fs.symlinkSync(
        f === "git-remote-https" ? `${CLOUD}/git-remote-https` : `${real}/${f}`,
        `${d}/${f}`,
      );
    }
    fs.writeFileSync(`${d}/ok`, "");
  }
}
const unit = (name) => `t3slot-${name}`,
  read = (f) => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return "";
    }
  };
const slots = () => {
  const d = "/sys/fs/cgroup/system.slice";
  return fs
    .readdirSync(d)
    .filter((x) => /^t3slot-.*\.service$/.test(x))
    .map((x) => {
      const name = x.slice(7, -8),
        conf = JSON.parse(read(`${RUN}/${name}.json`) || "{}"),
        stat = Object.fromEntries(
          read(`${d}/${x}/memory.stat`)
            .split("\n")
            .map((l) => l.split(" ")),
        );
      return {
        name,
        epoch: conf.epoch,
        memMb: Math.round(
          (Number(read(`${d}/${x}/memory.current`)) - Number(stat.inactive_file ?? 0)) / 1048576,
        ),
        cpuMs: Math.round(
          Number(/usage_usec (\d+)/.exec(read(`${d}/${x}/cpu.stat`))?.[1] ?? 0) / 1000,
        ),
        oom: Number(/oom_kill (\d+)/.exec(read(`${d}/${x}/memory.events`))?.[1] ?? 0),
      };
    });
};
let last = os.cpus().map((c) => c.times);
const cpuNow = () => {
  const now = os.cpus().map((c) => c.times),
    sum = (x) => Object.values(x).reduce((a, b) => a + b, 0);
  let busy = 0,
    all = 0;
  now.forEach((c, i) => {
    const d = sum(c) - sum(last[i]),
      idle = c.idle - last[i].idle;
    all += d;
    busy += d - idle;
  });
  last = now;
  return all ? busy / all : 0;
};
let cpu = 0;
setInterval(() => {
  cpu = cpu * 0.7 + cpuNow() * 0.3;
}, 1000).unref();
const load = () => {
  const free = Number(/MemAvailable:\s+(\d+)/.exec(read("/proc/meminfo"))[1]) / 1024,
    total = os.totalmem() / 1048576,
    disk = fs.statfsSync(DATA);
  return {
    cpu: Math.round(cpu * 100) / 100,
    cpus: os.cpus().length,
    memUsedMb: Math.round(total - free),
    memTotalMb: Math.round(total),
    diskFreeMb: Math.round((disk.bavail * disk.bsize) / 1048576),
    slots: slots(),
  };
};

let over = false;
const link = dial({
  hub: me.hub,
  path: "/box",
  token: me.token,
  up: () =>
    link.send({
      k: "hello",
      version: have,
      boot: read("/proc/sys/kernel/random/boot_id").trim(),
      folders: fs.readdirSync(`${DATA}/s`),
      ...load(),
    }),
  message: (m) =>
    m instanceof ArrayBuffer
      ? fromTunnel(new Uint8Array(m))
      : handle(m).catch((e) => link.send({ k: "note", v: `${m.k}: ${e.message}`.slice(0, 400) })),
});
let quietly = "";
setInterval(() => {
  const l = load(),
    busy = l.slots.length > 0,
    key = JSON.stringify([
      Math.round(l.cpu * 10),
      Math.round(l.memUsedMb / 100),
      l.slots.map((s) => s.name),
    ]);
  if (busy && (key !== quietly || Date.now() % 30_000 < 5000)) {
    quietly = key;
    link.send({ k: "load", ...l });
  }
}, 5000).unref(); // says nothing while nothing changes, so the gateway can sleep

async function stop(name) {
  await sudo("systemctl", "kill", "-s", "KILL", unit(name)).catch(() => {});
  await sudo("systemctl", "stop", unit(name)).catch(() => {});
  await sudo("systemctl", "reset-failed", unit(name)).catch(() => {});
}
const busy = new Map();
const one = (name, f) => {
  const p = (busy.get(name) ?? Promise.resolve()).catch(() => {}).then(f);
  busy.set(name, p);
  return p;
};
let running = 0;
const line = [];
const turn = async (f) => {
  if (running >= os.cpus().length) await new Promise((ok) => line.push(ok));
  running++;
  try {
    return await f();
  } finally {
    running--;
    line.shift()?.();
  }
};
async function handle(m) {
  if (m.k === "start")
    return one(m.slot.name, () =>
      turn(async () => {
        // an older run of this slot is always killed first, so two never share a folder
        if (over) return;
        const s = m.slot;
        for (
          let i = 0;
          i < 25 && slots().some((x) => x.name === s.name && x.epoch !== s.epoch);
          i++
        )
          await delay(100);
        /* an older run gets a moment to be told, report and leave */ await stop(s.name);
        fs.rmSync(`${RUN}/${s.name}.ready`, { force: true });
        fs.writeFileSync(
          `${RUN}/${s.name}.json`,
          JSON.stringify({ hub: me.hub, ...s, version: have }),
          { mode: 0o600 },
        );
        await sudo(
          "systemd-run",
          `--unit=${unit(s.name)}`,
          "--uid=user",
          "--gid=user",
          "--collect",
          "-q",
          "-p",
          "KillMode=control-group",
          "-p",
          "Delegate=yes",
          ...(m.memMb ? ["-p", `MemoryMax=${m.memMb}M`, "-p", "MemorySwapMax=0"] : []),
          "-p",
          `CPUWeight=${m.weight ?? 100}`,
          "-p",
          "OOMPolicy=continue",
          "-p",
          `WorkingDirectory=${DATA}`,
          process.execPath,
          `${CLOUD}/slot.mjs`,
          `${RUN}/${s.name}.json`,
        );
        for (let i = 0; i < 100 && !fs.existsSync(`${RUN}/${s.name}.ready`); i++) await delay(100); // T3's start is mostly CPU, so only a few at a time
      }),
    );
  if (m.k === "update") {
    log("updating");
    process.exit(0);
  } // the service starts again at once and fetches it; running threads are not touched
  if (m.k === "stop") return one(m.name, () => stop(m.name));
  if (m.k === "forget")
    return one(m.name, async () => {
      await stop(m.name);
      fs.rmSync(`${DATA}/s/${m.name}`, { recursive: true, force: true });
      fs.rmSync(`${RUN}/${m.name}.json`, { force: true });
    });
  if (m.k === "keys") {
    // who may SSH in, and the key for the user's own git host
    if (m.ssh) {
      fs.mkdirSync("/home/user/.ssh", { recursive: true, mode: 0o700 });
      const f = "/home/user/.ssh/authorized_keys",
        rest = read(f)
          .split("\n")
          .filter((l) => l && !l.endsWith(" t3cloud"));
      fs.writeFileSync(
        f,
        `${[...rest, ...m.ssh.map((k) => `${k.split(" ").slice(0, 2).join(" ")} t3cloud`)].join("\n")}\n`,
        { mode: 0o600 },
      );
    }
    return;
  }
  if (m.k === "net") return one("net", () => network(m));
  if (m.k === "clean") {
    await sudo(
      "sh",
      "-c",
      "tailscale logout; systemctl disable --now tailscaled; rm -rf /var/lib/tailscale",
    ).catch(() => {}); // an identity in the shared image would be shared by every machine made from it
    for (const s of slots()) await stop(s.name);
    await sudo("rm", "-rf", DATA, BADGE, RUN);
    link.send({ k: "cleaned" });
    setInterval(() => fs.existsSync(BADGE) && process.exit(0), 200);
    return;
  } // nothing personal stays in the shared image
  if (m.k === "replaced") {
    // slots hear it themselves and hand over what they know; then this machine turns itself off
    if (over) return;
    over = true;
    log("this machine was replaced");
    await delay(6000);
    await leave();
    for (const s of slots()) await stop(s.name);
    link.send({ k: "off" });
    await delay(300_000);
    await sudo("poweroff"); // normally it is deleted long before this
  }
}
// ---------- the user's Tailscale network ----------
const TS = "/usr/bin/tailscale",
  leave = () =>
    fs.existsSync(TS) ? run("timeout", ["8", "sudo", TS, "logout"]).catch(() => {}) : null;
const netNow = async () => {
  try {
    const s = JSON.parse((await run(TS, ["status", "--json"])).stdout);
    return {
      state: s.BackendState,
      ip: s.TailscaleIPs?.[0] ?? null,
      name: s.Self?.DNSName?.replace(/\.$/, "") || s.Self?.HostName || null,
    };
  } catch {
    return { state: "off" };
  }
};
async function network(m) {
  const t = performance.now(),
    say = (o) => link.send({ k: "net", ms: Math.round(performance.now() - t), ...o });
  if (!m.on) {
    await leave();
    if (fs.existsSync(TS))
      await sudo("systemctl", "disable", "--now", "tailscaled").catch(() => {});
    return;
  }
  try {
    if (!fs.existsSync(TS))
      await run("sh", ["-c", "curl -fsSL https://tailscale.com/install.sh | sudo sh"], {
        timeout: 90_000,
      });
    await sudo("systemctl", "enable", "--now", "tailscaled");
    let now;
    for (let i = 0; i < 50; i++) {
      now = await netNow();
      if (["Running", "NeedsLogin", "Stopped", "NeedsMachineAuth"].includes(now.state)) break;
      await delay(100);
    }
    if (now.state === "Running") return say({ ip: now.ip, name: now.name });
    if (!m.key) return say({ need: true });
    const f = `${RUN}/net.key`;
    fs.writeFileSync(f, m.key, { mode: 0o600 });
    try {
      await run(
        "sudo",
        [
          TS,
          "up",
          "--reset",
          "--timeout=25s",
          `--auth-key=file:${f}`,
          `--hostname=${m.name}`,
          "--accept-routes",
          "--accept-dns",
          ...(m.tag ? [`--advertise-tags=${m.tag}`] : []),
          ...(m.server ? [`--login-server=${m.server}`] : []),
        ],
        { timeout: 40_000 },
      );
    } finally {
      fs.rmSync(f, { force: true });
    }
    now = await netNow();
    say(
      now.state === "Running"
        ? { ip: now.ip, name: now.name }
        : {
            error:
              now.state === "NeedsMachineAuth"
                ? "Tailscale is waiting for you to approve this machine."
                : "Tailscale did not let this machine in.",
          },
    );
  } catch (e) {
    say({
      error: String(e.stderr || e.message)
        .replace(/tskey-\S+/g, "the key")
        .trim()
        .split("\n")
        .at(-1)
        .slice(0, 200),
    });
  }
}
// SSH: raw bytes, each frame led by an 8-character connection id. The gateway joins them to the caller's end.
const tunnels = new Map(),
  dec = new TextDecoder(),
  enc = new TextEncoder();
function fromTunnel(b) {
  const id = dec.decode(b.subarray(0, 8)),
    body = b.subarray(8),
    back = (data) => {
      const f = new Uint8Array(8 + data.length);
      f.set(enc.encode(id));
      f.set(data, 8);
      link.send(f);
    };
  let c = tunnels.get(id);
  if (!body.length) {
    if (c) {
      c.end();
      tunnels.delete(id);
    }
    return;
  } // empty: the other side hung up
  if (!c) {
    c = net.connect(22, "127.0.0.1");
    tunnels.set(id, c);
    c.on("data", back);
    c.on("close", () => {
      if (tunnels.delete(id)) back(new Uint8Array());
    });
    c.on("error", () => {});
  }
  if (!(body.length === 1 && body[0] === 0 && !c.started)) c.write(body);
  c.started = true; // the first frame is a lone zero, meaning "open"
}
