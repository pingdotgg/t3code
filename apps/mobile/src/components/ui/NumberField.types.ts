export interface NumberFieldProps {
  readonly label: string;
  readonly min: number;
  readonly max: number;
  /** Distance between the values offered, from `min`. */
  readonly step?: number;
  /** Shown right after the number, such as `%`. */
  readonly unit?: string;
  readonly formatValue?: (value: number) => string;
  readonly value: number;
  readonly onValueChange: (value: number) => void;
  readonly disabled?: boolean;
}
