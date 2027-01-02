import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { resolveBrowserExtensionPairingUrl } from "@t3tools/client-runtime/environment-access";
import {
  type BrowserEnvironmentHosts,
  defaultPairingEnvironment,
  EXTENSION_TARGETS,
  isConnectedHost,
  type PairingEnvironment,
  planBrowserPairing,
  remoteInstallCommand,
} from "@t3tools/client-runtime/preview/external-browsers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { InstalledBrowser } from "@t3tools/contracts/browserImport";
import {
  type ExternalBrowserTarget,
  externalBrowserExtensionArchivePath,
} from "@t3tools/contracts/externalBrowser";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CircleCheckIcon, CopyIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { isLoopbackHostname } from "~/environments/primary/target";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { isMacPlatform } from "~/lib/utils";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import { CommandBlock } from "../CommandBlock";
import {
  createExternalBrowserPairingLink,
  useCanPairExternalBrowser,
} from "../ExternalBrowserBridge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { usePairingBlockText } from "./PairBrowserDialog";

interface BrowserChoice {
  readonly key: string;
  /** Browser names, which stay as they are in every language. */
  readonly name: string;
  readonly target: ExternalBrowserTarget;
  /** Set for one the desktop app found on this computer, which it can open a page in. */
  readonly source: InstalledBrowser | null;
}

const ANY_BROWSERS: ReadonlyArray<BrowserChoice> = [
  { key: "chromium", name: "Chrome · Edge · Brave · Arc", target: "chromium", source: null },
  { key: "firefox", name: "Firefox · Zen", target: "firefox", source: null },
  { key: "safari", name: "Safari", target: "safari", source: null },
];

const STEPS = [
  msg("Browser"),
  msg({ context: "step that installs the browser extension" })`Install`,
  msg({ context: "step that pairs a browser with T3 Code" })`Pair`,
];

const pairedIn = (environments: ReadonlyArray<BrowserEnvironmentHosts>) =>
  environments.map(
    ({ environmentId, hosts, offline = [] }) =>
      [environmentId, new Set([...hosts, ...offline].map((host) => host.clientId))] as const,
  );

interface AddBrowserProps {
  /** Where a browser could pair, this computer's environment first. */
  readonly environments: ReadonlyArray<PairingEnvironment>;
  /** The browsers paired now, so the wizard sees a new one arrive. Only environments that reported. */
  readonly hosts: ReadonlyArray<BrowserEnvironmentHosts>;
  /** What the desktop app found on this computer; null in a browser. */
  readonly installed: ReadonlyArray<InstalledBrowser> | null;
  readonly onPair: (
    source: InstalledBrowser,
    extra: ReadonlyArray<PairingEnvironment>,
  ) => Promise<boolean>;
}

/** Walks through installing the extension in one browser and pairing it. */
export function AddBrowserWizard({
  open,
  onOpenChange,
  ...props
}: AddBrowserProps & {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <WizardPopup>
        <Steps {...props} onDone={() => onOpenChange(false)} />
      </WizardPopup>
    </Dialog>
  );
}

function Steps({
  environments,
  hosts,
  installed,
  onPair,
  onDone,
}: AddBrowserProps & { readonly onDone: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const local = environments.find((environment) => environment.local);
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [elsewhere, setElsewhere] = useState(local === undefined);
  const [choice, setChoice] = useState<BrowserChoice | null>(null);
  // What each environment had paired when it first reported, which can be after the wizard opens.
  const [known, setKnown] = useState(() => new Map(pairedIn(hosts)));
  const unseen = hosts.filter(({ environmentId }) => !known.has(environmentId));
  if (unseen.length > 0) setKnown(new Map([...known, ...pairedIn(unseen)]));
  const added = hosts
    .flatMap(({ environmentId, hosts: connected }) =>
      connected.map((host) => ({ environmentId, host })),
    )
    .find(
      ({ environmentId, host }) =>
        known.get(environmentId)?.has(host.clientId) === false && isConnectedHost(host),
    );

  // A browser on another computer cannot open this one's own address, so the rest come first.
  const others = environments.filter((environment) => !environment.local);
  const offered = elsewhere && others.length > 0 ? others : environments;
  const from = elsewhere ? defaultPairingEnvironment(offered, null) : local;
  const httpBaseUrl = useEnvironmentHttpBaseUrl(from?.environmentId ?? null);
  const reachableUrl =
    httpBaseUrl === null || isLoopbackHostname(new URL(httpBaseUrl).hostname) ? null : httpBaseUrl;
  const install = useAtomCommand(previewEnvironment.externalBrowserInstall, {
    reportFailure: false,
  });
  // By target: going back to pick another browser leaves the first one's folder arriving late.
  const [results, setResults] = useState<Partial<Record<ExternalBrowserTarget, Unpacked>>>({});
  const unpacked: Unpacked = (choice && results[choice.target]) ?? { status: "unpacking" };
  /** Unpacks the extension on the environment's computer, where the browser loads it from. */
  const openInstallStep = async (target: ExternalBrowserTarget) => {
    setStep(1);
    if (elsewhere || local === undefined) return;
    const show = (result: Unpacked) => setResults((current) => ({ ...current, [target]: result }));
    show({ status: "unpacking" });
    const result = await install({
      environmentId: local.environmentId,
      input: { target },
    });
    if (result._tag === "Success") {
      const { directory, inApp } = result.value;
      show({ status: "unpacked", directory, inApp: inApp === true });
      return;
    }
    const error = squashAtomCommandFailure(result);
    show({
      status: "failed",
      message: error instanceof Error ? error.message : null,
    });
  };

  const title = gt`Add a browser`;
  if (added !== undefined) {
    const environment = environments.find((entry) => entry.environmentId === added.environmentId);
    return (
      <>
        <WizardHeader title={title} />
        <WizardPanel>
          <section role="status" className="flex flex-col items-center gap-2 py-4 text-center">
            <CircleCheckIcon aria-hidden className="size-9 text-success" />
            <h3 className="text-base font-medium">
              {gt`${{ browser: added.host.browserName }} is connected`}
            </h3>
            <p className="max-w-sm text-sm text-muted-foreground">
              {gt`Agents on ${{ environment: environment?.label ?? "" }} can open tabs in it. On supervised threads, you approve each new site.`}
            </p>
          </section>
        </WizardPanel>
        <WizardFooter>
          <Button onClick={onDone}>
            <T>Done</T>
          </Button>
        </WizardFooter>
      </>
    );
  }

  const choices =
    elsewhere || installed === null || installed.length === 0
      ? ANY_BROWSERS
      : installed.map((source) => ({
          key: source.id,
          name: source.name,
          target: EXTENSION_TARGETS[source.id],
          source,
        }));
  return (
    <>
      <WizardHeader title={title}>
        <WizardSteps
          steps={STEPS.map((label) => m(label))}
          currentStep={step}
          isStepDisabled={(index) => index > step}
          onStepChange={(index) => setStep(index as 0 | 1 | 2)}
        />
      </WizardHeader>
      <WizardPanel>
        {step === 0 || choice === null ? (
          <BrowserStep
            choices={choices}
            choice={choice}
            onChoose={setChoice}
            elsewhere={elsewhere && local !== undefined}
          />
        ) : step === 1 ? (
          <section className="space-y-4">
            <h3 className="text-sm font-medium">
              <T>Install the T3 Code extension</T>
            </h3>
            {!elsewhere ? (
              <LocalInstall target={choice.target} unpacked={unpacked} />
            ) : reachableUrl === null ? (
              <p className="text-sm text-muted-foreground">
                <T>
                  Other computers cannot reach this T3 Code yet. Connect to it at an address they
                  can open, such as its Tailscale address, then try again.
                </T>
              </p>
            ) : (
              <RemoteInstall httpBaseUrl={reachableUrl} target={choice.target} />
            )}
          </section>
        ) : (
          <PairStep
            choice={choice}
            environments={offered}
            local={elsewhere ? undefined : local}
            onPair={onPair}
          />
        )}
      </WizardPanel>
      <WizardFooter
        leading={
          step === 2 ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" tone="muted" />
              <T>Waiting for the browser…</T>
            </p>
          ) : step === 0 && local !== undefined ? (
            <Button
              variant="ghost-muted"
              onClick={() => {
                setElsewhere(!elsewhere);
                setChoice(null);
              }}
            >
              {elsewhere ? <T>Use this computer</T> : <T>It's on another computer</T>}
            </Button>
          ) : undefined
        }
      >
        {step === 0 ? null : (
          <Button variant="outline" onClick={() => setStep(step === 2 ? 1 : 0)}>
            <T>Back</T>
          </Button>
        )}
        {step === 2 ? null : (
          <Button
            disabled={
              choice === null ||
              (step === 1 && (elsewhere ? reachableUrl === null : unpacked.status !== "unpacked"))
            }
            onClick={() => {
              if (choice === null) return;
              if (step === 0) void openInstallStep(choice.target);
              else setStep(2);
            }}
          >
            <T>Next</T>
          </Button>
        )}
      </WizardFooter>
    </>
  );
}

function BrowserStep({
  choices,
  choice,
  onChoose,
  elsewhere,
}: {
  readonly choices: ReadonlyArray<BrowserChoice>;
  readonly choice: BrowserChoice | null;
  readonly onChoose: (choice: BrowserChoice) => void;
  /** The user said it is not on this computer, where T3 Code runs too. */
  readonly elsewhere: boolean;
}) {
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">
        {elsewhere ? (
          <T>Which browser on the other computer?</T>
        ) : (
          <T>Which browser should agents use?</T>
        )}
      </h3>
      <div className="grid gap-2">
        {choices.map((entry) => (
          <button
            key={entry.key}
            type="button"
            aria-pressed={choice?.key === entry.key}
            onClick={() => onChoose(entry)}
            className="w-full cursor-pointer rounded-lg border border-border px-3 py-2.5 text-left text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:border-primary aria-pressed:bg-primary/8"
          >
            {entry.name}
          </button>
        ))}
      </div>
    </section>
  );
}

type Unpacked =
  | { readonly status: "unpacking" }
  | { readonly status: "unpacked"; readonly directory: string; readonly inApp: boolean }
  | { readonly status: "failed"; readonly message: string | null };

function Instructions({ children }: { readonly children: ReactNode }) {
  return (
    <ol className="list-decimal space-y-4 ps-5 text-sm marker:text-muted-foreground">{children}</ol>
  );
}

function LocalInstall({
  target,
  unpacked,
}: {
  readonly target: ExternalBrowserTarget;
  readonly unpacked: Unpacked;
}) {
  const gt = useGT();
  const mac = isMacPlatform(navigator.platform);
  if (unpacked.status === "unpacking") return <Spinner size="sm" tone="muted" />;
  if (unpacked.status === "failed") {
    return (
      <p role="alert" className="text-sm text-destructive-foreground">
        {unpacked.message ?? gt`The extension could not be installed.`}
      </p>
    );
  }
  const { directory, inApp } = unpacked;
  if (target === "chromium") {
    return (
      <Instructions>
        <li>
          <T>Open chrome://extensions and turn on Developer mode.</T>
        </li>
        <li className="space-y-2">
          <p>
            {mac
              ? gt`Choose Load unpacked, press ⌘⇧G and paste this path:`
              : gt`Choose Load unpacked and pick this folder:`}
          </p>
          <CopyField value={directory} label={gt`Copy path`} />
          <p className="text-xs text-muted-foreground">
            <T>Already loaded from there? Press its reload button instead.</T>
          </p>
        </li>
      </Instructions>
    );
  }
  if (target === "firefox") {
    return (
      <Instructions>
        <li>
          <T>Open about:debugging#/runtime/this-firefox.</T>
        </li>
        <li className="space-y-2">
          <p>
            {mac
              ? gt`Choose Load Temporary Add-on, press ⌘⇧G, paste this path and pick manifest.json:`
              : gt`Choose Load Temporary Add-on and pick manifest.json in this folder:`}
          </p>
          <CopyField value={directory} label={gt`Copy path`} />
          <p className="text-xs text-muted-foreground">
            <T>Firefox forgets it when it quits, so load it again after a restart.</T>
          </p>
        </li>
      </Instructions>
    );
  }
  return inApp ? (
    <p className="text-sm">
      <T>
        Open Safari &gt; Settings &gt; Extensions and turn on T3 Code. If it is not listed, quit and
        reopen T3 Code once.
      </T>
    </p>
  ) : (
    <Instructions>
      <li className="space-y-2">
        <p>
          <T>Run this in Terminal. Safari needs the extension inside an app, which Xcode builds.</T>
        </p>
        <CommandBlock
          command={`xcrun safari-web-extension-converter "${directory}" --macos-only --app-name "T3 Code for Safari"`}
        />
      </li>
      <li>
        <T>Run the Xcode project it opens.</T>
      </li>
      <li>
        <T>
          In Safari, allow unsigned extensions in the Develop menu, then turn the extension on in
          Settings &gt; Extensions.
        </T>
      </li>
    </Instructions>
  );
}

function RemoteInstall({
  httpBaseUrl,
  target,
}: {
  readonly httpBaseUrl: string;
  readonly target: ExternalBrowserTarget;
}) {
  const command = remoteInstallCommand(httpBaseUrl, target);
  const archive = environmentEndpointUrl(httpBaseUrl, externalBrowserExtensionArchivePath(target));
  return (
    <div className="space-y-3 text-sm">
      {command === null ? (
        <p>
          <T>
            The connection to this environment is not encrypted, so the download could be changed on
            the way. Download it on a network you trust, or reach the environment over HTTPS, for
            example with Tailscale Serve.
          </T>
        </p>
      ) : (
        <>
          <p>
            <T>
              Run this on the machine your browser runs on. It unpacks the extension and prints how
              to load it.
            </T>
          </p>
          <CommandBlock command={command} />
        </>
      )}
      <Button size="xs" variant="link" render={<a href={archive} download />}>
        {command === null ? <T>Download the .zip</T> : <T>Or download the .zip</T>}
      </Button>
    </div>
  );
}

function PairStep({
  choice,
  environments,
  local,
  onPair,
}: {
  readonly choice: BrowserChoice;
  readonly environments: ReadonlyArray<PairingEnvironment>;
  readonly local: PairingEnvironment | undefined;
  readonly onPair: AddBrowserProps["onPair"];
}) {
  const blockText = usePairingBlockText();
  const pairable = environments.filter(({ blocked }) => blocked === null);
  const [first] = environments;
  return (
    <section className="space-y-4">
      <h3 className="text-sm font-medium">
        <T>Pair it with T3 Code</T>
      </h3>
      {local?.blocked === null && choice.source !== null ? (
        <PairHere
          name={choice.name}
          source={choice.source}
          environments={environments}
          onPair={onPair}
        />
      ) : local?.blocked === null ? (
        <PairInDefaultBrowser environmentId={local.environmentId} />
      ) : pairable.length > 0 ? (
        <PairWithLink environments={pairable} />
      ) : first?.blocked ? (
        <p className="text-sm text-muted-foreground">{blockText(first.blocked)}</p>
      ) : null}
    </section>
  );
}

/** The desktop app opens the pairing page in the very browser, for several environments at once. */
function PairHere({
  name,
  source,
  environments,
  onPair,
}: {
  readonly name: string;
  readonly source: InstalledBrowser;
  readonly environments: ReadonlyArray<PairingEnvironment>;
  readonly onPair: AddBrowserProps["onPair"];
}) {
  const gt = useGT();
  const blockText = usePairingBlockText();
  const [picked, setPicked] = useState<ReadonlyMap<EnvironmentId, boolean>>(new Map());
  const [busy, setBusy] = useState(false);
  const { rows, extra } = planBrowserPairing(
    { key: source.id, name, detail: null, source, connections: [] },
    environments,
    { launchable: true, picked },
  );
  return (
    <>
      {rows.length < 2 ? (
        <p className="text-sm text-muted-foreground">
          {gt`T3 Code opens a page in ${{ browser: name }}, and the extension there pairs on its own.`}
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {gt`Choose whose agents may use ${{ browser: name }}. T3 Code opens a page in it, and the extension there pairs on its own.`}
          </p>
          <ul
            aria-label={gt`Environments`}
            className="max-h-64 divide-y overflow-y-auto rounded-lg border"
          >
            {rows.map(({ environment, pairable, checked }) => (
              <li
                key={environment.environmentId}
                className="flex items-start gap-2.5 px-3 py-2 text-sm"
              >
                <Checkbox
                  className="mt-0.5"
                  aria-label={environment.label}
                  checked={checked}
                  disabled={busy || !pairable || environment.local}
                  onCheckedChange={(next) =>
                    setPicked((current) =>
                      new Map(current).set(environment.environmentId, next === true),
                    )
                  }
                />
                <span className="min-w-0">
                  <span dir="auto" className="block truncate font-medium">
                    {environment.label}
                  </span>
                  {environment.blocked === null ? null : (
                    <span className="block text-xs text-muted-foreground">
                      {blockText(environment.blocked)}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      <Button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await onPair(source, extra);
          setBusy(false);
        }}
      >
        {gt`Open ${{ browser: name }}`}
      </Button>
    </>
  );
}

/** A web page can open only the default browser, so a link covers the others. */
function PairInDefaultBrowser({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const [busy, setBusy] = useState(false);
  const openPage = async () => {
    setBusy(true);
    const link = await createExternalBrowserPairingLink(
      environmentId,
      resolveBrowserExtensionPairingUrl,
    );
    setBusy(false);
    if (link === null) {
      toastManager.add({ type: "error", title: gt`Could not create a pairing link` });
      return;
    }
    await openInSystemBrowser(link).catch((error: unknown) => {
      toastManager.add({
        type: "error",
        title: gt`Could not open the pairing link`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    });
  };
  return (
    <>
      <p className="text-sm text-muted-foreground">
        <T>Opens in your default browser, where the extension pairs on its own.</T>
      </p>
      <Button disabled={busy} onClick={() => void openPage()}>
        <T>Open pairing page</T>
      </Button>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t pt-4">
        <p className="flex-1 basis-40 text-sm text-muted-foreground">
          <T>Not your default browser? Paste a link in the extension instead.</T>
        </p>
        <PairingLinkButton environmentId={environmentId} />
      </div>
    </>
  );
}

function PairWithLink({
  environments,
}: {
  readonly environments: ReadonlyArray<PairingEnvironment>;
}) {
  const gt = useGT();
  const [pickedId, setPickedId] = useState<EnvironmentId | null>(null);
  const picked = defaultPairingEnvironment(environments, pickedId);
  if (picked === undefined) return null;
  return (
    <>
      <p className="text-sm text-muted-foreground">
        <T>
          Copy a link, click the T3 Code icon in that browser&rsquo;s toolbar and paste it. It works
          once.
        </T>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {environments.length > 1 ? (
          <Select value={picked.environmentId} onValueChange={(value) => setPickedId(value)}>
            <SelectTrigger
              size="sm"
              className="w-full min-w-0 sm:w-56"
              aria-label={gt`Environment to pair with`}
            >
              <SelectValue>{picked.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              {environments.map((environment) => (
                <SelectItem key={environment.environmentId} value={environment.environmentId}>
                  {environment.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        <PairingLinkButton key={picked.environmentId} environmentId={picked.environmentId} />
      </div>
    </>
  );
}

function CopyField({ value, label }: { readonly value: string; readonly label: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1500 });
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2">
      <code dir="ltr" className="min-w-0 break-all font-mono text-xs text-foreground">
        {value}
      </code>
      <Button size="xs" variant="outline" onClick={() => copyToClipboard(value, undefined)}>
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        {isCopied ? gt`Copied` : label}
      </Button>
    </div>
  );
}

const PAIRING_LINK_CLIPBOARD_TARGET = {
  target: "pairing link",
  unavailableMessage: msg("Clipboard API is unavailable while copying the pairing link."),
  failureMessage: msg("Failed to copy the pairing link to the clipboard."),
};

/** Renders its button and then the link it could not copy as siblings, so the parent lays them out. */
export function PairingLinkButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canPair = useCanPairExternalBrowser(environmentId);
  const [creating, setCreating] = useState(false);
  // A browser may refuse a copy that follows a network request, so the link stays to copy by hand.
  const [uncopied, setUncopied] = useState<string | null>(null);
  const { copyToClipboard } = useCopyToClipboard<string>({
    target: PAIRING_LINK_CLIPBOARD_TARGET,
    onCopy: () => {
      setUncopied(null);
      toastManager.add({
        type: "success",
        title: gt`Pairing link copied`,
        description: gt`Paste it in the extension's popup. It works once.`,
      });
    },
    onError: (_error, link) => setUncopied(link),
  });

  const create = async () => {
    setCreating(true);
    const link = await createExternalBrowserPairingLink(environmentId);
    setCreating(false);
    if (link === null) {
      toastManager.add({ type: "error", title: gt`Could not create a pairing link` });
      return;
    }
    copyToClipboard(link, link);
  };

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={!canPair || creating}
        onClick={() => void create()}
      >
        <T>Copy pairing link</T>
      </Button>
      {uncopied === null ? null : (
        <div className="order-1 flex min-w-0 basis-full items-center gap-2">
          <Input
            readOnly
            size="sm"
            aria-label={gt`Pairing link`}
            value={uncopied}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button size="sm" variant="outline" onClick={() => copyToClipboard(uncopied, uncopied)}>
            {gt({ context: "verb, copies a link" })`Copy`}
          </Button>
        </div>
      )}
    </>
  );
}
