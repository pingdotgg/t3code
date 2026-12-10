import UIKit

extension ServerSettingsViewController {
    private func label(_ provider: JSON) -> String {
        provider["displayName"].string ?? provider["instanceId"].string ?? String(localized: "Provider")
    }

    func providerSections() -> [Section] {
        var rows: [Row] = []
        for provider in config["providers"].array ?? [] {
            guard let id = provider["instanceId"].string, preferences.provider(id) != nil else { continue }
            let status = provider["status"].string?.capitalized
            let auth = provider["auth"]
            let identity = ProviderSignIn.supports(provider) ? nil : auth["email"].string ?? auth["label"].string
            let detail = [status, identity].compactMap { $0 }.joined(separator: " · ")
            rows.append(Row(label(provider), detail: detail, symbol: "cpu", accessory: .disclosure) { [weak self] in
                self?.showProvider(id)
            })
            rows += Self.windows(provider["usageLimits"])
        }
        if preferences.canAddClaude {
            rows.append(Row(String(localized: "Add Claude account"), symbol: "plus", color: .systemBlue) { [weak self] in
                self?.editClaude(nil)
            })
        }
        if !preferences.permissions.contains("providers:manage") {
            rows.append(Row(String(localized: "This connection can view providers but cannot manage accounts."), color: .secondaryLabel))
        }
        var result = rows.isEmpty ? [] : [Section(nil, rows)]
        for source in config["usageLimitSources"].array ?? [] {
            var accounts: [Row] = []
            if let error = source["error"].string { accounts.append(Row(error, color: .systemOrange)) }
            for account in source["accounts"].array ?? [] {
                let name = account["email"].string ?? account["driver"].string ?? ""
                accounts.append(Row(name, detail: account["plan"].string))
                accounts += Self.windows(account["usageLimits"])
                accounts += credits(account["usageLimits"], name: name, target: ["sourceId": source["id"], "accountId": account["id"]])
            }
            for account in source["quotaAccounts"].array ?? [] {
                accounts.append(Row(account["label"].string ?? ""))
                accounts += Self.windows(account)
            }
            if !accounts.isEmpty { result.append(Section(source["label"].string, accounts)) }
        }
        if result.isEmpty { result.append(Section(nil, [Row(String(localized: "No providers available."))])) }
        result.append(Section(nil, [Row(String(localized: "Refresh limits"), symbol: "arrow.clockwise", color: .systemBlue) { [weak self] in
            self?.refreshProviders()
        }]))
        return result
    }

    func showProvider(_ id: String) {
        guard let provider = preferences.provider(id) else {
            (active as? SettingsList)?.failure(String(localized: "This provider is unavailable."))
            return
        }
        push(label(provider)) { [weak self] _ in self?.providerDetails(id) ?? [] }
    }

    func providerDetails(_ id: String) -> [Section] {
        guard let provider = preferences.provider(id) else {
            return [Section(nil, [Row(String(localized: "This provider is unavailable."))])]
        }
        let name = label(provider)
        let settings = config["settings"]["providerInstances"][id]
        let auth = provider["auth"]
        let info = [provider["status"].string?.capitalized, provider["installedVersion"].string ?? provider["version"].string]
            .compactMap { $0 }.joined(separator: " · ")
        let account = [auth["email"].string, auth["label"].string, auth["status"].string?.capitalized].compactMap { $0 }.joined(separator: " · ")
        let canEdit = writable && preferences.canEditProvider(id)
        let enabled = settings["enabled"].bool ?? provider["enabled"].bool ?? true
        let toggle: (Bool) -> Void = { [weak self] value in
            guard let self else { return }
            if !value {
                render()
                confirm(String(localized: "Disable \(name)?"), message: String(localized: "This changes the provider for everyone on this environment."),
                        action: String(localized: "Disable")) { self.write(self.preferences.updateProvider(id, .enabled(false))) }
            } else {
                write(preferences.updateProvider(id, .enabled(true)))
            }
        }
        var rows = [
            Row(info, detail: provider["unavailableReason"].string ?? provider["message"].string, symbol: "cpu"),
            Row(String(localized: "Enabled"), accessory: .toggle(enabled, canEdit ? toggle : nil))
        ]
        let supportsSignIn = ProviderSignIn.supports(provider)
        let claude = provider["driver"] == "claudeAgent" && !supportsSignIn
        if supportsSignIn && preferences.permissions.contains("providers:manage") {
            rows.append(Row(String(localized: "Account"), detail: auth["status"].string?.capitalized,
                            symbol: "person.crop.circle", accessory: .disclosure) { [weak self] in
                guard let self else { return }
                navigationController?.pushViewController(ProviderAccountViewController(settings: self, id: id), animated: true)
            })
        } else if supportsSignIn {
            rows.append(Row(String(localized: "This connection can view providers but cannot manage accounts."), color: .secondaryLabel))
        } else if !account.isEmpty {
            rows.append(Row(account, symbol: "person.crop.circle"))
        }
        if claude {
            let folder = settings["config"]["homePath"].string ?? String(localized: "Default config folder")
            if canEdit && preferences.canEditClaude(id) {
                rows.append(Row(String(localized: "Edit Claude account"), detail: folder, symbol: "folder", accessory: .disclosure) { [weak self] in
                    self?.editClaude(id)
                })
                if preferences.removeClaude(id) != nil {
                    rows.append(Row(String(localized: "Remove account"), symbol: "trash", color: .systemRed) { [weak self] in
                        self?.confirmRemoveClaude(id, name: name)
                    })
                }
            } else {
                rows.append(Row(folder, symbol: "folder"))
            }
        } else if canEdit {
            let current = settings["displayName"].string
            rows.append(Row(String(localized: "Display name"), detail: name, accessory: .disclosure) { [weak self] in
                self?.rename(id, current: current)
            })
        }
        if let count = provider["models"].array?.count, count > 0 {
            rows.append(page(String(localized: "Models"), "list.bullet", detail: count.formatted(), searchable: true) { [weak self] query in
                self?.modelRows(id, query: query) ?? []
            })
        }
        if enabled {
            rows += providerUpdates(provider, id: id)
            rows.append(Row(String(localized: "Refresh provider and models"), symbol: "arrow.clockwise", color: .systemBlue) { [weak self] in
                self?.refreshProviders(id)
            })
        }

        let limits = provider["usageLimits"]
        var usage: [Row] = []
        let supported = ["codex", "claudeAgent", "grok", "cursor", "opencode", "antigravity", "pi", "muse"]
        if supported.contains(provider["driver"].string ?? "") || limits["needsUsageAccess"].bool == true || settings["usageAccess"].string != nil {
            let change: (Bool) -> Void = { [weak self] value in
                guard let self else { return }
                if value {
                    render()
                    confirm(String(localized: "Allow usage access for \(name)?"),
                            message: String(localized: "T3 Code can read this provider’s session history and account usage across the server. Some providers also require the server to use their saved sign-in."),
                            action: String(localized: "Allow")) { self.write(self.preferences.updateProvider(id, .usage(true))) }
                } else {
                    write(preferences.updateProvider(id, .usage(false)))
                }
            }
            usage.append(Row(String(localized: "Usage access"), accessory: .toggle(settings["usageAccess"].string == "allowed", canEdit ? change : nil)))
        }
        usage += Self.windows(limits)
        if enabled { usage += credits(limits, name: name, target: ["instanceId": .string(id)]) }
        if let date = Self.date(limits["checkedAt"]) { usage.append(Row(String(localized: "Limits checked \(date)"), color: .secondaryLabel)) }
        return [Section(nil, rows), Section(String(localized: "Usage"), usage)].filter { !$0.rows.isEmpty }
    }

    private func providerUpdates(_ provider: JSON, id: String) -> [Row] {
        let state = provider["updateState"]
        var rows: [Row] = []
        let status = state["status"].string
        if let status, status != "idle" {
            let fallback: String = switch status {
            case "queued": String(localized: "Update queued")
            case "running": String(localized: "Updating…")
            case "succeeded": String(localized: "Update succeeded")
            case "unchanged": String(localized: "No change")
            default: String(localized: "Update failed")
            }
            rows.append(Row(state["message"].string ?? fallback, color: status == "failed" ? .systemOrange : .secondaryLabel))
        }
        if let message = provider["compatibilityAdvisory"]["message"].string {
            rows.append(Row(message, color: .secondaryLabel))
        }
        guard provider["versionAdvisory"]["status"] == "behind_latest", !ProviderUpgrade.busy(provider),
              provider["installed"] == true, let latest = provider["versionAdvisory"]["latestVersion"].string else { return rows }
        let version = String(localized: "Latest version: \(latest)")
        guard let target = ProviderUpgrade(preferences, instance: id) else {
            let compatibility = provider["compatibilityAdvisory"]["latestVersionStatus"]
            let manual = provider["versionAdvisory"]["canUpdate"] == false &&
                compatibility != "broken" && compatibility != "unsupported"
            rows.append(Row(version, detail: manual ? String(localized: "Update this provider on the host.") : nil))
            return rows
        }
        guard writable, let source = updateSource else { return rows }
        let name = visibleApprovalText(label(provider))
        rows.append(Row(String(localized: "Update \(name)"), detail: version, symbol: "arrow.up.circle", color: .systemBlue) { [weak self] in
            guard let self else { return }
            let info = String(localized: "Install the latest compatible version. The host last reported \(latest).")
            let installation = target.driver == id ? id : target.driver + " · " + id
            confirm(String(localized: "Update \(name)?"), message: visibleApprovalText(updateMachine + "\n" + installation + "\n\n" + info),
                    action: String(localized: "Update")) { [weak self] in
                self?.updateProvider(target, source: source)
            }
        })
        return rows
    }

    private func updateProvider(_ target: ProviderUpgrade, source: RPCSubscription) {
        guard writable else { return }
        saving = true
        render()
        Task {
            defer { saving = false; render() }
            do {
                guard source == updateSource, target == ProviderUpgrade(preferences, instance: target.instance) else {
                    throw updateChanged
                }
                // targetVersion is for a recommended pin. The host resolves and checks latest itself.
                let response = try await rpc.call("server.updateProvider", [
                    "provider": .string(target.driver), "instanceId": .string(target.instance)
                ], whileActive: source)
                guard source == updateSource, let provider = response["providers"].array?.first(where: {
                    $0["instanceId"].string == target.instance && $0["driver"].string == target.driver
                }) else { throw updateChanged }
                let state = provider["updateState"]
                if state["status"] == "failed" {
                    throw RPCError(state["message"].string ?? String(localized: "Update failed"))
                }
            } catch { (active as? SettingsList)?.failure(updateFailure(error)) }
        }
    }

    private func rename(_ id: String, current: String?) {
        let alert = UIAlertController(title: String(localized: "Display name"), message: nil, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = current
            field.placeholder = String(localized: "Use default")
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self, weak alert] _ in
            guard let self, let name = alert?.textFields?.first?.text else { return }
            write(preferences.updateProvider(id, .name(name.trimmingCharacters(in: .whitespacesAndNewlines))))
        })
        active.present(alert, animated: true)
    }

    private func modelRows(_ id: String, query: String) -> [Section] {
        let hidden = Set(config["settings"]["providerModelPreferences"][id]["hiddenModels"].array?.compactMap(\.string) ?? [])
        let editable = writable && preferences.allows("providerModelPreferences." + id)
        let models = preferences.provider(id)?["models"].array ?? []
        let rows: [Row] = models.compactMap { model in
            guard let slug = model["slug"].string else { return nil }
            let name = model["name"].string ?? slug
            guard query.isEmpty || (name + " " + slug).localizedStandardContains(query) else { return nil }
            let custom = model["isCustom"].bool == true
            let change: (Bool) -> Void = { [weak self] visible in
                guard let self else { return }
                write(preferences.showModel(visible, id: id, model: slug))
            }
            return Row(name, detail: name == slug ? nil : slug,
                       accessory: .toggle(custom || !hidden.contains(slug), editable && !custom ? change : nil))
        }
        return [Section(String(localized: "Show in model picker"), rows)]
    }

    private func refreshProviders(_ id: String? = nil) {
        let input: JSON = if let id {
            ["instanceId": .string(id), "fresh": true, "refreshModels": true, "workspaceSnapshotsOnDemand": true]
        } else {
            ["limitsOnly": true, "omitProviders": true]
        }
        Task {
            do { _ = try await rpc.call("server.refreshProviders", input) }
            catch { (active as? SettingsList)?.failure(error.localizedDescription) }
        }
    }

    static func windows(_ limits: JSON) -> [Row] {
        quota(limits, now: Date()).rows
    }

    static func quota(_ limits: JSON, checkedAt: Date? = nil, now: Date) -> (rows: [Row], remaining: Int?) {
        var rows: [Row] = []
        if limits["needsUsageAccess"].bool == true {
            return ([Row(String(localized: "Usage access required"), color: .secondaryLabel)], nil)
        } else if let message = limits["unavailable"]["message"].string {
            rows.append(Row(message, color: .secondaryLabel))
        }
        if limits["zeroSpendCap"].bool == true {
            rows.append(Row(String(localized: "Monthly spend limit is zero.")))
        }
        let checked = checkedAt ?? limits["checkedAt"].workspaceDate ?? .distantPast
        let windows = (limits["windows"].array ?? []).compactMap { window -> SubscriptionStatus.Window? in
            guard let remaining = SubscriptionStatus.Window.remaining(in: window),
                  let period = window["label"].string else { return nil }
            return .init(provider: "", machine: "", period: period, remaining: remaining,
                         reset: window["resetsAt"].workspaceDate, checked: checked)
        }.sorted { $0.precedes($1, at: now) }
        rows += windows.map { quotaRow($0) }
        if let first = windows.first, first.isCurrent(at: now), limits["unavailable"] == .null {
            return (rows, first.remaining)
        }
        return (rows, nil)
    }

    static func quotaRow(_ window: SubscriptionStatus.Window) -> Row {
        let percent = (Double(window.remaining) / 100).formatted(.percent)
        let reset = window.reset?.formatted(date: .abbreviated, time: .shortened)
        let title = window.period + " · " + String(localized: "\(percent) left")
        return Row(title, detail: reset.map { String(localized: "Resets \($0)") },
                   accessory: .meter(Double(window.remaining), quota: true))
    }

    private func credits(_ limits: JSON, name: String, target: JSON) -> [Row] {
        let entries = UsageReset.choices(limits["resetCredits"], target: target)
        return entries.map { credit in
            let expires = Self.date(credit.expires).map { String(localized: "Expires \($0)") }
            let count = String(localized: "\(credit.count) left")
            let detail = [count, expires].compactMap { $0 }.joined(separator: " · ")
            guard credit.count > 0, writable, preferences.permissions.contains("providers:manage") else {
                return Row(credit.name, detail: detail)
            }
            return Row(credit.name, detail: detail, symbol: "arrow.counterclockwise", color: .systemBlue) { [weak self] in
                let info = credit.detail ?? String(localized: "This clears the current rate limits.")
                self?.confirm(String(localized: "Use a reset credit for \(name)?"),
                              message: String(localized: "\(info) This uses one credit and cannot be undone."),
                              action: String(localized: "Use credit")) { self?.redeem(credit) }
            }
        }
    }

    private func redeem(_ credit: UsageReset) {
        guard writable, preferences.permissions.contains("providers:manage") else { return }
        saving = true
        render()
        Task {
            defer { saving = false; render() }
            do {
                let result = try await rpc.call("provider.consumeResetCredit", credit.input)
                let message: String = switch result["outcome"].string {
                case "reset": String(localized: "Reset applied.")
                case "nothingToReset": String(localized: "Nothing to reset.")
                case "noCredit": String(localized: "No reset credits left.")
                case "alreadyRedeemed": String(localized: "This credit was already used.")
                default: String(localized: "Check the latest limits.")
                }
                let alert = UIAlertController(title: message, message: result["warning"].string, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                active.present(alert, animated: true)
                refreshProviders()
            } catch { (active as? SettingsList)?.failure(error.localizedDescription) }
        }
    }
}
