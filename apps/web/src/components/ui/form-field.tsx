/**
 * FormField: wires a label, description and error message to a form control. There is no shared
 * `field.tsx` primitive, so this is a thin composition of the existing `Label` plus an id
 * contract: the control receives `id`, `aria-describedby`, `aria-invalid` and `aria-required`
 * through a render-prop child. FormFieldGroup and FormRow are small layout helpers.
 */
import { useId, type ComponentProps, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Label } from "./label";

export interface FormFieldControlProps {
  readonly id: string;
  readonly "aria-describedby": string | undefined;
  readonly "aria-invalid": true | undefined;
  readonly "aria-required": true | undefined;
}

export interface FormFieldProps extends Omit<ComponentProps<"div">, "children"> {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /** A message shown in place of nothing when set; also marks the control invalid. */
  readonly error?: ReactNode;
  readonly required?: boolean;
  /** Screen-reader text for the required marker, supplied by the caller's translation. */
  readonly requiredLabel?: string;
  /** Receives the props to spread on the control. */
  readonly children: (control: FormFieldControlProps) => ReactNode;
}

export function FormField({
  label,
  description,
  error,
  required = false,
  requiredLabel,
  className,
  children,
  ...props
}: FormFieldProps) {
  const controlId = useId();
  const descriptionId = `${controlId}-description`;
  const errorId = `${controlId}-error`;
  const hasError = error !== undefined && error !== null && error !== false && error !== "";
  const hasDescription = description !== undefined && description !== null && description !== "";
  const describedBy = [hasDescription ? descriptionId : null, hasError ? errorId : null]
    .filter((id) => id !== null)
    .join(" ");

  return (
    <div
      data-slot="form-field"
      data-invalid={hasError ? "" : undefined}
      className={cn("flex min-w-0 flex-col gap-1.5", className)}
      {...props}
    >
      <Label htmlFor={controlId}>
        {label}
        {required ? (
          <span aria-hidden={requiredLabel ? undefined : true} className="text-destructive">
            {requiredLabel ? <span className="sr-only">{requiredLabel}</span> : null}
            <span aria-hidden>*</span>
          </span>
        ) : null}
      </Label>
      {children({
        id: controlId,
        "aria-describedby": describedBy === "" ? undefined : describedBy,
        "aria-invalid": hasError ? true : undefined,
        "aria-required": required ? true : undefined,
      })}
      {hasDescription ? (
        <p
          id={descriptionId}
          data-slot="form-field-description"
          className="text-2xs text-muted-foreground"
        >
          {description}
        </p>
      ) : null}
      {hasError ? (
        <p
          id={errorId}
          data-slot="form-field-error"
          role="alert"
          className="text-2xs text-destructive-foreground"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** A vertical stack of fields with an optional heading. */
export function FormFieldGroup({
  heading,
  className,
  children,
  ...props
}: Omit<ComponentProps<"fieldset">, "title"> & { heading?: ReactNode }) {
  return (
    <fieldset
      data-slot="form-field-group"
      className={cn("flex min-w-0 flex-col gap-3 border-0 p-0", className)}
      {...props}
    >
      {heading ? (
        <legend className="mb-1 text-xs font-medium text-foreground">{heading}</legend>
      ) : null}
      {children}
    </fieldset>
  );
}

/** Lays fields side by side, wrapping on narrow containers. */
export function FormRow({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="form-row"
      className={cn("grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-3", className)}
      {...props}
    />
  );
}
