#!/usr/bin/env node

import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";

const usage = [
  "Usage: t3-encrypted-relay --host HOST --user USER --host-key FILE --fingerprint SHA256:...",
  "       --remote-port PORT [--local-port PORT] [--ssh-port PORT] [--identity FILE]",
  "       [--jump USER@HOST[:PORT] --jump-known-hosts FILE]",
].join("\n");

function port(value, label) {
  if (!/^\d{1,5}$/.test(value ?? "") || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(`Specify a valid ${label}.`);
  }
  return Number(value);
}

async function main() {
  const { values } = NodeUtil.parseArgs({
    options: {
      host: { type: "string" },
      user: { type: "string" },
      "host-key": { type: "string" },
      fingerprint: { type: "string" },
      "remote-port": { type: "string" },
      "local-port": { type: "string", default: "3773" },
      "ssh-port": { type: "string", default: "22" },
      identity: { type: "string" },
      jump: { type: "string" },
      "jump-known-hosts": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }

  const { host, user, fingerprint } = values;
  if (!host || (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host) && !NodeNet.isIPv6(host))) {
    throw new Error("Specify a host name or IP address.");
  }
  if (!user || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(user)) {
    throw new Error("Specify an SSH user.");
  }
  if (!values["host-key"] || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint ?? "")) {
    throw new Error("Specify the host public key file and its trusted SHA256 fingerprint.");
  }
  const jump = values.jump;
  const jumpKnownHosts = values["jump-known-hosts"];
  const jumpAddress =
    jump && /^([a-zA-Z0-9_][a-zA-Z0-9_.-]*)@([a-zA-Z0-9][a-zA-Z0-9.-]*)(?::(\d{1,5}))?$/.exec(jump);
  if (jump || jumpKnownHosts) {
    if (!jumpAddress || !jumpKnownHosts) {
      throw new Error(
        "Provide a jump host in USER@HOST[:PORT] format and its trusted known-hosts file.",
      );
    }
    if (jumpAddress[3]) port(jumpAddress[3], "jump port");
  }
  const localPort = port(values["local-port"], "local port");
  const remotePort = port(values["remote-port"], "remote port");
  const sshPort = port(values["ssh-port"], "SSH port");
  const key = await NodeFSP.readFile(values["host-key"], "utf8");
  const publicKey = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?:[ \t][^\r\n]*)?$/.exec(key.trim());
  if (!publicKey) throw new Error("Use a single OpenSSH Ed25519 host public key.");

  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-encrypted-relay-"));
  try {
    const keyFile = NodePath.join(directory, "host.pub");
    await NodeFSP.writeFile(keyFile, `ssh-ed25519 ${publicKey[1]}\n`, { mode: 0o600 });
    const result = NodeChildProcess.spawnSync("ssh-keygen", ["-E", "sha256", "-lf", keyFile], {
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status !== 0 || result.stdout.split(/\s+/)[1] !== fingerprint) {
      throw new Error("The host public key does not match the trusted fingerprint.");
    }
    await NodeFSP.writeFile(
      NodePath.join(directory, "known_hosts"),
      `t3-encrypted-relay ssh-ed25519 ${publicKey[1]}\n`,
      { mode: 0o600 },
    );

    if (jump && jumpKnownHosts) {
      await NodeFSP.copyFile(jumpKnownHosts, NodePath.join(directory, "jump_known_hosts"));
      await NodeFSP.writeFile(
        NodePath.join(directory, "ssh_config"),
        [
          "Host *",
          "  StrictHostKeyChecking yes",
          "  UserKnownHostsFile jump_known_hosts",
          "  GlobalKnownHostsFile none",
          "  UpdateHostKeys no",
          "  ForwardAgent no",
          "  PreferredAuthentications publickey",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
    }

    const child = NodeChildProcess.spawn(
      "ssh",
      [
        "-F",
        jump ? "ssh_config" : "none",
        ...(jump ? ["-J", jump] : []),
        "-N",
        "-T",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "GlobalKnownHostsFile=none",
        "-o",
        "UserKnownHostsFile=known_hosts",
        "-o",
        "HostKeyAlias=t3-encrypted-relay",
        "-o",
        "HostKeyAlgorithms=ssh-ed25519",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "PermitLocalCommand=yes",
        "-o",
        `LocalCommand=echo 'Open http://127.0.0.1:${localPort}. Press Ctrl+C to close the tunnel.'`,
        "-o",
        "ForwardAgent=no",
        "-o",
        "PubkeyAuthentication=yes",
        "-o",
        "PreferredAuthentications=publickey",
        "-L",
        `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        "-p",
        String(sshPort),
        "-l",
        user,
        ...(values.identity ? ["-i", NodePath.resolve(values.identity)] : []),
        "--",
        host,
      ],
      { cwd: directory, stdio: "inherit" },
    );
    const stop = () => child.kill("SIGTERM");
    NodeProcess.default.once("SIGINT", stop);
    NodeProcess.default.once("SIGTERM", stop);
    try {
      NodeProcess.default.exitCode = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve(code ?? (signal === "SIGTERM" ? 0 : 1)));
      });
    } finally {
      NodeProcess.default.removeListener("SIGINT", stop);
      NodeProcess.default.removeListener("SIGTERM", stop);
    }
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  NodeProcess.default.exitCode = 1;
});
