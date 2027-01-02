import { useGT } from "gt-react";
import { Button } from "../ui/button";
import {
  convertDataStorage,
  DATA_STORAGE_UNITS,
  type DataStorageBase,
  type DataStorageErrorReason,
  type DataStorageUnit,
} from "./datastore.logic";
import { CopyableInputRow } from "./ToolFields";
import { useToolInput } from "./toolboxStore";

const IEC_LABELS: Record<DataStorageUnit, string> = {
  bit: "bit (b)",
  B: "Byte (B)",
  KB: "KB (KiB)",
  MB: "MB (MiB)",
  GB: "GB (GiB)",
  TB: "TB (TiB)",
  PB: "PB (PiB)",
  EB: "EB (EiB)",
};

const SI_LABELS: Record<DataStorageUnit, string> = {
  bit: "bit (b)",
  B: "Byte (B)",
  KB: "KB",
  MB: "MB",
  GB: "GB",
  TB: "TB",
  PB: "PB",
  EB: "EB",
};

function isDataStorageUnit(value: string): value is DataStorageUnit {
  return (DATA_STORAGE_UNITS as readonly string[]).includes(value);
}

function StorageErrorText({ reason }: { reason: DataStorageErrorReason }) {
  const gt = useGT();
  const message =
    reason === "negative"
      ? gt("Enter a non-negative number.")
      : reason === "overflow"
        ? gt("Value is too large to convert.")
        : reason === "underflow"
          ? gt("Value is too small to convert.")
          : gt("Enter a valid non-negative number.");
  return (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );
}

function StorageBaseToolbar({
  base,
  canClear,
  onBaseChange,
  onClear,
}: {
  base: DataStorageBase;
  canClear: boolean;
  onBaseChange: (base: DataStorageBase) => void;
  onClear: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <div role="group" aria-label={gt("Storage base")} className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          variant={base === "binary" ? "secondary" : "outline"}
          aria-pressed={base === "binary"}
          onClick={() => onBaseChange("binary")}
        >
          {gt("Binary (1024)")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={base === "decimal" ? "secondary" : "outline"}
          aria-pressed={base === "decimal"}
          onClick={() => onBaseChange("decimal")}
        >
          {gt("Decimal (1000)")}
        </Button>
      </div>
      <div className="ms-auto">
        <Button type="button" size="sm" variant="outline" disabled={!canClear} onClick={onClear}>
          {gt("Clear")}
        </Button>
      </div>
    </div>
  );
}

export function DataStorageTool() {
  const gt = useGT();
  const [rawBase, setBase] = useToolInput("datastoreBase", "binary");
  const [rawUnit, setUnit] = useToolInput("datastoreUnit", "GB");
  const [rawValue, setValue] = useToolInput("datastoreValue");

  const base: DataStorageBase = rawBase === "decimal" ? "decimal" : "binary";
  const activeUnit: DataStorageUnit = isDataStorageUnit(rawUnit) ? rawUnit : "GB";
  const labels = base === "binary" ? IEC_LABELS : SI_LABELS;
  const result = convertDataStorage(rawValue, activeUnit, base);

  return (
    <div className="grid min-w-0 gap-3">
      <StorageBaseToolbar
        base={base}
        canClear={rawValue !== ""}
        onBaseChange={setBase}
        onClear={() => setValue("")}
      />
      {result.status === "error" ? <StorageErrorText reason={result.reason} /> : null}
      <div className="grid min-w-0 gap-2">
        {DATA_STORAGE_UNITS.map((unit) => {
          const isActive = unit === activeUnit;
          const display = isActive ? rawValue : result.status === "ok" ? result.values[unit] : "";
          const copyValue = result.status === "ok" ? result.values[unit] : "";
          return (
            <CopyableInputRow
              key={unit}
              label={labels[unit]}
              value={display}
              copyValue={copyValue}
              copyAriaLabel={gt("Copy {unit}", { unit: labels[unit] })}
              invalid={isActive && result.status === "error"}
              inputMode="decimal"
              monoLabel
              labelColumnClass="grid-cols-[minmax(5.5rem,auto)_minmax(0,1fr)_auto]"
              onChange={(next) => {
                setUnit(unit);
                setValue(next);
              }}
            />
          );
        })}
      </div>
    </div>
  );
}
