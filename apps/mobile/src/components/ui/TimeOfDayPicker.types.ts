export interface TimeOfDayPickerProps {
  /** Only the local hours and minutes are read. */
  readonly value: Date;
  readonly onChange: (value: Date) => void;
  readonly onClose: () => void;
}
