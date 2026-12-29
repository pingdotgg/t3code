import { CABRICODE_POLICY_PROVIDERS } from "@t3tools/contracts/cabricodeAdmin";
import { PlusIcon } from "lucide-react";

import { EMPTY_PIN, type PinDraft, type PolicyDraft } from "../../lib/policyDraft";
import { Button } from "../ui/button";
import { Checkbox, Field, Input, LABEL } from "../ui/field";

type Provider = (typeof CABRICODE_POLICY_PROVIDERS)[number];

function PinFields({
  provider,
  pin,
  onChange,
}: {
  readonly provider: Provider;
  readonly pin: PinDraft;
  readonly onChange: (pin: PinDraft) => void;
}) {
  const { label, pins } = provider;
  const editVariable = (id: number, change: { name?: string; value?: string }) =>
    onChange({
      ...pin,
      environment: pin.environment.map((variable) =>
        variable.id === id ? { ...variable, ...change } : variable,
      ),
    });
  return (
    <div
      role="group"
      aria-label={`Pinned launch settings of ${label}`}
      className="flex flex-col gap-4 rounded-lg border bg-muted/40 p-3"
    >
      <Checkbox
        label="Locked: users cannot change what is pinned here"
        checked={pin.locked}
        onChange={(event) => onChange({ ...pin, locked: event.target.checked })}
      />
      {pins.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          {pins.includes("binaryPath") && (
            <Field label="Binary path">
              <Input
                value={pin.binaryPath}
                onChange={(event) => onChange({ ...pin, binaryPath: event.target.value })}
                placeholder="Not pinned"
                className="font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          )}
          {pins.includes("launchArgs") && (
            <Field label="Launch arguments">
              <Input
                value={pin.launchArgs}
                onChange={(event) => onChange({ ...pin, launchArgs: event.target.value })}
                placeholder="Not pinned"
                className="font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          )}
        </div>
      )}
      <div className="flex flex-col items-start gap-2">
        <span className={LABEL}>Environment variables</span>
        {pin.environment.map(({ id, name, value }, index) => (
          <div key={id} className="flex w-full flex-wrap gap-2 sm:flex-nowrap">
            <Input
              aria-label={`Name of ${label} variable ${index + 1}`}
              value={name}
              onChange={(event) => editVariable(id, { name: event.target.value })}
              placeholder="NAME"
              required
              maxLength={128}
              pattern="[a-zA-Z_][a-zA-Z0-9_]*"
              title="Letters, digits and underscores, not starting with a digit"
              className="font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
            />
            <Input
              aria-label={`Value of ${label} variable ${index + 1}`}
              value={value}
              onChange={(event) => editVariable(id, { value: event.target.value })}
              placeholder="Value"
              className="font-mono text-xs"
              autoComplete="off"
              spellCheck={false}
            />
            <Button
              variant="danger"
              aria-label={`Remove ${label} variable ${index + 1}`}
              onClick={() =>
                onChange({
                  ...pin,
                  environment: pin.environment.filter((variable) => variable.id !== id),
                })
              }
            >
              Remove
            </Button>
          </div>
        ))}
        <Button
          size="sm"
          aria-label={`Add an environment variable for ${label}`}
          onClick={() =>
            onChange({
              ...pin,
              environment: [
                ...pin.environment,
                {
                  id: Math.max(-1, ...pin.environment.map(({ id }) => id)) + 1,
                  name: "",
                  value: "",
                },
              ],
            })
          }
        >
          <PlusIcon aria-hidden />
          Add environment variable
        </Button>
      </div>
    </div>
  );
}

export function ProviderRules({
  draft: { anyProvider, allowedDrivers, pins },
  onChange,
}: {
  readonly draft: PolicyDraft;
  readonly onChange: (change: Partial<PolicyDraft>) => void;
}) {
  const setPin = (driver: string, pin: PinDraft | undefined) => {
    const { [driver]: _, ...others } = pins;
    onChange({ pins: pin ? { ...pins, [driver]: pin } : others });
  };
  return (
    <div className="flex flex-col gap-3">
      <Checkbox
        label="Allow every provider, including ones that later versions add"
        checked={anyProvider}
        onChange={(event) => onChange({ anyProvider: event.target.checked })}
      />
      <ul className="divide-y rounded-lg border">
        {CABRICODE_POLICY_PROVIDERS.map((provider) => {
          const { driver, label } = provider;
          const pin = pins[driver];
          return (
            <li key={driver} className="flex flex-col gap-3 px-3 py-2">
              <div className="flex min-h-7 items-center justify-between gap-3">
                <Checkbox
                  label={label}
                  checked={anyProvider || allowedDrivers.includes(driver)}
                  disabled={anyProvider}
                  onChange={(event) =>
                    onChange({
                      allowedDrivers: CABRICODE_POLICY_PROVIDERS.map(
                        (other) => other.driver,
                      ).filter((other) =>
                        other === driver ? event.target.checked : allowedDrivers.includes(other),
                      ),
                    })
                  }
                />
                <Button
                  size="sm"
                  variant={pin ? "danger" : "outline"}
                  aria-label={`${pin ? "Remove the pinned" : "Pin"} launch settings of ${label}`}
                  onClick={() => setPin(driver, pin ? undefined : EMPTY_PIN)}
                >
                  {pin ? "Remove pin" : "Pin launch settings"}
                </Button>
              </div>
              {pin && (
                <PinFields
                  provider={provider}
                  pin={pin}
                  onChange={(next) => setPin(driver, next)}
                />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
