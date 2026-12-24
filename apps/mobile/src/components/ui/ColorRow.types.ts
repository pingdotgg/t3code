export interface ColorRowProps {
  readonly label: string;
  /** Undefined for the default color. */
  readonly value: string | undefined;
  /** Writes the color out beside its well. */
  readonly showsValue?: boolean;
  /** Offers to go back to the default color. */
  readonly canClear?: boolean;
  /** Each pick is saved right away, rather than kept in a form with a Save button. */
  readonly saves?: boolean;
  readonly disabled?: boolean;
  /** Called with the color that was settled on. False when it was not saved. */
  readonly onPick: (color: string | undefined) => void | Promise<boolean>;
}
