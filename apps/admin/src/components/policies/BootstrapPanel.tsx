import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeOrgPolicyBootstrap } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { DownloadIcon } from "lucide-react";

import { orgPolicyBootstrapQuery } from "../../lib/queries";
import { CopyButton } from "../CopyButton";
import { QueryState } from "../QueryState";
import { Button } from "../ui/button";
import { Tab, TabList } from "../ui/tabs";

const FILES: ReadonlyArray<{
  readonly key: "policyJson" | "macosMobileconfig" | "windowsReg";
  readonly label: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly steps: ReadonlyArray<string>;
}> = [
  {
    key: "policyJson",
    label: "policy.json",
    fileName: "policy.json",
    mimeType: "application/json",
    steps: [
      "Linux: /etc/cabricode/policy.json",
      "macOS: /Library/Application Support/CabriCode/policy.json",
      "Windows: C:\\Program Files\\CabriCode\\policy.json",
      "Only administrators may be able to write the file.",
    ],
  },
  {
    key: "macosMobileconfig",
    label: "macOS profile",
    fileName: "cabricode-policy.mobileconfig",
    mimeType: "application/x-apple-aspen-config",
    steps: ["Upload it to Jamf, Kandji or another MDM as a custom profile for devices, not users."],
  },
  {
    key: "windowsReg",
    label: "Windows registry",
    fileName: "cabricode-policy.reg",
    mimeType: "text/plain",
    steps: [
      "Run “reg import cabricode-policy.reg” as an administrator, or have Intune or a Group Policy startup script run it.",
    ],
  },
];

function Files({ bootstrap }: { readonly bootstrap: CabriCodeOrgPolicyBootstrap }) {
  return (
    <Tabs.Root defaultValue="policyJson">
      <TabList>
        {FILES.map(({ key, label }) => (
          <Tab key={key} value={key}>
            {label}
          </Tab>
        ))}
      </TabList>
      {FILES.map(({ key, label, fileName, mimeType, steps }) => (
        <Tabs.Panel key={key} value={key} className="flex flex-col gap-3 outline-none">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <ul className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
              {steps.map((step) => (
                <li key={step} className="wrap-break-word">
                  {step}
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              <CopyButton
                text={bootstrap[key]}
                accessibleLabel={`Copy ${fileName}`}
                successMessage={`${fileName} copied to clipboard`}
              />
              <Button
                nativeButton={false}
                render={
                  <a
                    aria-label={`Download ${fileName}`}
                    download={fileName}
                    href={`data:${mimeType};charset=utf-8,${encodeURIComponent(bootstrap[key])}`}
                  />
                }
              >
                <DownloadIcon aria-hidden />
                Download
              </Button>
            </div>
          </div>
          <pre
            // Scrolls, so a keyboard has to reach it.
            tabIndex={0}
            aria-label={label}
            className="max-h-96 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {bootstrap[key]}
          </pre>
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  );
}

export function BootstrapPanel({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const bootstrap = useQuery(orgPolicyBootstrapQuery(orgId));
  return (
    <section aria-label="MDM bootstrap" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">MDM bootstrap</h2>
        <p className="max-w-prose text-xs text-muted-foreground">
          Install it once on each machine, in one of these forms: CabriCode does not start with two.
          It holds the policy URL and the public keys, so later policies need no new rollout. A
          machine has to reach the URL the first time it starts with it.
        </p>
      </div>
      <QueryState query={bootstrap}>{(files) => <Files bootstrap={files} />}</QueryState>
    </section>
  );
}
