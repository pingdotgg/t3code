//! Orbit: realtime events, the fleet, the profile and the settings it syncs.

use gpui_kit::Context;

use super::ConnApp;

impl ConnApp {
    /// Listens to app-wide Orbit Gateway Reverb notices (`FleetChanged`, `ProfileChanged`) on
    /// the shared `private-orbit` WebSocket so Nodes, Instances, and profiles refresh live.
    pub(super) fn pump_orbit_realtime(
        mut events: tokio::sync::broadcast::Receiver<conn_desktop::orbit::OrbitRealtimeEvent>,
        cx: &mut Context<'_, Self>,
    ) {
        cx.spawn(async move |this, cx| {
            loop {
                let recv = crate::live::RT
                    .spawn(async move {
                        let item = events.recv().await;
                        (item, events)
                    })
                    .await;
                let Ok((item, next_rx)) = recv else {
                    break;
                };
                events = next_rx;
                let event = match item {
                    Ok(ev) => ev,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        conn_desktop::orbit::OrbitRealtimeEvent::FleetChanged
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                let alive = this.update(cx, |app, cx| match event {
                    conn_desktop::orbit::OrbitRealtimeEvent::FleetChanged => {
                        app.refresh_orbit_fleet(cx);
                    }
                    conn_desktop::orbit::OrbitRealtimeEvent::ProfileChanged => {
                        app.sync_orbit_profile(true, cx);
                    }
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    /// Renews the 15-minute `profile_channel` key every 5 minutes via `sync_orbit_profile`
    /// (matching `ConnProfileEvents::RenewalMinutes` and `profileLive.ts`) so `conn.profile.updated`
    /// pushes keep arriving over long sessions without manual reloads.
    pub(super) fn start_orbit_profile_channel_renewal(cx: &mut Context<'_, Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(std::time::Duration::from_secs(5 * 60))
                    .await;
                let alive = this.update(cx, |app, cx| {
                    app.sync_orbit_profile(false, cx);
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    /// Background refresh of the Orbit Nodes & Instances fleet triggered by Reverb notices.
    pub(super) fn refresh_orbit_fleet(&mut self, cx: &mut Context<'_, Self>) {
        self.refresh_orbit_panels(cx);
        let local_node = self.orbit.node.as_ref().map(|n| n.name.clone());
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::fetch_orbit_fleet(local_node));
            if let Ok(Ok(fleet)) = task.await {
                let _ = this.update(cx, |app, cx| {
                    app.orbit.fleet = fleet;
                    app.sync_linked_environments(cx);
                    app.refresh_settings_orbit_info(cx);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Background discovery of dynamic Orbit-hosted web panels (`GET /api/v1/conn/panels`).
    ///
    /// Non-blocking and silent on `404`/`501` or unreachable Gateways so older Orbit deployments
    /// continue working with zero errors.
    pub(super) fn refresh_orbit_panels(&mut self, cx: &mut Context<'_, Self>) {
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::fetch_orbit_panels());
            if let Ok(Ok(panels)) = task.await {
                let _ = this.update(cx, |app, cx| {
                    app.apply_orbit_panels(panels, cx);
                });
            }
        })
        .detach();
    }

    /// Merges newly discovered Orbit panels into `ConnApp` and `RightPanel` immediately.
    pub(crate) fn apply_orbit_panels(
        &mut self,
        panels: Vec<conn_desktop::orbit::OrbitPanelDescriptor>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.orbit.panels == panels {
            return;
        }
        self.orbit.panels = panels;
        self.reload_panel_addons(cx);
    }

    /// Persists a panel's active `previewUrl` (or clears it with `None`) to the bound Orbit
    /// profile's `panels` section so all devices stay in sync.
    pub(super) fn push_orbit_panel_preview_url(
        &mut self,
        profile_id: i64,
        panel_id: String,
        preview_url: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        if !crate::orbit_sync::orbit_sync_enabled_by_env() {
            return;
        }
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::push_panel_preview_url(
                profile_id,
                panel_id.clone(),
                preview_url,
            ));
            if let Ok(Ok(Some(saved))) = task.await {
                let _ = this.update(cx, |app, cx| {
                    app.orbit.snapshot.profile_version = saved.version;
                    if let Some(meta) = saved
                        .sections
                        .as_ref()
                        .and_then(|s| s.get(conn_desktop::orbit::PANELS_SECTION))
                        .cloned()
                    {
                        app.orbit.snapshot.panels_version = meta.version;
                        app.orbit.snapshot.panels_meta = Some(meta);
                    }
                    if let Some(raw) = conn_desktop::orbit::extract_section(
                        &saved,
                        conn_desktop::orbit::PANELS_SECTION,
                    ) {
                        app.orbit.snapshot.panels_base = Some(raw.clone());
                        if let Some(parsed) = conn_desktop::orbit::parse_profile_panels(
                            &serde_json::Value::Object(raw),
                        ) {
                            app.orbit.profile_panels = parsed.items.clone();
                            app.orbit.snapshot.panels = parsed.items;
                        }
                    }
                    app.panel_route_overrides.remove(&panel_id);
                    app.orbit.persist_snapshot();
                    app.reload_panel_addons(cx);
                    app.refresh_settings_orbit_info(cx);
                });
            }
        })
        .detach();
    }

    /// Refreshes the cached list of active routed Orbit Instances for `project_slug`.
    pub(super) fn refresh_orbit_project_instances(
        &mut self,
        project_slug: &str,
        cx: &mut Context<'_, Self>,
    ) {
        if !crate::orbit_sync::orbit_sync_enabled_by_env() {
            return;
        }
        let slug = project_slug.trim().to_owned();
        if slug.is_empty() {
            return;
        }
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::fetch_orbit_project_instances(
                slug.clone(),
            ));
            if let Ok(Ok(instances)) = task.await {
                let _ = this.update(cx, |app, cx| {
                    app.orbit_project_instances.insert(slug, instances);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Syncs workspaces, appearance, and desktop settings from Orbit Gateway on `live::RT`.
    pub(crate) fn sync_orbit_profile(
        &mut self,
        allow_theme_adopt: bool,
        cx: &mut Context<'_, Self>,
    ) {
        self.orbit.status = crate::orbit_sync::OrbitSyncStatus::Syncing;
        self.refresh_settings_orbit_info(cx);
        self.refresh_orbit_panels(cx);
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::fetch_orbit_profile());
            let outcome = match task.await {
                Ok(res) => res,
                Err(err) => Err(conn_desktop::orbit::ProfileError::Unreachable(
                    err.to_string(),
                )),
            };
            let _ = this.update(cx, |app, cx| {
                app.finish_orbit_fetch(outcome, allow_theme_adopt, cx);
            });
        })
        .detach();
    }

    /// Binds this device's Orbit Node to `profile_id` and adopts its synced workspaces & themes.
    pub(super) fn bind_orbit_profile(&mut self, profile_id: i64, cx: &mut Context<'_, Self>) {
        self.orbit.status = crate::orbit_sync::OrbitSyncStatus::Syncing;
        self.refresh_settings_orbit_info(cx);
        cx.spawn(async move |this, cx| {
            let task =
                crate::live::RT.spawn(crate::orbit_sync::bind_and_fetch_orbit_profile(profile_id));
            let outcome = match task.await {
                Ok(res) => res,
                Err(err) => Err(conn_desktop::orbit::ProfileError::Unreachable(
                    err.to_string(),
                )),
            };
            let _ = this.update(cx, |app, cx| {
                app.finish_orbit_fetch(outcome, true, cx);
            });
        })
        .detach();
    }

    pub(super) fn finish_orbit_fetch(
        &mut self,
        outcome: Result<crate::orbit_sync::OrbitFetchResult, conn_desktop::orbit::ProfileError>,
        allow_theme_adopt: bool,
        cx: &mut Context<'_, Self>,
    ) {
        match outcome {
            Ok(result) => {
                let profile_channel = result.node.profile_channel.clone();
                let effects =
                    self.orbit
                        .apply_fetch(result, self.tokens.appearance, allow_theme_adopt);
                self.right_panel
                    .read(cx)
                    .set_orbit_profile_channel(profile_channel, cx);
                self.sync_linked_environments(cx);
                if effects.panels_changed {
                    // The profile now holds synced panels' routes; a local panel keeps its own.
                    for panel in &self.orbit.profile_panels {
                        let synced = self
                            .panel_addons
                            .iter()
                            .find(|addon| addon.manifest.id == panel.id)
                            .is_none_or(|addon| addon.synced);
                        if synced {
                            self.panel_route_overrides.remove(&panel.id);
                        }
                    }
                    self.reload_panel_addons(cx);
                }
                if let Some(reduce) = effects.reduce_transparency {
                    self.apply_reduce_transparency_choice(reduce, false, cx);
                }
                if let Some(theme_id) = effects.theme_id {
                    let _ = self.adopt_synced_theme(&theme_id, effects.follow_system, cx);
                }
                // Auto-connect to the local (or previously active) Orbit Node when launched
                // without an explicit server or demo mode flag.
                if self.connection.is_none()
                    && !crate::live::demo_mode_enabled()
                    && self.orbit.connecting_server_id.is_none()
                {
                    let preferred = self
                        .orbit
                        .sessions
                        .active_server_id
                        .as_deref()
                        .and_then(|sid| self.orbit.fleet.find_by_server_id(sid))
                        .filter(|t| t.is_awake())
                        .or_else(|| self.orbit.fleet.nodes.first())
                        .map(|t| t.server_id.clone());
                    if let Some(server_id) = preferred {
                        self.connect_orbit_target(server_id, cx);
                    }
                }
            }
            Err(err) => {
                self.orbit.status = crate::orbit_sync::OrbitSyncStatus::Offline(err.to_string());
            }
        }
        self.refresh_settings_orbit_info(cx);
        cx.notify();
    }

    pub(super) fn push_orbit_appearance(
        &mut self,
        theme: &conn_theme::ThemeDefinition,
        cx: &mut Context<'_, Self>,
    ) {
        if !crate::orbit_sync::orbit_sync_enabled_by_env()
            || !self.orbit.snapshot.prefs.sync_appearance
        {
            return;
        }
        let Some(profile_id) = self.orbit.active_profile_id() else {
            return;
        };
        let local = self.orbit.build_appearance_document(theme);
        let base = self.orbit.snapshot.appearance_base.clone();
        let version = self.orbit.snapshot.appearance_version;
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::push_appearance_section(
                profile_id, base, local, version,
            ));
            if let Ok(Ok(saved)) = task.await {
                let _ = this.update(cx, |app, cx| {
                    app.orbit.snapshot.profile_version = saved.version;
                    if let Some(meta) = saved
                        .sections
                        .as_ref()
                        .and_then(|s| s.get(conn_desktop::orbit::APPEARANCE_SECTION))
                        .cloned()
                    {
                        app.orbit.snapshot.appearance_version = meta.version;
                        app.orbit.snapshot.appearance_meta = Some(meta);
                    }
                    if let Some(raw) = conn_desktop::orbit::extract_section(
                        &saved,
                        conn_desktop::orbit::APPEARANCE_SECTION,
                    ) {
                        app.orbit.snapshot.appearance_base = Some(raw);
                    }
                    app.orbit.persist_snapshot();
                    app.refresh_settings_orbit_info(cx);
                });
            }
        })
        .detach();
    }

    pub(super) fn push_orbit_desktop_settings(
        &mut self,
        reduce_transparency: bool,
        cx: &mut Context<'_, Self>,
    ) {
        if !crate::orbit_sync::orbit_sync_enabled_by_env()
            || !self.orbit.snapshot.prefs.sync_desktop_settings
        {
            return;
        }
        let Some(profile_id) = self.orbit.active_profile_id() else {
            return;
        };
        let local = self
            .orbit
            .build_desktop_settings_document(reduce_transparency);
        let base = self.orbit.snapshot.desktop_base.clone();
        let version = self.orbit.snapshot.desktop_version;
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::push_desktop_section(
                profile_id, base, local, version,
            ));
            if let Ok(Ok(saved)) = task.await {
                let _ = this.update(cx, |app, cx| {
                    app.orbit.snapshot.profile_version = saved.version;
                    if let Some(meta) = saved
                        .sections
                        .as_ref()
                        .and_then(|s| s.get(conn_desktop::orbit::DESKTOP_DEVICE_SECTION))
                        .cloned()
                    {
                        app.orbit.snapshot.desktop_version = meta.version;
                        app.orbit.snapshot.desktop_meta = Some(meta);
                    }
                    if let Some(raw) = conn_desktop::orbit::extract_section(
                        &saved,
                        conn_desktop::orbit::DESKTOP_DEVICE_SECTION,
                    ) {
                        app.orbit.snapshot.desktop_base = Some(raw);
                    }
                    app.orbit.persist_snapshot();
                    app.refresh_settings_orbit_info(cx);
                });
            }
        })
        .detach();
    }

    /// Wakes a stopped Orbit Instance via `POST /api/v1/instances/{id}/wake` and refreshes the
    /// Orbit fleet once accepted.
    pub(super) fn wake_orbit_instance(
        &mut self,
        instance_id: i64,
        server_id: String,
        cx: &mut Context<'_, Self>,
    ) {
        self.orbit.waking_instance_id = Some(instance_id);
        self.orbit.notice = Some(format!("Waking Orbit instance #{instance_id}…"));
        self.refresh_settings_orbit_info(cx);
        cx.notify();

        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::wake_orbit_instance(instance_id));
            let outcome = match task.await {
                Ok(res) => res,
                Err(err) => Err(conn_desktop::orbit::ProfileError::Unreachable(
                    err.to_string(),
                )),
            };
            let _ = this.update(cx, |app, cx| {
                app.orbit.waking_instance_id = None;
                match outcome {
                    Ok(_) => {
                        app.orbit.notice = Some(format!(
                            "Wake requested for instance #{instance_id}; refreshing fleet…"
                        ));
                        app.sync_orbit_profile(false, cx);
                        // Also kick a pairing attempt if the instance is already registered.
                        let _ = server_id;
                    }
                    Err(err) => {
                        app.orbit.notice =
                            Some(format!("Failed to wake instance #{instance_id}: {err}"));
                    }
                }
                app.refresh_settings_orbit_info(cx);
                cx.notify();
            });
        })
        .detach();
    }

    /// Creates a new Orbit profile (`POST /profiles`), binds this Node to it, and syncs.
    pub(super) fn create_orbit_profile(&mut self, name: String, cx: &mut Context<'_, Self>) {
        self.orbit.status = crate::orbit_sync::OrbitSyncStatus::Syncing;
        self.orbit.notice = Some(format!("Creating Orbit profile \"{name}\"…"));
        self.refresh_settings_orbit_info(cx);
        cx.spawn(async move |this, cx| {
            let task =
                crate::live::RT.spawn(crate::orbit_sync::create_and_bind_orbit_profile(name));
            let outcome = match task.await {
                Ok(res) => res,
                Err(err) => Err(conn_desktop::orbit::ProfileError::Unreachable(
                    err.to_string(),
                )),
            };
            let _ = this.update(cx, |app, cx| {
                app.orbit.notice = None;
                app.finish_orbit_fetch(outcome, false, cx);
            });
        })
        .detach();
    }

    /// Replaces the bound Orbit profile's appearance and desktop settings with this Mac's values.
    pub(super) fn force_push_orbit_profile(&mut self, cx: &mut Context<'_, Self>) {
        let Some(profile_id) = self.orbit.active_profile_id() else {
            return;
        };
        let app_doc = if self.orbit.snapshot.prefs.sync_appearance {
            self.resolve_theme(&self.theme_id)
                .map(|(def, _)| self.orbit.build_appearance_document(&def))
        } else {
            None
        };
        let desk_doc = if self.orbit.snapshot.prefs.sync_desktop_settings {
            Some(
                self.orbit
                    .build_desktop_settings_document(self.reduce_transparency),
            )
        } else {
            None
        };
        self.orbit.notice = Some("Sending this device's settings to Orbit profile…".to_owned());
        self.refresh_settings_orbit_info(cx);
        cx.spawn(async move |this, cx| {
            let task = crate::live::RT.spawn(crate::orbit_sync::force_push_profile_sections(
                profile_id, app_doc, desk_doc,
            ));
            let outcome = task.await;
            let _ = this.update(cx, |app, cx| {
                match outcome {
                    Ok(Ok(saved)) => {
                        app.orbit.snapshot.profile_version = saved.version;
                        if let Some(meta) = saved
                            .sections
                            .as_ref()
                            .and_then(|s| s.get(conn_desktop::orbit::APPEARANCE_SECTION))
                            .cloned()
                        {
                            app.orbit.snapshot.appearance_version = meta.version;
                            app.orbit.snapshot.appearance_meta = Some(meta);
                        }
                        if let Some(meta) = saved
                            .sections
                            .as_ref()
                            .and_then(|s| s.get(conn_desktop::orbit::DESKTOP_DEVICE_SECTION))
                            .cloned()
                        {
                            app.orbit.snapshot.desktop_version = meta.version;
                            app.orbit.snapshot.desktop_meta = Some(meta);
                        }
                        app.orbit.persist_snapshot();
                        app.orbit.notice =
                            Some("Updated Orbit profile from this device.".to_owned());
                    }
                    Ok(Err(err)) => {
                        app.orbit.notice = Some(format!("Push failed: {err}"));
                    }
                    Err(err) => {
                        app.orbit.notice = Some(format!("Push failed: {err}"));
                    }
                }
                app.refresh_settings_orbit_info(cx);
                cx.notify();
            });
        })
        .detach();
    }

    /// Saves a local backup of current settings, then pulls the Orbit profile onto this device.
    pub(super) fn force_pull_orbit_profile(&mut self, cx: &mut Context<'_, Self>) {
        let current_theme = self.resolve_theme(&self.theme_id).map(|(def, _)| def);
        self.orbit
            .backup_local_sections(current_theme.as_ref(), self.reduce_transparency);
        self.orbit.notice = Some("Pulled Orbit profile (previous settings backed up).".to_owned());
        self.sync_orbit_profile(true, cx);
    }

    /// Restores the local backup saved before the last "Use the profile" pull and pushes it.
    pub(super) fn restore_orbit_backup(&mut self, cx: &mut Context<'_, Self>) {
        let Some((effects, app_doc, desk_doc)) =
            self.orbit.take_backup_restore(self.tokens.appearance)
        else {
            return;
        };
        if let Some(reduce) = effects.reduce_transparency {
            self.apply_reduce_transparency_choice(reduce, false, cx);
        }
        if let Some(theme_id) = effects.theme_id {
            let _ = self.adopt_synced_theme(&theme_id, effects.follow_system, cx);
        }
        self.orbit.notice = Some("Previous settings restored.".to_owned());
        self.refresh_settings_orbit_info(cx);
        if let Some(profile_id) = self.orbit.active_profile_id() {
            cx.spawn(async move |this, cx| {
                let _ = crate::live::RT
                    .spawn(crate::orbit_sync::force_push_profile_sections(
                        profile_id, app_doc, desk_doc,
                    ))
                    .await;
                let _ = this.update(cx, |app, cx| {
                    app.sync_orbit_profile(false, cx);
                });
            })
            .detach();
        }
        cx.notify();
    }

    pub(super) fn refresh_settings_orbit_info(&self, cx: &mut Context<'_, Self>) {
        if let Some(modal) = &self.settings_modal {
            let connection = crate::settings::SettingsConnectionInfo {
                server_label: self.server_label.clone(),
                server_url: self.server_url.clone(),
                status: self.status.clone(),
            };
            let live_connection = self.connection.clone();
            let projects = self.scheduled_task_projects();
            let mut info = self.orbit.settings_info(self.server_url.as_deref());
            info.linked_environments = self.linked_settings_rows();
            info.linked_instance_ids = self.linked_instance_ids();
            let custom = self.orbit.custom_themes.clone();
            modal.update(cx, |m, cx| {
                m.set_orbit_state(connection, live_connection, projects, info, &custom, cx);
            });
        }
    }
}
