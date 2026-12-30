import type {
  CabriCodeAdminOrgTheme,
  CabriCodeOrgThemeCreateInput,
  CabriCodeOrgThemesState,
  CabriCodeOrgThemeUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import { type CabriCodeOrgId, CabriCodeValidationError } from "@t3tools/contracts/cabricodeCloud";
import { PlusIcon, UploadIcon } from "lucide-react";

import { callAdmin } from "../../lib/adminApi";
import { APPEARANCES, colorsOf } from "../../lib/orgTheme";
import { draftOfTheme, NEW_THEME, themeInputOf } from "../../lib/themeDraft";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { Timestamp } from "../Timestamp";
import { Badge } from "../ui/badge";
import { Cell, EmptyRow, Table } from "../ui/table";
import { ThemeSwatches } from "./ThemeSwatches";
import { readThemeDraft, ThemeStudio } from "./ThemeStudio";

const COLUMNS = ["Theme", "Colors", "Appearances", "Changed", ""];

export const createTheme = (orgId: CabriCodeOrgId, payload: CabriCodeOrgThemeCreateInput) =>
  callAdmin((client) => client.orgThemesAdmin.create({ params: { orgId }, payload }));
export const updateTheme = (
  orgId: CabriCodeOrgId,
  themeId: string,
  payload: CabriCodeOrgThemeUpdateInput,
) => callAdmin((client) => client.orgThemesAdmin.update({ params: { orgId, themeId }, payload }));
export const deleteTheme = (orgId: CabriCodeOrgId, themeId: string) =>
  callAdmin((client) => client.orgThemesAdmin.delete({ params: { orgId, themeId } }));

export const themeOfForm = (fields: FormData): CabriCodeOrgThemeCreateInput => {
  const draft = readThemeDraft(fields);
  if (!draft) throw new CabriCodeValidationError({ detail: "Choose or paste a theme file first." });
  return themeInputOf(draft);
};

function ThemeRow({
  theme,
  orgId,
  isDefault,
  readOnly,
}: {
  readonly theme: CabriCodeAdminOrgTheme;
  readonly orgId: CabriCodeOrgId;
  readonly isDefault: boolean;
  readonly readOnly: boolean;
}) {
  const colors = colorsOf(theme.definition);
  return (
    <tr>
      <Cell>
        <div className="flex items-center gap-2 font-medium whitespace-nowrap">
          {theme.label}
          {isDefault && <Badge tone="success">Default</Badge>}
        </div>
        <div className="font-mono text-xs text-muted-foreground">{theme.themeId}</div>
      </Cell>
      <Cell>
        <div className="w-44">
          <ThemeSwatches colors={colors} />
        </div>
      </Cell>
      <Cell>
        <div className="flex gap-1">
          {APPEARANCES.map(
            (appearance) => colors[appearance] && <Badge key={appearance}>{appearance}</Badge>,
          )}
          {theme.definition.css && <Badge>CSS</Badge>}
        </div>
      </Cell>
      <Cell>
        <Timestamp value={theme.updatedAt} />
      </Cell>
      <Cell>
        {!readOnly && (
          <div className="flex justify-end gap-2">
            <FormDialog
              label="Edit"
              accessibleLabel={`Edit ${theme.label}`}
              size="sm"
              wide
              title={`Edit ${theme.label}`}
              description="Everyone who uses this theme gets the change when their app next checks."
              submitLabel="Save theme"
              successMessage="Theme saved"
              onSubmit={async (fields) => {
                const { label, definition } = themeOfForm(fields);
                return updateTheme(orgId, theme.themeId, { label, definition });
              }}
            >
              <ThemeStudio start={draftOfTheme(theme)} />
            </FormDialog>
            <ConfirmButton
              label="Delete"
              accessibleLabel={`Delete ${theme.label}`}
              variant="danger"
              disabled={isDefault}
              title={`Delete ${theme.label}?`}
              description="People who use it go back to the stock theme."
              successMessage="Theme deleted"
              onConfirm={() => deleteTheme(orgId, theme.themeId)}
            />
          </div>
        )}
      </Cell>
    </tr>
  );
}

export function CustomThemes({
  orgId,
  state,
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly state: CabriCodeOrgThemesState;
  readonly readOnly: boolean;
}) {
  const save = async (fields: FormData) => createTheme(orgId, themeOfForm(fields));
  return (
    <section aria-label="Custom themes" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Custom themes</h2>
          <p className="text-muted-foreground">
            Members can choose these beside the built-in themes, and only while they are in this
            organization.
          </p>
        </div>
        {!readOnly && (
          <div className="flex flex-wrap gap-2">
            <FormDialog
              label="Import VS Code theme"
              icon={<UploadIcon aria-hidden />}
              wide
              title="Import a VS Code theme"
              description="Use a color theme's .json file. Import a light and a dark file one after the other to make one theme of both."
              submitLabel="Add theme"
              successMessage="Theme added"
              onSubmit={save}
            >
              <ThemeStudio start={null} />
            </FormDialog>
            <FormDialog
              label="New theme"
              icon={<PlusIcon aria-hidden />}
              wide
              title="New theme"
              description="Pick a few colors. The studio works out the ones that go with them."
              submitLabel="Add theme"
              successMessage="Theme added"
              onSubmit={save}
            >
              <ThemeStudio start={NEW_THEME} isNew />
            </FormDialog>
          </div>
        )}
      </div>
      <Table label="Custom themes" columns={COLUMNS}>
        {state.themes.length === 0 && (
          <EmptyRow columns={COLUMNS.length}>No custom themes yet.</EmptyRow>
        )}
        {state.themes.map((theme) => (
          <ThemeRow
            key={theme.themeId}
            theme={theme}
            orgId={orgId}
            isDefault={state.defaults.defaultThemeId === theme.themeId}
            readOnly={readOnly}
          />
        ))}
      </Table>
    </section>
  );
}
