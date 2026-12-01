import { T, useGT } from "gt-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

const quoteArgument = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function PluginEncryptedRelaySettings() {
  const gt = useGT();
  const [command, setCommand] = useState<string>();
  const [useJumpHost, setUseJumpHost] = useState(false);

  const fields = [
    { name: "host", label: gt("SSH host") },
    { name: "user", label: gt("SSH user") },
    { name: "host-key", label: gt("Host public key path on this device") },
    { name: "fingerprint", label: gt("Verified host SHA256 fingerprint") },
    { name: "remote-port", label: gt("T3 Code port on the host"), port: true },
    { name: "local-port", label: gt("Local forwarding port"), port: true, defaultValue: "3773" },
    { name: "ssh-port", label: gt("SSH port"), port: true, defaultValue: "22" },
    ...(useJumpHost
      ? [
          { name: "jump", label: gt("SSH jump host (user@host or user@host:port)") },
          { name: "jump-known-hosts", label: gt("Trusted jump host keys file on this device") },
        ]
      : []),
  ];

  return (
    <SettingsSection title={gt("Encrypted relay")}>
      <p className="px-4 py-3 text-body text-muted-foreground">
        <T>Use the SSH host key and fingerprint from a trusted host console.</T>
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const args = fields.map(
            ({ name }) => `--${name} ${quoteArgument(String(form.get(name)).trim())}`,
          );
          setCommand(["t3-encrypted-relay", ...args].join(" "));
        }}
        onChange={() => setCommand(undefined)}
      >
        <SettingsRow
          title={gt("Connection path")}
          description={gt(
            "Use an SSH jump host when the destination is reachable through another SSH server.",
          )}
          control={
            <Button
              size="xs"
              variant="secondary"
              type="button"
              aria-pressed={useJumpHost}
              onClick={() => {
                setCommand(undefined);
                setUseJumpHost(!useJumpHost);
              }}
            >
              <T>Use a jump host</T>
            </Button>
          }
        />
        {fields.map(({ name, label, port, defaultValue }) => (
          <SettingsRow
            key={name}
            title={label}
            control={
              <Input
                name={name}
                aria-label={label}
                type={port ? "number" : "text"}
                min={port ? 1 : undefined}
                max={port ? 65535 : undefined}
                defaultValue={defaultValue}
                required
              />
            }
          />
        ))}
        <SettingsRow
          title={gt("Client command")}
          description={gt(
            "Install the encrypted relay companion on this device, then run the command in a local terminal.",
          )}
          control={
            <Button size="xs" variant="secondary" type="submit">
              <T>Generate SSH command</T>
            </Button>
          }
        />
        {command && (
          <pre className="whitespace-pre-wrap wrap-anywhere px-4 py-3 text-body">{command}</pre>
        )}
      </form>
    </SettingsSection>
  );
}
