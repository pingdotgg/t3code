import type { DesktopDiscoveredSshHost } from "@t3tools/contracts/ipc";
import { expect, it } from "vite-plus/test";
import { unsavedSshHosts } from "./desktopSshHosts";

it("matches only saved destinations across users, ports and repeated saves", () => {
  const users = [null, "dev", "admin"];
  const ports = [null, 22, 2222, 2223];
  for (const alias of ["box", "2001:db8::1", "box:22"]) {
    for (const configuredPort of [22, 2222]) {
      for (const username of users) {
        for (const port of ports) {
          const saved = { alias, hostname: "box.example", username, port };
          const other = { ...saved, alias: "other", hostname: "other" };
          for (const user of users) {
            for (const candidate of ports) {
              const host: DesktopDiscoveredSshHost = {
                alias,
                hostname: alias,
                username: user,
                configuredPort,
                port: candidate,
                source: candidate === null ? "ssh-config" : "known-hosts",
              };
              const matches =
                (user === null || user === username) &&
                (port ?? configuredPort) === (candidate ?? configuredPort);
              for (const entries of [
                [saved, other, saved],
                [other, saved],
              ]) {
                expect(unsavedSshHosts([host], entries)).toEqual(matches ? [] : [host]);
              }
            }
          }
        }
      }
    }
  }
});

it("keeps distinct aliases sharing an address and avoids formatted address collisions", () => {
  const saved = { alias: "box", hostname: "2001:db8::1", username: "dev", port: 2222 };
  const config = {
    ...saved,
    source: "ssh-config",
    port: null,
    configuredPort: 2222,
    username: null,
  } as const;
  const alternate = { ...config, alias: "admin" };
  const literal = { ...config, alias: "box:2222" };
  const address = { ...config, source: "known-hosts", alias: saved.hostname, port: 2222 } as const;
  const sibling = { ...address, port: 2223 };
  expect(unsavedSshHosts([config, alternate, literal, address, sibling], [saved])).toEqual([
    alternate,
    literal,
    sibling,
  ]);
});

it("uses the implicit default only when config does not specify a port", () => {
  const host = {
    alias: "box",
    hostname: "box",
    username: null,
    port: null,
    source: "known-hosts",
  } as const;
  const standard = { ...host, port: 22 };
  const alternate = { ...host, port: 2223 };
  const hosts = [host, standard, alternate];
  expect(unsavedSshHosts(hosts, [standard])).toEqual([alternate]);
  expect(unsavedSshHosts(hosts, [host, alternate])).toEqual([]);
  const wildcard = hosts.map((h) => ({ ...h, configuredPort: 2222 }));
  expect(unsavedSshHosts(wildcard, [alternate, host])).toEqual([wildcard[1]]);
  const unknown = { ...host, configuredPort: null };
  expect(unsavedSshHosts([unknown, standard], [standard])).toEqual([unknown]);
});
