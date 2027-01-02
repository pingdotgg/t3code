import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import {
  convertIpv4Bases,
  getSubnetSplitPage,
  planSubnetSplit,
  type Ipv4BaseFormat,
  type SubnetDetails,
  type SubnetSplitMode,
  type SubnetSplitPlan,
} from "./subnet.logic";
import { CopyableInputRow } from "./ToolFields";
import { useToolInput } from "./toolboxStore";

const SPLIT_PAGE_SIZE = 25;
const SUBNET_COUNT_PRESETS = [2, 4, 8, 16] as const;

function SubnetSplitPagination({
  page,
  totalPages,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  onPageChange: (nextPage: number) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="text-muted-foreground tabular-nums">
        {gt("Page {page} of {total}", { page: page + 1, total: totalPages })}
      </span>
      <div className="flex gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={page <= 0}
          onClick={() => onPageChange(page - 1)}
        >
          {gt("Previous")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={page + 1 >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          {gt("Next")}
        </Button>
      </div>
    </div>
  );
}

function SubnetSplitTable({
  plan,
  page,
  onPageChange,
}: {
  plan: SubnetSplitPlan;
  page: number;
  onPageChange: (nextPage: number) => void;
}) {
  const gt = useGT();
  const totalPages = Math.ceil(plan.subnetCount / SPLIT_PAGE_SIZE);
  const rows = getSubnetSplitPage(plan, page, SPLIT_PAGE_SIZE);
  return (
    <>
      <p className="font-mono text-xs text-muted-foreground tabular-nums">
        {gt(
          "/{prefix} ({mask}) · {count, plural, one {{count} subnet} other {{count} subnets}} · {hosts, plural, one {{hosts} usable host} other {{hosts} usable hosts}}",
          {
            prefix: plan.newPrefix,
            mask: plan.maskDotted,
            count: plan.subnetCount,
            hosts: plan.usablePerSubnet,
          },
        )}
      </p>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>#</TableHead>
              <TableHead>{gt("Network")}</TableHead>
              <TableHead>{gt("Usable range")}</TableHead>
              <TableHead>{gt("Broadcast")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.index}>
                <TableCell>
                  <span className="font-mono text-muted-foreground tabular-nums">{row.index}</span>
                </TableCell>
                <TableCell>
                  <span className="select-text font-mono tabular-nums">{row.network}</span>
                </TableCell>
                <TableCell>
                  <span className="select-text font-mono tabular-nums">{row.usableRange}</span>
                </TableCell>
                <TableCell>
                  <span className="select-text font-mono tabular-nums">{row.broadcast}</span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {totalPages > 1 ? (
        <SubnetSplitPagination page={page} totalPages={totalPages} onPageChange={onPageChange} />
      ) : null}
    </>
  );
}

function SplitModeButtons({
  mode,
  onModeChange,
}: {
  mode: SubnetSplitMode;
  onModeChange: (mode: SubnetSplitMode) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        type="button"
        size="sm"
        variant={mode === "subnets" ? "secondary" : "outline"}
        aria-pressed={mode === "subnets"}
        onClick={() => onModeChange("subnets")}
      >
        {gt("By subnet count")}
      </Button>
      <Button
        type="button"
        size="sm"
        variant={mode === "hosts" ? "secondary" : "outline"}
        aria-pressed={mode === "hosts"}
        onClick={() => onModeChange("hosts")}
      >
        {gt("By hosts per subnet")}
      </Button>
    </div>
  );
}

function SplitValueInput({
  mode,
  value,
  invalid,
  onValueChange,
}: {
  mode: SubnetSplitMode;
  value: string;
  invalid: boolean;
  onValueChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid min-w-36 flex-1 gap-1 text-xs">
        {mode === "subnets" ? gt("Subnet count") : gt("Hosts per subnet")}
        <Input
          size="sm"
          font="mono"
          inputMode="numeric"
          spellCheck={false}
          autoComplete="off"
          aria-invalid={invalid}
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
        />
      </label>
      {mode === "subnets" ? (
        <div className="flex flex-wrap gap-1">
          {SUBNET_COUNT_PRESETS.map((preset) => (
            <Button
              key={preset}
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onValueChange(String(preset))}
            >
              {preset}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function SubnetSplitterSection({ base }: { base: SubnetDetails | null }) {
  const gt = useGT();
  const [rawMode, setMode] = useToolInput("subnetSplitMode", "subnets");
  const [rawValue, setValue] = useToolInput("subnetSplitValue", "4");
  const [pageState, setPageState] = useState({ key: "", page: 0 });

  const mode: SubnetSplitMode = rawMode === "hosts" ? "hosts" : "subnets";
  const parsedValue = /^\s*\d+\s*$/.test(rawValue) ? Number(rawValue.trim()) : Number.NaN;
  const plan = base ? planSubnetSplit(base.network, base.prefix, mode, parsedValue) : null;
  const splitKey = `${base?.cidr ?? ""}:${mode}:${rawValue}`;
  const currentPage = pageState.key === splitKey ? pageState.page : 0;

  return (
    <section aria-label={gt("Subnet splitter")} className="grid min-w-0 gap-2.5 border-b pb-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{gt("Subnet splitter")}</h3>
        {base ? <span className="font-mono text-xs text-muted-foreground">{base.cidr}</span> : null}
      </div>
      <SplitModeButtons mode={mode} onModeChange={setMode} />
      <SplitValueInput
        mode={mode}
        value={rawValue}
        invalid={plan !== null && "error" in plan}
        onValueChange={setValue}
      />
      {!base ? (
        <p className="text-xs text-muted-foreground">
          {gt("Enter a valid IPv4 network above to split it.")}
        </p>
      ) : plan && "error" in plan ? (
        <p role="alert" className="text-sm text-destructive">
          {plan.error === "too-many-subnets"
            ? gt("Too many subnets for /{prefix}.", { prefix: base.prefix })
            : plan.error === "too-many-hosts"
              ? gt("Requested hosts per subnet exceed /{prefix}.", { prefix: base.prefix })
              : gt("Enter a positive whole number.")}
        </p>
      ) : plan ? (
        <SubnetSplitTable
          plan={plan}
          page={currentPage}
          onPageChange={(nextPage) => setPageState({ key: splitKey, page: nextPage })}
        />
      ) : null}
    </section>
  );
}

export function Ipv4BaseConverterSection() {
  const gt = useGT();
  const [savedDotted, setSavedDotted] = useToolInput("subnetConvertDotted", "192.168.1.10");
  const [edit, setEdit] = useState<{ format: Ipv4BaseFormat; value: string } | null>(null);

  const activeFormat: Ipv4BaseFormat = edit?.format ?? "dotted";
  const activeValue = edit?.value ?? savedDotted;
  const converted = convertIpv4Bases(activeValue, activeFormat);
  const invalid = activeValue.trim() !== "" && converted === null;

  const rows: ReadonlyArray<{ format: Ipv4BaseFormat; label: string }> = [
    { format: "dotted", label: gt("Dotted decimal") },
    { format: "integer", label: gt("32-bit integer") },
    { format: "hex", label: gt("Hexadecimal") },
    { format: "binary", label: gt("Binary") },
  ];

  return (
    <section aria-label={gt("IPv4 base converter")} className="grid min-w-0 gap-2.5">
      <h3 className="text-sm font-medium">{gt("IPv4 base converter")}</h3>
      <div className="grid min-w-0 gap-2">
        {rows.map(({ format, label }) => (
          <CopyableInputRow
            key={format}
            label={label}
            value={edit?.format === format ? edit.value : (converted?.[format] ?? "")}
            copyValue={converted?.[format] ?? ""}
            copyAriaLabel={gt("Copy {field}", { field: label })}
            invalid={invalid && activeFormat === format}
            onChange={(next) => {
              setEdit({ format, value: next });
              const parsed = convertIpv4Bases(next, format);
              if (parsed) setSavedDotted(parsed.dotted);
            }}
          />
        ))}
      </div>
      {invalid ? (
        <p role="alert" className="text-sm text-destructive">
          {gt("Enter a valid IPv4 address in the selected format.")}
        </p>
      ) : null}
    </section>
  );
}
