import { useAtomValue } from "@effect/atom-react";
import { dedupeIssueSources, isMeituanServiceEnabled, issueSourceKey } from "@t3tools/contracts";
import type {
  EnvironmentId,
  Issue,
  IssueProvider,
  IssueMetadataInput,
  IssueSource,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { resolveMeituanCodeMis } from "@t3tools/client-runtime/source-control-clients";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { translateUi } from "@t3tools/shared/uiLocale";
import { useUiLanguage, useUiTranslation } from "../../hooks/useUiTranslation";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Label } from "../ui/label";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogFooter,
  DialogHeader,
  DialogPanel,
} from "../ui/dialog";
import { IssueSelect } from "./IssueSelect";
import { Checkbox } from "../ui/checkbox";
import { SearchIcon } from "lucide-react";
import { DraftFillButton } from "./DraftFillButton";
import {
  defaultMeituanDevEndDate,
  formatWorkItemDraftBody,
  MEITUAN_DEV_END_DATE_FIELD,
  requirementTrackerLabel,
  type TrackerCreateTarget,
} from "@t3tools/client-runtime/work-item";
import { issueEnvironment } from "../../state/issues";

export function TrackerCreateDialog({
  environmentId,
  target,
  close,
  created,
}: {
  environmentId: EnvironmentId;
  target: TrackerCreateTarget;
  close: () => void;
  created: (key: string, title: string, url: string) => void;
}) {
  const t = useUiTranslation();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const allowed = useAtomValue(issueEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(issueEnvironment.create);
  async function submit() {
    if (busy || !allowed || !title.trim()) return;
    setBusy(true);
    const { provider: _provider, ...scope } = target;
    const result = await create({
      environmentId,
      input: { ...scope, title: title.trim(), body, labels: [], assignees: [] },
    });
    setBusy(false);
    if (result._tag === "Success") created(result.value.key, title.trim(), result.value.url);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t("New issue")} · {requirementTrackerLabel[target.provider]} · {target.scope}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Label>
              {t("Title")}
              <Input
                value={title}
                maxLength={1024}
                required
                onChange={(event) => setTitle(event.target.value)}
              />
            </Label>
            <Label>
              {t("Description")}
              <Textarea
                value={body}
                maxLength={65536}
                onChange={(event) => setBody(event.target.value)}
              />
            </Label>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              {t("Cancel")}
            </Button>
            <Button type="submit" disabled={!allowed || busy || !title.trim()}>
              {t(busy ? "Creating..." : "Create issue")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function IssueCreateDialog({
  environmentId,
  provider: initialProvider,
  projects,
  initialProjectId,
  threadId,
  autoFillFromThread = false,
  lockProject = false,
  close,
  created,
}: {
  environmentId: EnvironmentId;
  provider: IssueProvider;
  projects: ReadonlyArray<{ id: ProjectId; title: string }>;
  initialProjectId?: ProjectId;
  threadId?: ThreadId;
  autoFillFromThread?: boolean;
  lockProject?: boolean;
  close: () => void;
  created: (issue: Issue, target: IssueSource & { readonly projectId: ProjectId }) => void;
}) {
  const t = useUiTranslation();
  const uiLanguage = useUiLanguage();
  const [projectId, setProjectId] = useState(initialProjectId ?? projects[0]?.id);
  const [selectedSourceKey, setSelectedSourceKey] = useState("");
  const sourceQuery = useEnvironmentQuery(
    projectId
      ? sourceControlEnvironment.issueSources({ environmentId, input: { projectIds: [projectId] } })
      : null,
  );
  const [selectedProvider, setProvider] = useState<IssueProvider | null>(null);
  const meituanEnabled = useEnvironmentSettings(environmentId, (settings) =>
    isMeituanServiceEnabled(settings, "requirements"),
  );
  const meituanHostSettings = useEnvironmentSettings(
    environmentId,
    (settings) => settings.sourceControlHosts.meituan,
  );
  const defaultDevEndDate = defaultMeituanDevEndDate();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const oidcQuery = useEnvironmentQuery(
    meituanEnabled && config?.environment?.capabilities?.meituanOidcAuth === true
      ? serverEnvironment.meituanOidc({ environmentId, input: {} })
      : null,
  );
  const savedMis = resolveMeituanCodeMis(
    meituanHostSettings && typeof meituanHostSettings === "object"
      ? meituanHostSettings
      : undefined,
    oidcQuery.data?.mis,
  );
  const canGenerateDraft = useAtomValue(
    serverEnvironment.generateWorkItemDraft.permissionAtom(environmentId),
  );
  const generateDraft = useAtomCommand(serverEnvironment.generateWorkItemDraft, {
    reportFailure: false,
  });
  const sources =
    sourceQuery.data?.[0]?.sources.filter(
      (source) => source.provider !== "meituan" || meituanEnabled,
    ) ?? [];
  const availableProviders = [...new Set(sources.map((source) => source.provider))];
  const platformSelected =
    availableProviders.length === 1 ||
    (selectedProvider !== null && availableProviders.includes(selectedProvider));
  const provider =
    availableProviders.length === 1
      ? availableProviders[0]!
      : (selectedProvider ?? initialProvider);
  const destinations = dedupeIssueSources(sources.filter((source) => source.provider === provider));
  const destination = selectedSourceKey
    ? destinations.find((source) => issueSourceKey(source) === selectedSourceKey)
    : destinations.length === 1
      ? destinations[0]
      : undefined;
  const destinationLabel = provider === "github" ? t("GitHub repository") : t("MEP space ID");
  const [type, setType] = useState<(typeof IssueMetadataInput.Type)["type"]>("REQUIREMENT");
  const [subtype, setSubtype] = useState("");
  const [subtypeTouched, setSubtypeTouched] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [assignee, setAssignee] = useState("");
  const [assigneeTouched, setAssigneeTouched] = useState(false);
  const [personSearch, setPersonSearch] = useState("");
  const [personQuery, setPersonQuery] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [settledAutoFillKey, setSettledAutoFillKey] = useState<string | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<
    ReadonlyArray<{ variable: string; message: string }>
  >([]);
  const [uncertain, setUncertain] = useState(false);
  const userEditedRef = useRef(false);
  const canCreate = useAtomValue(
    sourceControlEnvironment.createIssue.permissionAtom(environmentId),
  );
  const command = useAtomCommand(sourceControlEnvironment.createIssue, { reportFailure: false });
  const baseMetadata = useEnvironmentQuery(
    projectId && destination && platformSelected
      ? sourceControlEnvironment.issueMetadata({
          environmentId,
          input: { projectId, ...destination, type, subtype: "", query: "" },
        })
      : null,
  );
  const subtypes = baseMetadata.data?.subtypes ?? [];
  const effectiveSubtype = subtypeTouched || subtype ? subtype : (subtypes[0]?.value ?? "");
  const subtypeMetadata = useEnvironmentQuery(
    projectId && destination && platformSelected && effectiveSubtype
      ? sourceControlEnvironment.issueMetadata({
          environmentId,
          input: { projectId, ...destination, type, subtype: effectiveSubtype, query: personQuery },
        })
      : null,
  );
  const metadata = effectiveSubtype ? subtypeMetadata : baseMetadata;
  const metadataFields = metadata.data?.fields ?? [];
  const hasAssignedField = metadataFields.some((field) => field.variable === "assigned");
  const hasPersonField = metadataFields.some((field) => field.type === "person");
  const effectiveAssignee =
    assigneeTouched || assignee ? assignee : provider === "meituan" && savedMis ? savedMis : "";
  const fieldValue = (variable: string) =>
    variable in fields
      ? (fields[variable] ?? "")
      : provider === "meituan" && variable === MEITUAN_DEV_END_DATE_FIELD
        ? (defaultDevEndDate ?? "")
        : provider === "meituan" && variable === "assigned"
          ? effectiveAssignee
          : "";
  const people = useEnvironmentQuery(
    projectId && destination && platformSelected
      ? sourceControlEnvironment.issuePeople({
          environmentId,
          input: { projectId, ...destination, query: personQuery },
        })
      : null,
  );
  const peopleOptions =
    effectiveAssignee && !(people.data ?? []).some((option) => option.value === effectiveAssignee)
      ? [{ value: effectiveAssignee, label: effectiveAssignee }, ...(people.data ?? [])]
      : (people.data ?? []);
  const autoFillKey =
    autoFillFromThread &&
    threadId !== undefined &&
    projectId !== undefined &&
    config?.workItemDraftGeneration === true &&
    canGenerateDraft
      ? `${environmentId}:${projectId}:${threadId}`
      : null;
  const isGenerating = generating || (autoFillKey !== null && settledAutoFillKey !== autoFillKey);
  const runAutoFill = useStableCallback((isCancelled: () => boolean) => {
    if (!autoFillKey || !threadId || !projectId) return;
    void generateDraft({ environmentId, input: { projectId, threadId } }).then((result) => {
      if (isCancelled()) return;
      setSettledAutoFillKey(autoFillKey);
      const translate = translateUi.bind(null, uiLanguage);
      if (result._tag === "Success") {
        setDraftError(null);
        if (!userEditedRef.current) {
          setTitle(result.value.title);
          setBody(formatWorkItemDraftBody(result.value, translate));
        }
      } else {
        const failure = squashAtomCommandFailure(result);
        setDraftError(
          failure instanceof Error
            ? translate(failure.message)
            : translate("Could not generate a draft. Try again or fill in the fields manually."),
        );
      }
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the initial AI draft from the server when opening from a thread
  useEffect(() => {
    if (!autoFillKey || !threadId || !projectId) return;
    let cancelled = false;
    runAutoFill(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [autoFillKey, projectId, runAutoFill, threadId]);
  const missingRequiredFields = metadataFields
    .filter((field) => field.required && !fieldValue(field.variable).trim())
    .map((field) => field.label);
  const metadataLoading = baseMetadata.isPending || subtypeMetadata.isPending;
  const metadataError = subtypeMetadata.error ?? baseMetadata.error;
  const showProjectSelect = !(lockProject && projects.length <= 1);
  const showProviderSelect = availableProviders.length > 1;
  const showDestinationSelect =
    destinations.length > 1 || (destinations.length === 1 && !destination);
  const showTopGrid =
    showProjectSelect || showProviderSelect || showDestinationSelect || provider === "meituan";
  const submitDisabled =
    !canCreate ||
    !platformSelected ||
    busy ||
    uncertain ||
    !title.trim() ||
    !projectId ||
    !destination ||
    metadataLoading ||
    Boolean(metadataError) ||
    missingRequiredFields.length > 0 ||
    (provider === "meituan" && !effectiveSubtype);
  const submitBlockReason =
    busy || uncertain || Boolean(metadataError)
      ? null
      : metadataLoading
        ? t("Loading fields...")
        : !platformSelected || !projectId || !destination
          ? t("Select a destination first.")
          : provider === "meituan" && !effectiveSubtype
            ? subtypes.length === 0
              ? t("No subtypes available.")
              : t("Select a subtype to continue.")
            : !title.trim()
              ? t("Enter a title to create.")
              : missingRequiredFields.length > 0
                ? t("Required: {fields}", {
                    fields: missingRequiredFields.join(uiLanguage === "zh-CN" ? "、" : ", "),
                  })
                : null;
  const submit = async () => {
    if (!projectId || !destination || !title.trim() || !platformSelected) return;
    setBusy(true);
    setError(null);
    setFieldErrors([]);
    const resolvedFields: Record<string, string> = { ...fields };
    if (
      provider === "meituan" &&
      !(MEITUAN_DEV_END_DATE_FIELD in resolvedFields) &&
      defaultDevEndDate &&
      metadataFields.some((field) => field.variable === MEITUAN_DEV_END_DATE_FIELD)
    ) {
      resolvedFields[MEITUAN_DEV_END_DATE_FIELD] = defaultDevEndDate;
    }
    const assignedFieldValue = hasAssignedField ? fieldValue("assigned").trim() : "";
    if (hasAssignedField && assignedFieldValue && !("assigned" in resolvedFields)) {
      resolvedFields.assigned = assignedFieldValue;
    }
    const result = await command({
      environmentId,
      input: {
        projectId,
        ...destination,
        type,
        subtype: effectiveSubtype,
        title,
        body,
        assignees: hasAssignedField ? [] : effectiveAssignee ? [effectiveAssignee] : [],
        fields: resolvedFields,
      },
    });
    setBusy(false);
    if (result._tag === "Success") created(result.value, { projectId, ...destination });
    else {
      const failure = squashAtomCommandFailure(result);
      setError(failure instanceof Error ? t(failure.message) : t("Could not create issue."));
      if (
        failure &&
        typeof failure === "object" &&
        "_tag" in failure &&
        failure._tag === "IssueError" &&
        "fields" in failure &&
        Array.isArray(failure.fields)
      )
        setFieldErrors(failure.fields);
      if (
        failure &&
        typeof failure === "object" &&
        "reason" in failure &&
        failure.reason === "outcome-unknown"
      )
        setUncertain(true);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="flex max-h-[calc(100dvh-6rem)] min-h-0 flex-col"
        >
          <DialogHeader>
            <div className="flex items-baseline gap-2.5 pe-8">
              <DialogTitle>{t("New issue")}</DialogTitle>
              <span className="text-xs font-medium text-muted-foreground">
                {provider === "meituan" ? t("MEP ONES") : t("GitHub Issues")}
              </span>
            </div>
          </DialogHeader>
          <DialogPanel>
            <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
              {showTopGrid ? (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {showProjectSelect ? (
                    <div className="space-y-2">
                      <Label>{t("Project")}</Label>
                      <IssueSelect
                        size="default"
                        label={t("Project")}
                        value={projectId ?? ""}
                        options={projects.map((project) => ({
                          value: project.id,
                          label: project.title,
                        }))}
                        onChange={(value) => {
                          setProjectId(value as ProjectId);
                          setProvider(null);
                          setSelectedSourceKey("");
                          setAssignee("");
                          setAssigneeTouched(false);
                          setPersonSearch("");
                          setPersonQuery("");
                          setSubtype("");
                          setSubtypeTouched(false);
                          setFields({});
                        }}
                        disabled={busy || lockProject}
                      />
                    </div>
                  ) : null}
                  {showProviderSelect ? (
                    <div className="space-y-2">
                      <Label>{t("Issue source")}</Label>
                      <IssueSelect
                        size="default"
                        label={t("Issue source")}
                        placeholder={t("Choose platform")}
                        value={selectedProvider ?? ""}
                        options={[
                          { value: "", label: t("Choose platform") },
                          ...availableProviders.map((value) => ({
                            value,
                            label: value === "github" ? t("GitHub Issues") : t("MEP ONES"),
                          })),
                        ]}
                        onChange={(value) => {
                          setProvider(value === "github" || value === "meituan" ? value : null);
                          setAssignee("");
                          setAssigneeTouched(false);
                          setPersonSearch("");
                          setPersonQuery("");
                          setSelectedSourceKey("");
                          setSubtype("");
                          setSubtypeTouched(false);
                          setFields({});
                        }}
                        disabled={busy}
                      />
                    </div>
                  ) : null}
                  {showDestinationSelect ? (
                    <div className="space-y-2">
                      <Label>{destinationLabel}</Label>
                      <IssueSelect
                        size="default"
                        label={destinationLabel}
                        value={destination ? issueSourceKey(destination) : ""}
                        options={destinations.map((source) => ({
                          value: issueSourceKey(source),
                          label:
                            source.provider === "github"
                              ? `${source.host}/${source.scope}`
                              : source.scope,
                        }))}
                        onChange={(value) => {
                          setSelectedSourceKey(value);
                          setAssignee("");
                          setAssigneeTouched(false);
                          setPersonSearch("");
                          setPersonQuery("");
                          setSubtype("");
                          setSubtypeTouched(false);
                          setFields({});
                        }}
                        disabled={busy}
                      />
                    </div>
                  ) : null}
                  {provider === "meituan" ? (
                    <>
                      <div className="space-y-2">
                        <Label>{t("Work item type")}</Label>
                        <IssueSelect
                          size="default"
                          label={t("Work item type")}
                          value={type}
                          options={[
                            { value: "REQUIREMENT", label: t("Requirement") },
                            { value: "DEVTASK", label: t("Task") },
                            { value: "DEFECT", label: t("Defect") },
                          ]}
                          onChange={(value) => {
                            setType(value as typeof type);
                            setSubtype("");
                            setSubtypeTouched(false);
                            setFields({});
                          }}
                          disabled={busy}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label>
                          {t("Subtype")} <span className="text-destructive">*</span>
                        </Label>
                        <IssueSelect
                          size="default"
                          label={t("Subtype")}
                          placeholder={
                            baseMetadata.isPending ? t("Loading...") : t("Select subtype")
                          }
                          value={effectiveSubtype}
                          options={subtypes}
                          onChange={(value) => {
                            setSubtype(value);
                            setSubtypeTouched(true);
                            setFields({});
                          }}
                          disabled={busy || baseMetadata.isPending || subtypes.length === 0}
                        />
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="issue-title">
                    {t("Title")} <span className="text-destructive">*</span>
                  </Label>
                  <DraftFillButton
                    environmentId={environmentId}
                    projectId={projectId}
                    threadId={threadId}
                    disabled={busy || uncertain || isGenerating}
                    context={[title, body].filter(Boolean).join("\n\n")}
                    onBusyChange={setGenerating}
                    onError={setDraftError}
                    onDraft={(draft) => {
                      userEditedRef.current = true;
                      setDraftError(null);
                      setTitle(draft.title);
                      setBody(formatWorkItemDraftBody(draft, t));
                    }}
                  />
                </div>
                <Input
                  id="issue-title"
                  value={title}
                  onChange={(event) => {
                    userEditedRef.current = true;
                    setTitle(event.target.value);
                  }}
                  required
                  maxLength={256}
                  disabled={busy}
                />
                {isGenerating ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {t("Generating draft...")}
                  </p>
                ) : draftError ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {draftError}
                  </p>
                ) : null}
              </div>
              <div className="space-y-2">
                <Label htmlFor="issue-body">{t("Description")}</Label>
                <Textarea
                  id="issue-body"
                  value={body}
                  onChange={(event) => {
                    userEditedRef.current = true;
                    setBody(event.target.value);
                  }}
                  rows={5}
                  disabled={busy}
                />
              </div>
              {!hasAssignedField ? (
                <div className="space-y-2">
                  <Label>{t("Assignee")}</Label>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <IssueSelect
                      size="default"
                      label={t("Assignee")}
                      placeholder={t("Unassigned")}
                      value={effectiveAssignee}
                      options={[{ value: "", label: t("Unassigned") }, ...peopleOptions]}
                      onChange={(value) => {
                        setAssignee(value);
                        setAssigneeTouched(true);
                      }}
                      disabled={busy}
                    />
                    <div className="flex items-center gap-2">
                      <Input
                        aria-label={t("Search people")}
                        placeholder={t("Search people")}
                        value={personSearch}
                        onChange={(event) => setPersonSearch(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            setPersonQuery(personSearch);
                          }
                        }}
                        disabled={busy}
                      />
                      <Button
                        type="button"
                        size="icon"
                        variant="outline"
                        aria-label={t("Search people")}
                        onClick={() => setPersonQuery(personSearch)}
                        disabled={busy}
                      >
                        <SearchIcon />
                      </Button>
                    </div>
                  </div>
                </div>
              ) : hasPersonField ? (
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={t("Search people")}
                    placeholder={t("Search people")}
                    value={personSearch}
                    onChange={(event) => setPersonSearch(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        setPersonQuery(personSearch);
                      }
                    }}
                    disabled={busy}
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    aria-label={t("Search people")}
                    onClick={() => setPersonQuery(personSearch)}
                    disabled={busy}
                  >
                    <SearchIcon />
                  </Button>
                </div>
              ) : null}
              {subtypeMetadata.isPending && metadataFields.length === 0 ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {t("Loading fields...")}
                </p>
              ) : null}
              {metadataFields.length > 0 ? (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {metadataFields.map((field) => {
                    const value = fieldValue(field.variable);
                    const selectOptions =
                      field.variable === "assigned" &&
                      field.options.length > 0 &&
                      value &&
                      !field.options.some((option) => option.value === value)
                        ? [
                            {
                              value,
                              label:
                                peopleOptions.find((option) => option.value === value)?.label ??
                                value,
                            },
                            ...field.options,
                          ]
                        : field.options;
                    return (
                      <div key={field.variable} className="space-y-2">
                        <Label htmlFor={`issue-field-${field.variable}`}>
                          {field.label}
                          {field.required ? <span className="text-destructive"> *</span> : null}
                        </Label>
                        {selectOptions.length ? (
                          field.multiple ? (
                            <div className="max-h-36 space-y-2 overflow-auto">
                              {selectOptions.map((option) => (
                                <label
                                  key={option.value}
                                  className="flex items-center gap-2 text-sm"
                                >
                                  <Checkbox
                                    disabled={busy}
                                    checked={value.split(",").includes(option.value)}
                                    onCheckedChange={(checked) => {
                                      const selected = value
                                        .split(",")
                                        .filter(Boolean)
                                        .filter((entry) => entry !== option.value);
                                      setFields({
                                        ...fields,
                                        [field.variable]: [
                                          ...selected,
                                          ...(checked ? [option.value] : []),
                                        ].join(","),
                                      });
                                    }}
                                  />
                                  {option.label}
                                </label>
                              ))}
                            </div>
                          ) : (
                            <IssueSelect
                              size="default"
                              label={field.label}
                              placeholder={t("Select...")}
                              value={value}
                              options={[{ value: "", label: t("Select...") }, ...selectOptions]}
                              onChange={(nextValue) =>
                                setFields({ ...fields, [field.variable]: nextValue })
                              }
                              disabled={busy}
                            />
                          )
                        ) : (
                          <Input
                            id={`issue-field-${field.variable}`}
                            value={value}
                            onChange={(event) =>
                              setFields({ ...fields, [field.variable]: event.target.value })
                            }
                            type={field.type === "date" ? "date" : "text"}
                            required={field.required}
                            placeholder={field.type === "person" ? t("MIS ID") : undefined}
                            disabled={busy}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {metadataError || error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error ?? metadataError}
                </p>
              ) : null}
              {fieldErrors.length ? (
                <ul className="space-y-1 text-sm text-destructive">
                  {fieldErrors.map((field) => (
                    <li key={field.variable}>{field.message}</li>
                  ))}
                </ul>
              ) : null}
            </fieldset>
          </DialogPanel>
          <DialogFooter className="sm:items-center sm:justify-between">
            {submitBlockReason ? (
              <p role="status" className="text-xs text-muted-foreground sm:me-auto">
                {submitBlockReason}
              </p>
            ) : (
              <span className="hidden sm:block" />
            )}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
              <Button type="button" variant="outline" onClick={close} disabled={busy}>
                {t("Cancel")}
              </Button>
              <Button type="submit" disabled={submitDisabled}>
                {t(busy ? "Creating..." : "Create issue")}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
