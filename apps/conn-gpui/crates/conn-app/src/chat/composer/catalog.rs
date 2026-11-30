//! Provider/model catalog state, model picker controls, and `/` + `@` + `$` trigger menus &
//! file mention search on [`Composer`].

use std::sync::Arc;

use conn_contract::ProjectSearchEntriesInput;
use conn_contract::rpc::projects::search_entries;
use conn_state::providers::ServerConfigState;
use gpui_kit::{Context, Window};

use super::footer::{self, compatible_runtime_modes};
use super::menus::{
    ComposerTriggerKind, FileMentionEntry, SkillEntry, detect_trigger, filter_skills,
    filter_slash_commands, replace_trigger,
};
use super::model_picker::{self, ModelOption};
use super::{Composer, ComposerEvent, FILE_SEARCH_LIMIT, step_index};

impl Composer {
    /// Returns the composer's resolved `(instance_id, model_slug, options)` selection,
    /// falling back to the loaded `server.getConfig` catalog default when unset.
    #[must_use]
    pub(crate) fn current_model_selection(
        &self,
    ) -> Option<(
        String,
        String,
        Option<serde_json::Map<String, serde_json::Value>>,
    )> {
        if let Some(opt) = self
            .catalog
            .find_model(self.selected_instance_id.as_deref(), &self.selected_model)
        {
            return Some((
                opt.instance_id.clone(),
                opt.slug.clone(),
                self.selected_options.clone(),
            ));
        }
        if let Some(instance_id) = self.selected_instance_id.as_deref()
            && !instance_id.trim().is_empty()
            && !self.selected_model.trim().is_empty()
            && self.selected_model != "Default model"
        {
            return Some((
                instance_id.to_owned(),
                self.selected_model.clone(),
                self.selected_options.clone(),
            ));
        }
        self.catalog
            .default_model()
            .map(|opt| (opt.instance_id.clone(), opt.slug.clone(), None))
    }

    /// Updates the active provider/model and options displayed in the composer footer.
    pub(crate) fn set_model_selection(
        &mut self,
        instance_id: Option<String>,
        driver: Option<String>,
        model: String,
        options: Option<serde_json::Map<String, serde_json::Value>>,
        cx: &mut Context<'_, Self>,
    ) {
        let changed = self.selected_instance_id != instance_id
            || self.selected_driver != driver
            || self.selected_model != model
            || self.selected_options != options;
        if !changed {
            return;
        }
        self.selected_instance_id = instance_id;
        self.selected_driver = driver;
        self.selected_model = model;
        self.selected_options = options;
        cx.notify();
    }

    /// Sets only the model display label (compatibility with `ChatView::set_model_label`).
    #[expect(
        dead_code,
        reason = "public composer API retained for callers without full model selection"
    )]
    pub(crate) fn set_model_label(&mut self, label: String, cx: &mut Context<'_, Self>) {
        if self.selected_model == label {
            return;
        }
        if self.selected_driver.is_none() {
            self.selected_driver = infer_driver_from_model_label(&label).map(str::to_owned);
        }
        self.selected_model = label;
        cx.notify();
    }

    /// Takes the app's latest server config: the provider catalog the picker, the footer and
    /// the `$` menu read. An unset model follows the catalog's default.
    pub(crate) fn set_server_config(
        &mut self,
        config: Arc<ServerConfigState>,
        cx: &mut Context<'_, Self>,
    ) {
        self.config = config;
        self.refresh_catalog(cx);
    }

    /// The project whose provider overrides apply (`projectSettingsOverrides`).
    pub(crate) fn set_project_id(
        &mut self,
        project_id: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.project_id != project_id {
            self.project_id = project_id;
            self.refresh_catalog(cx);
        }
    }

    /// The provider catalog this composer reads.
    pub(crate) fn catalog(&self) -> &conn_state::providers::ModelCatalog {
        &self.catalog
    }

    /// Re-reads the catalog. An unset model follows the catalog's default.
    fn refresh_catalog(&mut self, cx: &mut Context<'_, Self>) {
        if self.config.catalog() != &self.catalog {
            self.catalog = self.config.catalog().clone();
        }
        if (self.selected_instance_id.is_none() || self.selected_model == "Default model")
            && let Some(default_opt) = self.catalog.default_model().cloned()
        {
            self.selected_instance_id = Some(default_opt.instance_id);
            self.selected_driver = Some(default_opt.driver);
            self.selected_model = default_opt.slug;
        }
        cx.notify();
    }

    /// A model picker opened: ask the server for newly released models
    /// (`ProviderModelPicker.tsx` `refreshModelCatalog`). The config stream carries the result.
    /// Only a server that advertises `modelCatalogRefresh` is asked: an older one drops the
    /// field and probes every provider.
    fn refresh_model_catalog(&mut self, cx: &mut Context<'_, Self>) {
        let Some(connection) = self.connection.clone() else {
            return;
        };
        if !self.config.supports_model_catalog_refresh() || self.catalog_refresh_in_flight {
            return;
        }
        self.catalog_refresh_in_flight = true;
        cx.spawn(async move |this, cx| {
            let payload = conn_client::commands::refresh_providers_payload(
                conn_client::commands::ProviderRefresh::ModelCatalog,
            );
            // A failed refresh leaves the catalog as it is; the picker reports nothing, as in Conn.
            let _ = connection
                .call::<_, serde_json::Value>("server.refreshProviders", &payload)
                .await;
            let _ = this.update(cx, |composer, _| composer.catalog_refresh_in_flight = false);
        })
        .detach();
    }

    /// The picker's star (`useToggleEnvironmentModelFavorite`): sends the wanted state, so two
    /// clients adding a favorite do not cancel each other. The settings stream brings it back.
    pub(super) fn toggle_model_favorite(
        &mut self,
        instance_id: String,
        slug: String,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(connection) = self.connection.clone() else {
            return;
        };
        let favorite = !self.catalog.preferences.is_favorite(&instance_id, &slug);
        let request = conn_state::model_preferences::set_model_favorites_request(
            &instance_id,
            &[(slug, favorite)],
        );
        cx.spawn(async move |_, _| {
            // A failed write leaves the star as the server has it.
            let _ = connection.call_json("server.updateSettings", request).await;
        })
        .detach();
    }

    /// `Open provider setup` for `instance_id`: the host opens Settings on its Providers page.
    pub(super) fn open_provider_setup(&mut self, instance_id: String, cx: &mut Context<'_, Self>) {
        self.model_picker_open = false;
        cx.emit(ComposerEvent::OpenProviderSetup(instance_id));
        cx.notify();
    }

    /// Toggles the floating model picker popup.
    pub(crate) fn toggle_model_picker(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.model_picker_open = !self.model_picker_open;
        self.picker_settings.reset();
        self.permission_preview = None;
        if self.model_picker_open {
            self.active_trigger = None;
            self.footer_permissions_open = false;
            self.stash.menu_open = false;
            self.picker_provider_filter = self
                .catalog
                .initial_picker_tab(self.selected_instance_id.as_deref());
            self.picker_highlighted_index = 0;
            self.model_search_input.update(cx, |input, cx| {
                input.set_value("", window, cx);
                input.focus(window, cx);
            });
            self.refresh_model_catalog(cx);
        }
        cx.notify();
    }

    /// Closes any open popup (model picker, `/` command menu, or `@` file menu).
    pub(crate) fn close_overlays(&mut self, cx: &mut Context<'_, Self>) {
        let mut changed = false;
        if self.model_picker_open {
            self.model_picker_open = false;
            changed = true;
        }
        for open in [
            &mut self.footer_permissions_open,
            &mut self.strip_permissions_open,
            &mut self.implement_menu_open,
            &mut self.context_meter_open,
            &mut self.stash.menu_open,
            &mut self.branch.picker_open,
            &mut self.branch.workspace_menu_open,
        ] {
            if *open {
                *open = false;
                changed = true;
            }
        }
        self.permission_preview = None;
        self.picker_settings.reset();
        if self.active_trigger.take().is_some() {
            let text = self.textarea.read(cx).value().to_string();
            self.dismissed_trigger_text = Some(text);
            changed = true;
        }
        if changed {
            cx.notify();
        }
    }

    /// True while the model picker is open (its search field owns `⌘Z`).
    pub(crate) fn model_picker_is_open(&self) -> bool {
        self.model_picker_open
    }

    /// True while any composer popup, menu, or drawer is open.
    pub(super) fn any_overlay_open(&self) -> bool {
        self.model_picker_open
            || self.footer_permissions_open
            || self.strip_permissions_open
            || self.implement_menu_open
            || self.context_meter_open
            || self.stash.menu_open
            || self.branch_popup_open()
            || self.active_trigger.is_some()
    }

    /// The selected model from the catalog, when known.
    pub(super) fn selected_model_option(&self) -> Option<&ModelOption> {
        self.catalog
            .find_model(self.selected_instance_id.as_deref(), &self.selected_model)
    }

    /// The provider instance the composer sends with (`selectedProviderEntry`).
    pub(crate) fn selected_provider_instance(&self) -> Option<&str> {
        self.selected_model_option()
            .map(|model| model.instance_id.as_str())
            .or(self.selected_instance_id.as_deref())
    }

    /// The selected provider's catalog group.
    pub(super) fn selected_provider_group(&self) -> Option<&model_picker::ProviderGroup> {
        let instance = self
            .selected_model_option()
            .map(|m| m.instance_id.as_str())
            .or(self.selected_instance_id.as_deref())?;
        self.catalog
            .providers
            .iter()
            .find(|p| p.instance_id == instance)
    }

    /// Skills of the selected provider for the `$` menu.
    pub(super) fn selected_provider_skills(&self) -> &[SkillEntry] {
        self.selected_provider_group()
            .map_or(&[], |group| group.skills.as_slice())
    }

    /// Sets one model option (effort level, speed, or another trait) on the selected model.
    pub(super) fn set_model_option(
        &mut self,
        option_id: String,
        value: serde_json::Value,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(opt) = self.selected_model_option() else {
            return;
        };
        let instance_id = opt.instance_id.clone();
        let model = opt.slug.clone();
        let mut opts = self.selected_options.clone().unwrap_or_default();
        opts.insert(option_id, value);
        self.selected_options = Some(opts.clone());
        cx.emit(ComposerEvent::ModelSelected {
            instance_id,
            model,
            options: Some(opts),
        });
        cx.notify();
    }

    pub(super) fn select_picker_provider(
        &mut self,
        instance_id: String,
        cx: &mut Context<'_, Self>,
    ) {
        self.picker_provider_filter = Some(instance_id);
        self.picker_highlighted_index = 0;
        cx.notify();
    }

    pub(super) fn pick_model(
        &mut self,
        instance_id: String,
        model: String,
        cx: &mut Context<'_, Self>,
    ) {
        let picked = self.catalog.find_model(Some(&instance_id), &model);
        if let Some(opt) = picked {
            self.selected_driver = Some(opt.driver.clone());
        }
        // Switching model or provider keeps only the options the new model offers, so a Codex
        // service tier or an effort the new model lacks does not carry over (Nick, #333).
        let carried = picked.and_then(|opt| {
            self.selected_options
                .as_ref()
                .and_then(|options| opt.supported_options(options))
        });
        let same_model = self.selected_instance_id.as_deref() == Some(instance_id.as_str())
            && self.selected_model == model;
        self.selected_instance_id = Some(instance_id.clone());
        self.selected_model = model.clone();
        if !same_model {
            self.selected_options = carried;
        }
        // Docked: the popup stays open so the effort column can take the next pick.
        cx.emit(ComposerEvent::ModelSelected {
            instance_id,
            model,
            options: self.selected_options.clone(),
        });
        cx.notify();
    }

    /// Replaces the active trigger range with `replacement` and moves the caret after it.
    fn replace_active_trigger(
        &mut self,
        replacement: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if let Some(trigger) = self.active_trigger.take() {
            let current = self.textarea.read(cx).value().to_string();
            let (next, caret) = replace_trigger(&current, &trigger, replacement);
            self.textarea.update(cx, |input, cx| {
                input.set_value(next, window, cx);
                input.set_selected_range(caret..caret, cx);
                input.focus(window, cx);
            });
            self.sync_inline_tokens(window, cx);
        }
        self.dismissed_trigger_text = None;
    }

    pub(super) fn apply_slash_command(
        &mut self,
        command: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        // `/model` and `/plan` clear their token; other commands stay in the draft.
        let replacement = match command {
            "model" | "plan" => String::new(),
            other => format!("/{other} "),
        };
        self.replace_active_trigger(&replacement, window, cx);
        if command == "model" {
            self.toggle_model_picker(window, cx);
            return;
        }
        cx.emit(ComposerEvent::SlashCommand(command.to_owned()));
        cx.notify();
    }

    pub(super) fn apply_file_mention(
        &mut self,
        path: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.replace_active_trigger(&format!("@{path} "), window, cx);
        cx.notify();
    }

    /// Inserts `$<skill.name> ` for the picked `$` menu entry.
    pub(super) fn apply_skill(
        &mut self,
        name: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.replace_active_trigger(&format!("${name} "), window, cx);
        cx.notify();
    }

    pub(super) fn on_draft_changed(&mut self, cx: &mut Context<'_, Self>) {
        let (text, cursor) = {
            let input = self.textarea.read(cx);
            (input.value().to_string(), input.cursor())
        };
        if self.dismissed_trigger_text.as_deref() == Some(text.as_str()) {
            cx.notify();
            return;
        }
        self.dismissed_trigger_text = None;

        let next_trigger = detect_trigger(&text, cursor);
        let query_changed = next_trigger != self.active_trigger;
        self.active_trigger = next_trigger.clone();

        if query_changed {
            self.menu_highlighted_index = 0;
            if let Some(trigger) = next_trigger {
                self.model_picker_open = false;
                if trigger.kind == ComposerTriggerKind::FileMention {
                    self.search_files(trigger.query, cx);
                }
            }
        }
        cx.notify();
    }

    fn search_files(&mut self, query: String, cx: &mut Context<'_, Self>) {
        let (Some(conn), Some(cwd)) = (self.connection.clone(), self.workspace_root.clone()) else {
            self.file_mentions.clear();
            self.file_mentions_loading = false;
            return;
        };
        self.file_search_generation = self.file_search_generation.wrapping_add(1);
        let generation = self.file_search_generation;
        self.file_mentions_loading = true;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let payload = ProjectSearchEntriesInput {
                cwd,
                query,
                limit: FILE_SEARCH_LIMIT,
                kind: None,
                image_only: None,
            };
            let res = conn
                .call::<search_entries::Payload, search_entries::Success>(
                    "projects.searchEntries",
                    &payload,
                )
                .await;
            let _ = this.update(cx, |composer, cx| {
                if composer.file_search_generation != generation {
                    return;
                }
                composer.file_mentions_loading = false;
                match res {
                    Ok(result) => {
                        composer.file_mentions = result
                            .entries
                            .into_iter()
                            .map(FileMentionEntry::from_contract)
                            .collect();
                    }
                    Err(_) => {
                        composer.file_mentions.clear();
                    }
                }
                composer.menu_highlighted_index = 0;
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn move_overlay_selection(&mut self, delta: isize, cx: &mut Context<'_, Self>) {
        if self.model_picker_open {
            let query = self.model_search_input.read(cx).value().to_string();
            let effective = self
                .picker_provider_filter
                .as_deref()
                .or(self.selected_instance_id.as_deref())
                .or_else(|| {
                    self.catalog
                        .picker_providers()
                        .next()
                        .map(|p| p.instance_id.as_str())
                });
            let count = self.catalog.filtered_models(effective, &query).len();
            if count > 0 {
                self.picker_highlighted_index =
                    step_index(self.picker_highlighted_index, delta, count);
                cx.notify();
            }
            return;
        }

        if let Some(trigger) = &self.active_trigger {
            let count = match trigger.kind {
                ComposerTriggerKind::Command => filter_slash_commands(&trigger.query).len(),
                ComposerTriggerKind::FileMention => self.file_mentions.len(),
                ComposerTriggerKind::Skill => {
                    filter_skills(self.selected_provider_skills(), &trigger.query).len()
                }
            };
            if count > 0 {
                self.menu_highlighted_index = step_index(self.menu_highlighted_index, delta, count);
                cx.notify();
            }
        }
    }

    pub(super) fn confirm_highlighted_model(&mut self, cx: &mut Context<'_, Self>) {
        if !self.model_picker_open {
            return;
        }
        let query = self.model_search_input.read(cx).value().to_string();
        let effective = self
            .picker_provider_filter
            .as_deref()
            .or(self.selected_instance_id.as_deref())
            .or_else(|| {
                self.catalog
                    .picker_providers()
                    .next()
                    .map(|p| p.instance_id.as_str())
            });
        let picked = self
            .catalog
            .filtered_models(effective, &query)
            .get(self.picker_highlighted_index)
            .map(|m| (m.instance_id.clone(), m.slug.clone()));
        if let Some((instance_id, slug)) = picked {
            self.pick_model(instance_id, slug, cx);
        }
    }

    pub(super) fn confirm_active_menu(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        let Some(trigger) = self.active_trigger.clone() else {
            return;
        };
        match trigger.kind {
            ComposerTriggerKind::Command => {
                let commands = filter_slash_commands(&trigger.query);
                if let Some(cmd) = commands.get(self.menu_highlighted_index) {
                    self.apply_slash_command(cmd.name, window, cx);
                }
            }
            ComposerTriggerKind::FileMention => {
                if let Some(entry) = self.file_mentions.get(self.menu_highlighted_index) {
                    let path = entry.path.clone();
                    self.apply_file_mention(&path, window, cx);
                }
            }
            ComposerTriggerKind::Skill => {
                let name = filter_skills(self.selected_provider_skills(), &trigger.query)
                    .get(self.menu_highlighted_index)
                    .map(|skill| skill.name.clone());
                if let Some(name) = name {
                    self.apply_skill(&name, window, cx);
                }
            }
        }
    }

    pub(super) fn display_model_and_driver(&self) -> (String, Option<&str>) {
        if let Some(opt) = self.selected_model_option() {
            return (opt.trigger_label(), Some(opt.driver.as_str()));
        }
        (self.selected_model.clone(), self.selected_driver.as_deref())
    }

    /// Permission modes the selected provider supports.
    pub(super) fn runtime_mode_options(&self) -> Vec<footer::RuntimeModeOption> {
        compatible_runtime_modes(
            self.selected_provider_group()
                .map_or(&[], |group| group.supported_runtime_modes.as_slice()),
        )
    }
}

fn infer_driver_from_model_label(label: &str) -> Option<&'static str> {
    let lower = label.to_ascii_lowercase();
    if lower.contains("claude")
        || lower.contains("haiku")
        || lower.contains("sonnet")
        || lower.contains("opus")
    {
        Some("claudeAgent")
    } else if lower.contains("antigravity") || lower.contains("gemini") {
        Some("antigravity")
    } else if lower.contains("gpt") || lower.contains("codex") || lower.contains("o3") {
        Some("codex")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::infer_driver_from_model_label;

    #[test]
    fn infer_driver_recognizes_common_model_names() {
        assert_eq!(
            infer_driver_from_model_label("haiku"),
            Some("claudeAgent"),
            "haiku maps to claudeAgent"
        );
        assert_eq!(
            infer_driver_from_model_label("GPT-5.4"),
            Some("codex"),
            "GPT-5.4 maps to codex"
        );
        assert_eq!(
            infer_driver_from_model_label("custom-model"),
            None,
            "unknown model returns None"
        );
    }
}
