import { useEffect, useState } from "react";

import { installSendShortcut, sendActiveDraft } from "@/bridge";
import { IconButton } from "@/components/chrome";
import { Icon } from "@/components/Icon";
import { ApiRequestEditor, type EditorTab } from "@/components/ApiRequestEditor";
import { ApiResponseView } from "@/components/ApiResponseView";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { Tooltip, TOOLTIP_DELAY_MS, TooltipProvider } from "@/components/ui/tooltip";
import { apiRequestLabel } from "@/lib/utils";
import { useApiPanelStore } from "@/store/apiStore";
import { API_METHODS, type ApiRequestDraft } from "@/types";

// Layout and behavior follow the native panel, `apps/conn-gpui/crates/conn-panel-api/src/lib.rs`.

export function ApiPanel() {
  const [editorTab, setEditorTab] = useState<EditorTab>("headers");
  useEffect(() => installSendShortcut(window, sendActiveDraft), []);
  const bridge = useApiPanelStore((state) => state.bridge);
  const activeOwnerKey = useApiPanelStore((state) => state.activeOwnerKey);
  const bucket = useApiPanelStore((state) => state.byOwner[state.activeOwnerKey]);
  const requests = bucket?.tabs ?? [];
  const selected =
    requests.find((request) => request.id === bucket?.activeTabId) ?? requests[0] ?? null;
  const result = useApiPanelStore((state) => (selected ? state.results[selected.id] : undefined));

  const addTab = useApiPanelStore((state) => state.addTab);
  const duplicateTab = useApiPanelStore((state) => state.duplicateTab);
  const selectTab = useApiPanelStore((state) => state.selectTab);
  const closeTab = useApiPanelStore((state) => state.closeTab);
  const updateTab = useApiPanelStore((state) => state.updateTab);
  const updateUrl = useApiPanelStore((state) => state.updateUrl);
  const updateParams = useApiPanelStore((state) => state.updateParams);

  if (!selected) return null;

  const sending = result?.sending ?? false;
  const canSend = selected.url.trim() !== "";

  const patchSelected = (patch: Partial<ApiRequestDraft>) => {
    updateTab(activeOwnerKey, selected.id, patch);
  };

  const handleSend = () => {
    if (!sending && canSend) void sendActiveDraft();
  };

  return (
    <TooltipProvider delay={TOOLTIP_DELAY_MS}>
      <div className="flex h-full min-h-0 flex-col bg-background text-ui text-foreground">
        {/* `render_toolbar`: toolbar_row with p-2 gap-1.5. */}
        <div className="flex w-full shrink-0 items-center gap-1.5 border-b border-shell-divider p-2">
          <Menu>
            <Tooltip
              label="Saved requests"
              render={
                <MenuTrigger render={<IconButton icon="list" label="Saved requests" toolbar />} />
              }
            />
            <MenuPopup>
              {requests.map((request) => (
                <MenuItem
                  key={request.id}
                  checked={request.id === selected.id}
                  onClick={() => selectTab(activeOwnerKey, request.id)}
                >
                  {apiRequestLabel(request)}
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem onClick={() => addTab(activeOwnerKey)}>New request</MenuItem>
              <MenuItem onClick={() => duplicateTab(activeOwnerKey, selected.id)}>
                Duplicate
              </MenuItem>
              <MenuItem onClick={() => closeTab(activeOwnerKey, selected.id)}>Delete</MenuItem>
              <MenuSeparator />
              <MenuItem onClick={() => setEditorTab("params")}>Query parameters</MenuItem>
              <MenuItem onClick={() => setEditorTab("auth")}>Authentication</MenuItem>
            </MenuPopup>
          </Menu>

          {/* `chrome::soft_input_group` holding the method menu and the URL. */}
          <div className="flex h-8 min-w-0 flex-1 items-center rounded-full border border-shell-divider-header bg-shell-field hover:bg-shell-control">
            <div className="ps-[3px]">
              <Menu>
                <MenuTrigger
                  aria-label="HTTP method"
                  className="flex h-6 cursor-pointer items-center gap-1 rounded-full ps-2 pe-1 text-xs text-foreground outline-none hover:bg-shell-highlight focus-visible:ring-1 focus-visible:ring-ring aria-expanded:bg-shell-highlight"
                >
                  <span className="font-mono font-semibold">{selected.method}</span>
                  <Icon name="chevron-down" size={11} className="text-muted-foreground" />
                </MenuTrigger>
                <MenuPopup>
                  <MenuRadioGroup
                    value={selected.method}
                    onValueChange={(method) => patchSelected({ method: String(method) })}
                  >
                    {API_METHODS.map((method) => (
                      <MenuRadioItem key={method} value={method} className="font-mono">
                        {method}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuPopup>
              </Menu>
            </div>
            <input
              value={selected.url}
              onChange={(event) => updateUrl(activeOwnerKey, selected.id, event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  handleSend();
                }
              }}
              placeholder="https://app.test/api/users"
              aria-label="Request URL"
              spellCheck={false}
              autoComplete="off"
              className="h-full min-w-0 flex-1 bg-transparent ps-[14px] pe-3 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>

          <Tooltip
            label={bridge ? "Send (⌘↵) via Conn" : "Send (⌘↵) via browser fetch"}
            render={
              <IconButton
                icon={sending ? "spinner" : "send"}
                label="Send request"
                toolbar
                disabled={sending || !canSend}
                onClick={handleSend}
              />
            }
          />
        </div>

        <ApiRequestEditor
          key={selected.id}
          request={selected}
          tab={editorTab}
          setTab={setEditorTab}
          onChange={patchSelected}
          onParamsChange={(params) => updateParams(activeOwnerKey, selected.id, params)}
        />

        <ApiResponseView
          key={`response:${selected.id}`}
          response={result?.response ?? null}
          sending={sending}
        />
      </div>
    </TooltipProvider>
  );
}
