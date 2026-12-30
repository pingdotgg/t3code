import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as ProcessRunner from "../processRunner.ts";

const DMI_ROOT = "/sys/class/dmi/id";
const KERNEL_RELEASE_PATH = "/proc/sys/kernel/osrelease";

// SMBIOS 3.x System Enclosure types (table 17).
const DMI_CHASSIS_KINDS: Readonly<Record<string, EnvironmentMachineKind>> = {
  "3": "desktop",
  "4": "desktop",
  "5": "desktop",
  "6": "desktop",
  "7": "desktop",
  "8": "laptop",
  "9": "laptop",
  "10": "laptop",
  "13": "desktop",
  "14": "laptop",
  "15": "desktop",
  "16": "desktop",
  "17": "server",
  "18": "server",
  "19": "server",
  "20": "server",
  "21": "server",
  "22": "server",
  "23": "server",
  "24": "server",
  "28": "server",
  "31": "laptop",
  "32": "laptop",
  "35": "desktop",
};

// VMs read as cloud regardless of chassis. Match Hyper-V's product, since Surface shares its vendor.
const VIRTUALIZATION_MARKERS = [
  "qemu",
  "kvm",
  "bochs",
  "vmware",
  "virtualbox",
  "innotek",
  "xen",
  "parallels",
  "amazon ec2",
  "google compute engine",
  "digitalocean",
  "hetzner",
  "linode",
  "vultr",
  "scaleway",
  "openstack",
  "cloud",
  "virtual machine",
];

function normalize(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function machineKindFromAppleProductName(name: string): EnvironmentMachineKind | null {
  const normalized = name.trim().toLowerCase().replaceAll(/\s+/g, "");
  if (normalized.startsWith("macmini")) return "mac-mini";
  if (normalized.startsWith("macstudio")) return "mac-studio";
  if (normalized.startsWith("macbook")) return "laptop";
  if (normalized.startsWith("imac") || normalized.startsWith("macpro")) return "desktop";
  return null;
}

function namesVirtualMachine(sysVendor: string | null, productName: string | null): boolean {
  const vendorAndProduct = `${sysVendor ?? ""} ${productName ?? ""}`.toLowerCase();
  return VIRTUALIZATION_MARKERS.some((marker) => vendorAndProduct.includes(marker));
}

function machineKindFromDmi(input: {
  readonly chassisType: string | null;
  readonly sysVendor: string | null;
  readonly productName: string | null;
}): EnvironmentMachineKind | null {
  const productName = input.productName ?? "";
  if (namesVirtualMachine(input.sysVendor, input.productName)) {
    return "cloud";
  }
  const appleKind = machineKindFromAppleProductName(productName);
  if (appleKind !== null) {
    return appleKind;
  }
  return input.chassisType === null ? null : (DMI_CHASSIS_KINDS[input.chassisType] ?? null);
}

const readOptionalFile = Effect.fn("readOptionalFile")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(path).pipe(
    Effect.map(normalize),
    Effect.orElseSucceed(() => null),
  );
});

const runProbe = Effect.fn("runMachineProbe")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly timeout?: Duration.Input;
}) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  return yield* processRunner
    .run({
      command: input.command,
      args: input.args,
      timeout: input.timeout ?? "5 seconds",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.map((result) => (result.code === 0 ? normalize(result.stdout) : null)),
      Effect.orElseSucceed(() => null),
    );
});

// Apple silicon exposes IOKit's marketing name; Intel needs the hw.model fallback.
const detectDarwinMachineKind = Effect.fn("detectDarwinMachineKind")(function* () {
  const ioreg = yield* runProbe({ command: "ioreg", args: ["-rd1", "-n", "product"] });
  const productName = ioreg?.match(/"product-name"\s*=\s*<"([^"]+)">/)?.[1] ?? null;
  const fromProductName =
    productName === null ? null : machineKindFromAppleProductName(productName);
  if (fromProductName !== null) {
    return fromProductName;
  }
  const model = yield* runProbe({ command: "sysctl", args: ["-n", "hw.model"] });
  return model === null ? null : machineKindFromAppleProductName(model);
});

const isWslKernel = (kernelRelease: string | null): boolean =>
  kernelRelease?.toLowerCase().includes("microsoft") === true;

const detectLinuxMachineKind = Effect.fn("detectLinuxMachineKind")(function* () {
  const [kernelRelease, chassisType, sysVendor, productName] = yield* Effect.all([
    readOptionalFile(KERNEL_RELEASE_PATH),
    readOptionalFile(`${DMI_ROOT}/chassis_type`),
    readOptionalFile(`${DMI_ROOT}/sys_vendor`),
    readOptionalFile(`${DMI_ROOT}/product_name`),
  ]);
  // Check WSL first; WSL 2 presents as a Hyper-V VM in DMI.
  if (isWslKernel(kernelRelease)) {
    return "linux";
  }
  return machineKindFromDmi({ chassisType, sysVendor, productName });
});

// Only WSL modes sharing the Windows network (mirrored, bridged, wsl1) are LAN-reachable; NAT and missing wslinfo fail closed.
const isWslNetworkingLanReachable = Effect.fn("isWslNetworkingLanReachable")(function* () {
  const networkingMode = yield* runProbe({
    command: "wslinfo",
    args: ["--networking-mode"],
    timeout: "2 seconds",
  });
  const normalized = networkingMode?.toLowerCase();
  return normalized === "mirrored" || normalized === "bridged" || normalized === "wsl1";
});

/**
 * Whether to keep this Linux host off the LAN by default: any virtual machine, except WSL sharing
 * the Windows network. Unlike the machine kind, no setting overrides it, because it decides what
 * the server exposes. The CPU flag catches x86 hosts whose DMI names no known vendor.
 */
export const isLinuxVirtualMachine = Effect.fn("isLinuxVirtualMachine")(function* () {
  const [kernelRelease, sysVendor, productName, cpuInfo] = yield* Effect.all([
    readOptionalFile(KERNEL_RELEASE_PATH),
    readOptionalFile(`${DMI_ROOT}/sys_vendor`),
    readOptionalFile(`${DMI_ROOT}/product_name`),
    readOptionalFile("/proc/cpuinfo"),
  ]);
  if (isWslKernel(kernelRelease)) return !(yield* isWslNetworkingLanReachable());
  // Every Linux host can read its CPU info, so a failed read must not open the LAN.
  return (
    cpuInfo === null ||
    namesVirtualMachine(sysVendor, productName) ||
    /^flags\s*:.*\bhypervisor\b/m.test(cpuInfo)
  );
});

// Overrides detection, e.g. for staged demos on a VM that should read as a laptop.
const machineKindOverride = Config.schema(
  EnvironmentMachineKind,
  "T3CODE_ENVIRONMENT_MACHINE_KIND",
).pipe(Config.option);

export const detectServerEnvironmentMachineKind = Effect.fn("detectServerEnvironmentMachineKind")(
  function* () {
    const override = yield* machineKindOverride.pipe(
      Effect.orElseSucceed(() => Option.none<EnvironmentMachineKind>()),
    );
    if (Option.isSome(override)) {
      return override.value;
    }
    const platform = yield* HostProcess.Platform;
    switch (platform) {
      case "darwin":
        return yield* detectDarwinMachineKind();
      case "linux":
        return yield* detectLinuxMachineKind();
      default:
        return null;
    }
  },
);
