export interface DriveSearch {
  readonly env?: string | undefined;
}

export interface DriveScopeSearch {
  readonly file?: string | undefined;
}

// The router reads a bare `key=42` as a number.
const text = (value: unknown): string | undefined => {
  const raw = typeof value === "number" ? String(value) : value;
  return typeof raw === "string" && raw.trim() !== "" ? raw.slice(0, 1024) : undefined;
};

// Every key is an own key, even when undefined, so a parent's raw value does not leak through.
export const driveSearchFromUrl = (raw: Record<string, unknown>): DriveSearch => ({
  env: text(raw.env),
});

export const driveScopeSearchFromUrl = (raw: Record<string, unknown>): DriveScopeSearch => ({
  file: text(raw.file),
});
