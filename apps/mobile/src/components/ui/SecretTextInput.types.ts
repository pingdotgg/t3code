export interface SecretTextInputHandle {
  readonly focus: () => void;
}

export interface SecretTextInputProps {
  readonly accessibilityLabel: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  /** Receives the field's current text, so a submit never uses a stale render of it. */
  readonly onSubmitEditing: (value: string) => void;
  readonly editable: boolean;
  /** Hides masked text on iOS, which offers to save a masked field that leaves with text in it. */
  readonly saving?: boolean;
  /** False shows the text with no eye toggle, for a value such as an email. Defaults to true. */
  readonly secret?: boolean;
  /** Drops the box, for a field inside a list row. */
  readonly plain?: boolean;
  /** "next" keeps the keyboard open for the following field. */
  readonly returnKeyType?: "next" | "done";
  readonly onMount?: (handle: SecretTextInputHandle | null) => void;
}
