import { msg, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { Input } from "../ui/input";
import {
  calculateMaskDetails,
  calculateSubnet,
  formatIpv4,
  maskToPrefix,
  parseIpv4,
  parseIpv4Binary,
  parseIpv4Cidr,
  parseIpv4Hex,
  parsePrefix,
  prefixForRequiredHosts,
  prefixToMask,
  wildcardToPrefix,
  type Ipv4Scope,
  type SubnetDetails,
} from "./subnet.logic";
import { Ipv4BaseConverterSection, SubnetSplitterSection } from "./SubnetSections";
import { CopyableInputRow, ToolCopyButton } from "./ToolFields";
import { useToolInput } from "./toolboxStore";

const SCOPE_LABELS: Record<Ipv4Scope, string> = {
  private: msg("Private (RFC 1918)"),
  cgnat: msg("Shared / CGNAT (RFC 6598)"),
  loopback: msg("Loopback"),
  "link-local": msg("Link-local"),
  multicast: msg("Multicast"),
  reserved: msg("Reserved"),
  public: msg("Public"),
};

type MaskField = "prefix" | "mask" | "wildcard" | "hex" | "binary" | "hosts";
type CidrErrorField = "ip" | "prefix" | "mask" | null;

function DetailRow({
  label,
  value,
  copyValue,
}: {
  label: string;
  value: string;
  copyValue?: string;
}) {
  const gt = useGT();
  const textToCopy = copyValue ?? value;
  return (
    <div className="grid grid-cols-[minmax(7rem,auto)_minmax(0,1fr)_auto] items-center gap-2 py-1 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 select-text break-all font-mono tabular-nums">{value}</dd>
      <ToolCopyButton
        key={textToCopy}
        value={textToCopy}
        ariaLabel={gt("Copy {field}", { field: label })}
      />
    </div>
  );
}

function SubnetResultList({ details }: { details: SubnetDetails }) {
  const gt = useGT();
  const m = useMessages();
  const usableRange =
    details.prefix === 32
      ? details.firstUsableDotted
      : `${details.firstUsableDotted} – ${details.lastUsableDotted}`;
  const usableNote =
    details.prefix === 31
      ? gt("{count} (RFC 3021 point-to-point)", { count: details.usableHosts })
      : details.prefix === 32
        ? gt("{count} (single host)", { count: details.usableHosts })
        : String(details.usableHosts);
  const classSummary = gt("Class {ipClass} · {scope}", {
    ipClass: details.ipClass,
    scope: m(SCOPE_LABELS[details.scope]),
  });

  return (
    <dl className="divide-y rounded-md border px-2.5 py-1">
      <DetailRow label={gt("CIDR notation")} value={details.cidr} />
      <DetailRow label={gt("Subnet mask")} value={details.maskDotted} />
      <DetailRow label={gt("Mask (hex)")} value={details.maskHex} />
      <DetailRow label={gt("Mask (binary)")} value={details.maskBinary} />
      <DetailRow label={gt("Wildcard mask")} value={details.wildcardDotted} />
      <DetailRow label={gt("Network address")} value={details.networkDotted} />
      <DetailRow label={gt("Broadcast address")} value={details.broadcastDotted} />
      <DetailRow label={gt("Usable hosts range")} value={usableRange} />
      <DetailRow label={gt("Total addresses")} value={String(details.totalAddresses)} />
      <DetailRow
        label={gt("Usable host count")}
        value={usableNote}
        copyValue={String(details.usableHosts)}
      />
      <DetailRow label={gt("IP class and range")} value={classSummary} />
    </dl>
  );
}

function SubnetCidrInputs({
  ipText,
  prefixText,
  maskText,
  errorField,
  onIpChange,
  onPrefixChange,
  onMaskChange,
}: {
  ipText: string;
  prefixText: string;
  maskText: string;
  errorField: CidrErrorField;
  onIpChange: (value: string) => void;
  onPrefixChange: (value: string) => void;
  onMaskChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="grid grid-cols-1 gap-2 @min-[26rem]:grid-cols-[minmax(0,1.4fr)_5.5rem_minmax(0,1.2fr)]">
      <label className="grid min-w-0 gap-1 text-xs">
        {gt("IPv4 address (or IP/CIDR)")}
        <Input
          size="sm"
          font="mono"
          spellCheck={false}
          autoComplete="off"
          placeholder="192.168.1.10/24"
          aria-invalid={errorField === "ip"}
          value={ipText}
          onChange={(event) => onIpChange(event.target.value)}
        />
      </label>
      <label className="grid min-w-0 gap-1 text-xs">
        {gt("CIDR prefix")}
        <Input
          size="sm"
          font="mono"
          inputMode="numeric"
          spellCheck={false}
          autoComplete="off"
          aria-invalid={errorField === "prefix"}
          value={prefixText}
          onChange={(event) => onPrefixChange(event.target.value)}
        />
      </label>
      <label className="grid min-w-0 gap-1 text-xs">
        {gt("Subnet mask")}
        <Input
          size="sm"
          font="mono"
          spellCheck={false}
          autoComplete="off"
          aria-invalid={errorField === "mask"}
          value={maskText}
          onChange={(event) => onMaskChange(event.target.value)}
        />
      </label>
    </div>
  );
}

function parseMaskField(field: MaskField, raw: string): number | null {
  switch (field) {
    case "prefix":
      return parsePrefix(raw);
    case "mask": {
      const ip = parseIpv4(raw);
      return ip === null ? null : maskToPrefix(ip);
    }
    case "wildcard": {
      const ip = parseIpv4(raw);
      return ip === null ? null : wildcardToPrefix(ip);
    }
    case "hex": {
      const ip = parseIpv4Hex(raw);
      return ip === null ? null : maskToPrefix(ip);
    }
    case "binary": {
      const ip = parseIpv4Binary(raw);
      return ip === null ? null : maskToPrefix(ip);
    }
    case "hosts": {
      const trimmed = raw.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      return prefixForRequiredHosts(Number(trimmed));
    }
  }
}

function MaskSizingSection() {
  const gt = useGT();
  const [savedPrefix, setSavedPrefix] = useToolInput("subnetSizingPrefix", "24");
  const [edit, setEdit] = useState<{ field: MaskField; value: string } | null>(null);

  const activePrefix =
    edit !== null ? parseMaskField(edit.field, edit.value) : (parsePrefix(savedPrefix) ?? 24);
  const details = activePrefix !== null ? calculateMaskDetails(activePrefix) : null;
  const invalid = edit !== null && edit.value.trim() !== "" && activePrefix === null;

  const fields: ReadonlyArray<{ field: MaskField; label: string; value: string }> = [
    { field: "prefix", label: gt("CIDR prefix"), value: details ? String(details.prefix) : "" },
    { field: "mask", label: gt("Subnet mask"), value: details?.maskDotted ?? "" },
    { field: "wildcard", label: gt("Wildcard mask"), value: details?.wildcardDotted ?? "" },
    { field: "hex", label: gt("Hexadecimal"), value: details?.maskHex ?? "" },
    { field: "binary", label: gt("Binary"), value: details?.maskBinary ?? "" },
    {
      field: "hosts",
      label: gt("Required hosts"),
      value: details ? String(details.usableHosts) : "",
    },
  ];

  return (
    <section aria-label={gt("Mask and host sizing")} className="grid min-w-0 gap-2.5 border-b pb-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Mask and host sizing")}</h3>
        {details ? (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {gt("Total: {total} · Usable: {usable}", {
              total: details.totalAddresses,
              usable: details.usableHosts,
            })}
          </span>
        ) : null}
      </div>
      <div className="grid min-w-0 gap-2">
        {fields.map(({ field, label, value }) => (
          <CopyableInputRow
            key={field}
            label={label}
            value={edit?.field === field ? edit.value : value}
            copyValue={value}
            copyAriaLabel={gt("Copy {field}", { field: label })}
            invalid={invalid && edit?.field === field}
            onChange={(next) => {
              setEdit({ field, value: next });
              const parsed = parseMaskField(field, next);
              if (parsed !== null) setSavedPrefix(String(parsed));
            }}
          />
        ))}
      </div>
      {invalid ? (
        <p role="alert" className="text-sm text-destructive">
          {edit?.field === "hosts"
            ? gt("Enter a positive host count that fits in IPv4.")
            : gt("Enter a valid contiguous IPv4 subnet mask or prefix (0–32).")}
        </p>
      ) : null}
    </section>
  );
}

function stripCidrSuffix(value: string): string {
  const slash = value.indexOf("/");
  return slash === -1 ? value : value.slice(0, slash);
}

export function SubnetTool() {
  const gt = useGT();
  const [ipText, setIpText] = useToolInput("subnetIp", "192.168.1.10");
  const [prefixText, setPrefixText] = useToolInput("subnetPrefix", "24");
  const [maskText, setMaskText] = useToolInput("subnetMask", "255.255.255.0");

  const parsedCidr = parseIpv4Cidr(ipText);
  const parsedIp = parsedCidr ? parsedCidr.ip : parseIpv4(ipText);
  const parsedPrefix = parsePrefix(prefixText);
  const parsedMaskIp = parseIpv4(maskText);
  const parsedMaskPrefix = parsedMaskIp === null ? null : maskToPrefix(parsedMaskIp);

  let errorField: CidrErrorField = null;
  let error: string | null = null;
  if (parsedIp === null) {
    errorField = "ip";
    error = gt("Enter a valid IPv4 address (for example, 192.168.1.10).");
  } else if (parsedPrefix === null) {
    errorField = "prefix";
    error = gt("Enter a CIDR prefix from 0 to 32.");
  } else if (parsedMaskPrefix === null) {
    errorField = "mask";
    error = gt("Enter a contiguous IPv4 subnet mask.");
  }

  const details =
    error === null && parsedIp !== null && parsedPrefix !== null
      ? calculateSubnet(parsedIp, parsedPrefix)
      : null;

  return (
    <div className="@container grid min-w-0 gap-4">
      <section
        aria-label={gt("IPv4 / CIDR calculator")}
        className="grid min-w-0 gap-2.5 border-b pb-4"
      >
        <h3 className="text-sm font-medium">{gt("IPv4 / CIDR calculator")}</h3>
        <SubnetCidrInputs
          ipText={ipText}
          prefixText={prefixText}
          maskText={maskText}
          errorField={errorField}
          onIpChange={(value) => {
            setIpText(value);
            const cidr = parseIpv4Cidr(value);
            if (cidr) {
              setPrefixText(String(cidr.prefix));
              setMaskText(formatIpv4(prefixToMask(cidr.prefix)));
            }
          }}
          onPrefixChange={(value) => {
            setPrefixText(value);
            if (ipText.includes("/")) setIpText(stripCidrSuffix(ipText));
            const prefix = parsePrefix(value);
            if (prefix !== null) setMaskText(formatIpv4(prefixToMask(prefix)));
          }}
          onMaskChange={(value) => {
            setMaskText(value);
            if (ipText.includes("/")) setIpText(stripCidrSuffix(ipText));
            const maskIp = parseIpv4(value);
            const prefix = maskIp === null ? null : maskToPrefix(maskIp);
            if (prefix !== null) setPrefixText(String(prefix));
          }}
        />
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : details ? (
          <SubnetResultList details={details} />
        ) : null}
      </section>
      <MaskSizingSection />
      <SubnetSplitterSection base={details} />
      <Ipv4BaseConverterSection />
    </div>
  );
}
