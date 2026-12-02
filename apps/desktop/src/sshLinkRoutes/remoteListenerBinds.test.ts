import { assert, describe, it } from "@effect/vitest";

import { remoteListenerBinds } from "./remoteListenerBinds.ts";

const PORT = 46_001;

const LINUX_SS_OTHERS = [
  "LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*",
  "LISTEN 0      128          0.0.0.0:22         0.0.0.0:*",
  "LISTEN 0      128             [::]:22            [::]:*",
].join("\n");

const LINUX_NETSTAT_OTHERS = [
  "Active Internet connections (servers and established)",
  "Proto Recv-Q Send-Q Local Address           Foreign Address         State",
  "tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN",
  "tcp        0      0 10.0.0.5:22             10.0.0.9:51544          ESTABLISHED",
  "tcp        0      0 10.0.0.5:51000          10.0.0.9:46001          ESTABLISHED",
  "tcp6       0      0 :::22                   :::*                    LISTEN",
  "unix  2      [ ACC ]     STREAM     LISTENING     18923    /run/46001",
].join("\n");

const MACOS_NETSTAT_OTHERS = [
  "Active Internet connections (including servers)",
  "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)",
  "tcp4       0      0  192.168.1.20.52344     17.57.146.20.5223      ESTABLISHED",
  "tcp4       0      0  192.168.1.20.46001     192.168.1.9.22         ESTABLISHED",
  "tcp46      0      0  *.22                   *.*                    LISTEN",
  "udp4       0      0  *.46001                *.*",
].join("\n");

describe("remoteListenerBinds", () => {
  it.each([
    {
      name: "Linux ss, loopback only",
      output: `${LINUX_SS_OTHERS}\nLISTEN 0 128 127.0.0.1:${PORT} 0.0.0.0:*\nLISTEN 0 128 [::1]:${PORT} [::]:*`,
      binds: "private",
    },
    {
      name: "Linux ss, IPv4 wildcard",
      output: `${LINUX_SS_OTHERS}\nLISTEN 0 128 0.0.0.0:${PORT} 0.0.0.0:*`,
      binds: "exposed",
    },
    {
      name: "Linux ss, IPv6 wildcard",
      output: `${LINUX_SS_OTHERS}\nLISTEN 0 128 127.0.0.1:${PORT} 0.0.0.0:*\nLISTEN 0 128 [::]:${PORT} [::]:*`,
      binds: "exposed",
    },
    {
      name: "Linux ss, any-address star",
      output: `LISTEN 0 128 *:${PORT} *:*`,
      binds: "exposed",
    },
    {
      name: "Linux ss, LAN address",
      output: `LISTEN 0 128 192.168.1.20:${PORT} 0.0.0.0:*`,
      binds: "exposed",
    },
    {
      name: "Linux netstat, loopback only",
      output: `${LINUX_NETSTAT_OTHERS}\ntcp 0 0 127.0.0.1:${PORT} 0.0.0.0:* LISTEN\ntcp6 0 0 ::1:${PORT} :::* LISTEN`,
      binds: "private",
    },
    {
      name: "Linux netstat, IPv6 wildcard",
      output: `${LINUX_NETSTAT_OTHERS}\ntcp6 0 0 :::${PORT} :::* LISTEN`,
      binds: "exposed",
    },
    {
      name: "Linux netstat, IPv4 wildcard",
      output: `${LINUX_NETSTAT_OTHERS}\ntcp 0 0 0.0.0.0:${PORT} 0.0.0.0:* LISTEN`,
      binds: "exposed",
    },
    {
      name: "macOS netstat, loopback only",
      output: `${MACOS_NETSTAT_OTHERS}\ntcp4 0 0 127.0.0.1.${PORT} *.* LISTEN\ntcp6 0 0 ::1.${PORT} *.* LISTEN`,
      binds: "private",
    },
    {
      name: "macOS netstat, wildcard",
      output: `${MACOS_NETSTAT_OTHERS}\ntcp46 0 0 *.${PORT} *.* LISTEN`,
      binds: "exposed",
    },
    {
      name: "macOS netstat, LAN address",
      output: `${MACOS_NETSTAT_OTHERS}\ntcp4 0 0 192.168.1.20.${PORT} *.* LISTEN`,
      binds: "exposed",
    },
    { name: "Linux ss, other ports only", output: LINUX_SS_OTHERS, binds: "unknown" },
    { name: "Linux netstat, other ports only", output: LINUX_NETSTAT_OTHERS, binds: "unknown" },
    { name: "macOS netstat, other ports only", output: MACOS_NETSTAT_OTHERS, binds: "unknown" },
    {
      name: "a longer port that ends in the same digits",
      output: `LISTEN 0 128 0.0.0.0:1${PORT} 0.0.0.0:*`,
      binds: "unknown",
    },
    { name: "empty output", output: "", binds: "unknown" },
  ])("$name: $binds", ({ output, binds }) => {
    assert.equal(remoteListenerBinds(output, PORT), binds);
  });
});
