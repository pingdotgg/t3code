import {
  ChevronDown,
  Copy,
  Loader2,
  Plus,
  SendHorizontal,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type { FormEvent } from "react";

import { sendApiRequest } from "@/bridge";
import { ApiRequestEditor } from "@/components/ApiRequestEditor";
import { ApiResponseView } from "@/components/ApiResponseView";
import { Button } from "@/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { apiRequestLabel, cn, methodColorClass } from "@/lib/utils";
import { useApiPanelStore } from "@/store/apiStore";
import { API_METHODS, type ApiRequestDraft } from "@/types";

function MethodMenu({ method, onChange }: { method: string; onChange: (method: string) => void }) {
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label="Request method"
            className="flex h-full cursor-pointer items-center gap-1 rounded-s-[var(--control-radius)] px-2.5 font-mono text-xs font-semibold outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-1 focus-visible:ring-ring"
          />
        }
      >
        <span className={methodColorClass(method)}>{method}</span>
        <ChevronDown className="size-3 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup align="start" sideOffset={6} className="min-w-[128px]">
        <MenuRadioGroup value={method} onValueChange={(value) => onChange(String(value))}>
          {API_METHODS.map((candidate) => (
            <MenuRadioItem key={candidate} value={candidate}>
              <span className={cn("font-mono text-xs font-semibold", methodColorClass(candidate))}>
                {candidate}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function ApiPanel() {
  const activeOwnerKey = useApiPanelStore((state) => state.activeOwnerKey);
  const bridge = useApiPanelStore((state) => state.bridge);
  const bucket = useApiPanelStore((state) => state.byOwner[state.activeOwnerKey]);
  const tabs = bucket?.tabs ?? [];
  const selected = tabs.find((tab) => tab.id === bucket?.activeTabId) ?? tabs[0] ?? null;
  const result = useApiPanelStore((state) => (selected ? state.results[selected.id] : undefined));

  const addTab = useApiPanelStore((state) => state.addTab);
  const duplicateTab = useApiPanelStore((state) => state.duplicateTab);
  const selectTab = useApiPanelStore((state) => state.selectTab);
  const closeTab = useApiPanelStore((state) => state.closeTab);
  const updateTab = useApiPanelStore((state) => state.updateTab);
  const updateUrl = useApiPanelStore((state) => state.updateUrl);
  const updateParams = useApiPanelStore((state) => state.updateParams);
  const setResult = useApiPanelStore((state) => state.setResult);

  if (!selected) return null;

  const sending = result?.sending ?? false;

  const patchSelected = (patch: Partial<ApiRequestDraft>) => {
    updateTab(activeOwnerKey, selected.id, patch);
  };

  const handleSend = async (event?: FormEvent) => {
    event?.preventDefault();
    if (sending || selected.url.trim() === "") return;
    const targetTabId = selected.id;
    setResult(targetTabId, {
      response: result?.response ?? null,
      sending: true,
      via: result?.via ?? null,
    });
    const outcome = await sendApiRequest(selected);
    setResult(targetTabId, {
      response: outcome.response,
      sending: false,
      via: outcome.via,
    });
  };

  return (
    <TooltipProvider delay={300}>
      <div
        className="flex h-full min-h-0 flex-col bg-background text-foreground"
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void handleSend();
          }
        }}
      >
        {/* Multi-request tab strip (per thread/owner) */}
        <div className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-shell-divider px-1.5">
          {tabs.map((tab) => {
            const active = tab.id === selected.id;
            return (
              <div
                key={tab.id}
                className={cn(
                  "group flex h-6 max-w-[180px] shrink-0 items-center gap-1.5 rounded-[var(--control-radius)] ps-2 pe-1 text-xs transition-colors",
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  onClick={() => selectTab(activeOwnerKey, tab.id)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none"
                >
                  <span
                    className={cn(
                      "shrink-0 font-mono text-[10px] font-semibold",
                      methodColorClass(tab.method),
                    )}
                  >
                    {tab.method}
                  </span>
                  <span className="truncate">{apiRequestLabel(tab)}</span>
                </button>
                <button
                  type="button"
                  aria-label="Close request tab"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(activeOwnerKey, tab.id);
                  }}
                  className={cn(
                    "flex size-4 shrink-0 cursor-pointer items-center justify-center rounded transition-opacity hover:bg-foreground/10",
                    active ? "opacity-65 hover:opacity-100" : "opacity-0 group-hover:opacity-75",
                  )}
                >
                  <X className="size-2.5" />
                </button>
              </div>
            );
          })}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="New request tab"
                  onClick={() => addTab(activeOwnerKey)}
                />
              }
            >
              <Plus />
            </TooltipTrigger>
            <TooltipPopup>New request tab</TooltipPopup>
          </Tooltip>

          <div className="ms-auto flex shrink-0 items-center gap-1 ps-2">
            <Menu>
              <MenuTrigger
                render={
                  <Button variant="ghost" size="xs" aria-label="Tab actions">
                    <span className="text-[11px] text-muted-foreground">Actions</span>
                    <ChevronDown className="size-3" />
                  </Button>
                }
              />
              <MenuPopup align="end">
                <MenuItem onClick={() => addTab(activeOwnerKey)}>
                  <Plus className="size-3.5" />
                  New request
                </MenuItem>
                <MenuItem onClick={() => duplicateTab(activeOwnerKey, selected.id)}>
                  <Copy className="size-3.5" />
                  Duplicate tab
                </MenuItem>
                <MenuSeparator />
                <MenuItem onClick={() => closeTab(activeOwnerKey, selected.id)}>
                  <Trash2 className="size-3.5" />
                  Close tab
                </MenuItem>
              </MenuPopup>
            </Menu>

            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px]",
                      bridge
                        ? "text-success-foreground"
                        : "text-muted-foreground",
                    )}
                  />
                }
              >
                <ShieldCheck className="size-3" />
                <span className="hidden sm:inline">{bridge ? "Bridge" : "Browser"}</span>
              </TooltipTrigger>
              <TooltipPopup>
                {bridge
                  ? `Connected to Conn Rust bridge (${bridge.url})`
                  : "Standalone mode — using browser fetch() (CORS applies)"}
              </TooltipPopup>
            </Tooltip>
          </div>
        </div>

        {/* URL & Send bar */}
        <form
          onSubmit={(event) => void handleSend(event)}
          className="flex shrink-0 items-center gap-2 border-b border-shell-divider px-2.5 py-2"
        >
          <div className="flex h-8 min-w-0 flex-1 items-center rounded-[var(--control-radius)] border border-border bg-shell-field focus-within:border-ring">
            <MethodMenu
              method={selected.method}
              onChange={(method) => patchSelected({ method })}
            />
            <span className="h-4 w-px shrink-0 bg-shell-divider" />
            <input
              value={selected.url}
              onChange={(event) => updateUrl(activeOwnerKey, selected.id, event.target.value)}
              placeholder="https://app.test/api/users"
              aria-label="Request URL"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/65"
            />
          </div>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="submit"
                  variant="default"
                  size="default"
                  aria-label="Send request"
                  disabled={sending || selected.url.trim() === ""}
                />
              }
            >
              {sending ? <Loader2 className="animate-spin" /> : <SendHorizontal />}
              <span>Send</span>
            </TooltipTrigger>
            <TooltipPopup>Send request (⌘↵)</TooltipPopup>
          </Tooltip>
        </form>

        {/* Request editor */}
        <ApiRequestEditor
          key={selected.id}
          request={selected}
          onChange={patchSelected}
          onParamsChange={(params) => updateParams(activeOwnerKey, selected.id, params)}
        />

        {/* Response viewer */}
        <ApiResponseView
          key={`response:${selected.id}`}
          response={result?.response ?? null}
          sending={sending}
        />
      </div>
    </TooltipProvider>
  );
}
