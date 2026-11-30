//! Dynamic Orbit-hosted web panel discovery (`GET /api/v1/conn/panels`).
//!
//! Allows Conn clients to discover Orbit-hosted chromeless web panels dynamically without
//! hardcoding URLs or tool schemas in `ConnApp`. Older Orbit Gateways that do not expose
//! `/api/v1/conn/panels` (`404` / `501`) degrade silently to an empty list.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::gateway::{GatewayError, GatewayRequest, GatewayTransport, OrbitGateway};
use super::profile::{ProfileError, ProfileResult};

/// Target client platform for an Orbit-synced web panel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrbitPanelPlatform {
    Desktop,
    Mobile,
}

/// Tool schema exposed by an Orbit-advertised web panel (`handleToolCall`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrbitPanelTool {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, alias = "input_schema")]
    pub input_schema: Value,
}

/// Descriptor for one dynamic web panel synced via a Conn profile (`panels` section) or
/// advertised by Orbit Gateway (`GET /api/v1/conn/panels`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrbitPanelDescriptor {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub icon: Option<String>,
    /// Canonical default route URL for this panel (typically the `default` Orbit Instance).
    pub url: String,
    /// Optional active route override (e.g. an Orbit feature Instance route) without losing `url`.
    #[serde(
        default,
        alias = "preview_url",
        skip_serializing_if = "Option::is_none"
    )]
    pub preview_url: Option<String>,
    /// Optional Orbit Project slug backing this panel (e.g. `"orbit-panel"`).
    #[serde(
        default,
        alias = "orbit_project",
        skip_serializing_if = "Option::is_none"
    )]
    pub orbit_project: Option<String>,
    #[serde(default, alias = "needs_project")]
    pub needs_project: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub platforms: Vec<OrbitPanelPlatform>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub tools: Vec<OrbitPanelTool>,
}

impl OrbitPanelDescriptor {
    /// Returns `true` when this panel should be offered on `platform`.
    ///
    /// An empty `platforms` list means the panel is available on all platforms (desktop and mobile).
    #[must_use]
    pub fn supports_platform(&self, platform: OrbitPanelPlatform) -> bool {
        self.platforms.is_empty() || self.platforms.contains(&platform)
    }

    /// Returns the active URL to load for this panel (`preview_url` when set and non-empty, else
    /// canonical `url`).
    #[must_use]
    pub fn effective_url(&self) -> &str {
        self.preview_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.url.trim())
    }

    /// True when `preview_url` points to a different route than the canonical default `url`.
    #[must_use]
    pub fn is_preview_active(&self) -> bool {
        self.preview_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|preview| preview != self.url.trim())
    }
}

/// Client for reading dynamic Conn web panels from Orbit Gateway (`GET /api/v1/conn/panels`).
#[derive(Clone)]
pub struct OrbitPanelsClient {
    transport: Arc<dyn GatewayTransport>,
}

const _: () = {
    const fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<OrbitPanelsClient>();
};

impl std::fmt::Debug for OrbitPanelsClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrbitPanelsClient").finish_non_exhaustive()
    }
}

impl OrbitPanelsClient {
    /// Builds a panels client backed by the live [`OrbitGateway`].
    ///
    /// # Errors
    /// Returns [`GatewayError`] if the underlying HTTP client cannot be constructed.
    pub fn live() -> Result<Self, GatewayError> {
        Ok(Self::new(Arc::new(OrbitGateway::new()?)))
    }

    /// Builds a panels client backed by an arbitrary [`GatewayTransport`] (live or mock).
    #[must_use]
    pub fn new(transport: Arc<dyn GatewayTransport>) -> Self {
        Self { transport }
    }

    /// Lists dynamic web panels advertised by Orbit (`GET /api/v1/conn/panels`).
    ///
    /// Treats `404` and `501` as an empty list so older Orbit Gateways without this endpoint
    /// continue working silently with zero errors.
    ///
    /// # Errors
    /// Returns [`ProfileError::Unreachable`] on network failures, [`ProfileError::Gateway`] on
    /// other non-2xx HTTP statuses, or [`ProfileError::InvalidResponse`] if the response body is
    /// not a recognized panels envelope.
    pub async fn list_panels(&self) -> ProfileResult<Vec<OrbitPanelDescriptor>> {
        let request = GatewayRequest::get("/panels");
        let path = request.path.clone();
        let response = self
            .transport
            .send(request)
            .await
            .map_err(|err| ProfileError::Unreachable(err.to_string()))?;

        if matches!(response.status, 404 | 501) {
            return Ok(Vec::new());
        }

        let parsed: Option<Value> = serde_json::from_str(&response.body).ok();
        if !(200..300).contains(&response.status) {
            let err_obj = parsed
                .as_ref()
                .and_then(Value::as_object)
                .and_then(|o| o.get("error"))
                .and_then(Value::as_object);
            let code = err_obj
                .and_then(|e| e.get("code"))
                .and_then(Value::as_str)
                .unwrap_or("gateway.request_failed")
                .to_owned();
            let message = err_obj
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .map_or_else(
                    || format!("The Orbit Gateway answered {}.", response.status),
                    ToOwned::to_owned,
                );
            return Err(ProfileError::Gateway {
                code,
                message,
                status: response.status,
            });
        }

        let json = parsed.ok_or_else(|| ProfileError::InvalidResponse { path: path.clone() })?;
        decode_panels(&json).ok_or(ProfileError::InvalidResponse { path })
    }
}

/// Leniently decodes a Gateway panels response envelope.
///
/// Accepts:
/// - `{ "panels": [ ... ] }`
/// - `{ "data": { "panels": [ ... ] } }`
/// - `{ "data": [ ... ] }`
/// - `[ ... ]`
///
/// Individual malformed panel rows are skipped rather than failing the whole list.
#[must_use]
pub fn decode_panels(json: &Value) -> Option<Vec<OrbitPanelDescriptor>> {
    let rows = json
        .get("panels")
        .and_then(Value::as_array)
        .or_else(|| {
            json.get("data").and_then(|data| {
                data.get("panels")
                    .and_then(Value::as_array)
                    .or_else(|| data.as_array())
            })
        })
        .or_else(|| json.as_array())?;

    Some(rows.iter().filter_map(decode_panel).collect())
}

fn optional_text(value: Option<&Value>) -> Option<String> {
    let trimmed = value?.as_str()?.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn decode_platforms(value: Option<&Value>) -> Vec<OrbitPanelPlatform> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(raw) = item.as_str() else {
            continue;
        };
        let platform = match raw.trim().to_ascii_lowercase().as_str() {
            "desktop" => OrbitPanelPlatform::Desktop,
            "mobile" => OrbitPanelPlatform::Mobile,
            _ => continue,
        };
        if !out.contains(&platform) {
            out.push(platform);
        }
    }
    out
}

fn decode_capabilities(value: Option<&Value>) -> Vec<String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(raw) = item.as_str() else {
            continue;
        };
        let cap = raw.trim();
        if !cap.is_empty() && !out.iter().any(|existing| existing == cap) {
            out.push(cap.to_owned());
        }
    }
    out
}

pub(crate) fn decode_panel(value: &Value) -> Option<OrbitPanelDescriptor> {
    let obj = value.as_object()?;
    let id = optional_text(obj.get("id"))?;
    let name = optional_text(obj.get("name"))?;
    let url = optional_text(obj.get("url"))?;
    let preview_url = optional_text(obj.get("previewUrl").or_else(|| obj.get("preview_url")));
    let orbit_project = optional_text(obj.get("orbitProject").or_else(|| obj.get("orbit_project")));
    let icon = optional_text(obj.get("icon"));
    let needs_project = obj
        .get("needsProject")
        .or_else(|| obj.get("needs_project"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let platforms = decode_platforms(obj.get("platforms"));
    let capabilities = decode_capabilities(obj.get("capabilities"));
    let tools = obj
        .get("tools")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(decode_tool).collect())
        .unwrap_or_default();

    Some(OrbitPanelDescriptor {
        id,
        name,
        icon,
        url,
        preview_url,
        orbit_project,
        needs_project,
        platforms,
        capabilities,
        tools,
    })
}

/// Serializes one [`OrbitPanelDescriptor`] into the canonical camelCase Gateway wire shape
/// expected by `PATCH /api/v1/conn/profiles/{id}/settings` (`sections.panels.value.items[*]`).
#[must_use]
pub fn panel_to_wire(panel: &OrbitPanelDescriptor) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_owned(), Value::String(panel.id.trim().to_owned()));
    obj.insert(
        "name".to_owned(),
        Value::String(panel.name.trim().to_owned()),
    );
    obj.insert("url".to_owned(), Value::String(panel.url.trim().to_owned()));
    if let Some(preview_url) = panel
        .preview_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        obj.insert(
            "previewUrl".to_owned(),
            Value::String(preview_url.to_owned()),
        );
    }
    if let Some(orbit_project) = panel
        .orbit_project
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        obj.insert(
            "orbitProject".to_owned(),
            Value::String(orbit_project.to_owned()),
        );
    }
    if let Some(icon) = panel
        .icon
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        obj.insert("icon".to_owned(), Value::String(icon.to_owned()));
    }
    obj.insert("needsProject".to_owned(), Value::Bool(panel.needs_project));
    if !panel.platforms.is_empty() {
        let mut deduped = Vec::new();
        for p in &panel.platforms {
            if !deduped.contains(p) {
                deduped.push(*p);
            }
        }
        obj.insert(
            "platforms".to_owned(),
            Value::Array(
                deduped
                    .into_iter()
                    .map(|p| {
                        Value::String(match p {
                            OrbitPanelPlatform::Desktop => "desktop".to_owned(),
                            OrbitPanelPlatform::Mobile => "mobile".to_owned(),
                        })
                    })
                    .collect(),
            ),
        );
    }
    if !panel.capabilities.is_empty() {
        let mut deduped = Vec::new();
        for cap in &panel.capabilities {
            let trimmed = cap.trim();
            if !trimmed.is_empty() && !deduped.iter().any(|existing| existing == trimmed) {
                deduped.push(trimmed.to_owned());
            }
        }
        if !deduped.is_empty() {
            obj.insert(
                "capabilities".to_owned(),
                Value::Array(deduped.into_iter().map(Value::String).collect()),
            );
        }
    }
    if !panel.tools.is_empty() {
        let tools: Vec<Value> = panel
            .tools
            .iter()
            .filter_map(|tool| {
                let name = tool.name.trim();
                if name.is_empty() {
                    return None;
                }
                let mut t = serde_json::Map::new();
                t.insert("name".to_owned(), Value::String(name.to_owned()));
                let desc = tool.description.trim();
                if !desc.is_empty() {
                    t.insert("description".to_owned(), Value::String(desc.to_owned()));
                }
                if tool.input_schema.is_object() || tool.input_schema.is_array() {
                    t.insert("inputSchema".to_owned(), tool.input_schema.clone());
                }
                Some(Value::Object(t))
            })
            .collect();
        if !tools.is_empty() {
            obj.insert("tools".to_owned(), Value::Array(tools));
        }
    }
    Value::Object(obj)
}

fn decode_tool(value: &Value) -> Option<OrbitPanelTool> {
    let obj = value.as_object()?;
    let name = optional_text(obj.get("name"))?;
    let description = obj
        .get("description")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    let input_schema = obj
        .get("inputSchema")
        .or_else(|| obj.get("input_schema"))
        .cloned()
        .unwrap_or(Value::Null);

    Some(OrbitPanelTool {
        name,
        description,
        input_schema,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;

    use super::*;
    use crate::gateway::{BoxFuture, GatewayMethod, GatewayResponse};

    struct MockGateway {
        handler:
            Mutex<Box<dyn FnMut(GatewayRequest) -> Result<GatewayResponse, GatewayError> + Send>>,
    }

    impl MockGateway {
        fn new(
            f: impl FnMut(GatewayRequest) -> Result<GatewayResponse, GatewayError> + Send + 'static,
        ) -> Arc<Self> {
            Arc::new(Self {
                handler: Mutex::new(Box::new(f)),
            })
        }
    }

    impl GatewayTransport for MockGateway {
        fn send(
            &self,
            request: GatewayRequest,
        ) -> BoxFuture<'_, Result<GatewayResponse, GatewayError>> {
            let res = (self.handler.lock().expect("mock gateway lock poisoned"))(request);
            Box::pin(async move { res })
        }
    }

    #[tokio::test]
    async fn lists_panels_from_conn_panels_endpoint() {
        let body = json!({
            "panels": [
                {
                    "id": "orbit",
                    "name": "Orbit",
                    "icon": "server",
                    "url": "https://orbit.test",
                    "needsProject": false,
                    "tools": [
                        {
                            "name": "orbit_navigate",
                            "description": "Navigate to a route inside Orbit",
                            "inputSchema": {
                                "type": "object",
                                "properties": { "path": { "type": "string" } },
                                "required": ["path"]
                            }
                        }
                    ]
                },
                {
                    "id": "horizon",
                    "name": "Horizon",
                    "icon": "activity",
                    "url": "https://horizon.orbit",
                    "needs_project": true,
                    "tools": []
                }
            ]
        })
        .to_string();

        let transport = MockGateway::new(move |req| {
            assert_eq!(req.method, GatewayMethod::Get);
            assert!(!req.root, "panels endpoint lives under /api/v1/conn");
            assert_eq!(req.path, "/panels");
            assert!(req.query.is_empty());
            Ok(GatewayResponse {
                status: 200,
                body: body.clone(),
            })
        });

        let client = OrbitPanelsClient::new(transport);
        let panels = client.list_panels().await.expect("list_panels");
        assert_eq!(panels.len(), 2);

        assert_eq!(panels[0].id, "orbit");
        assert_eq!(panels[0].name, "Orbit");
        assert_eq!(panels[0].icon.as_deref(), Some("server"));
        assert_eq!(panels[0].url, "https://orbit.test");
        assert!(!panels[0].needs_project);
        assert_eq!(panels[0].tools.len(), 1);
        assert_eq!(panels[0].tools[0].name, "orbit_navigate");
        assert_eq!(
            panels[0].tools[0].description,
            "Navigate to a route inside Orbit"
        );
        assert_eq!(panels[0].tools[0].input_schema["type"], "object");

        assert_eq!(panels[1].id, "horizon");
        assert!(panels[1].needs_project);
        assert!(panels[1].tools.is_empty());
    }

    #[tokio::test]
    async fn treats_404_and_501_as_empty_list_for_older_gateways() {
        for status in [404, 501] {
            let transport = MockGateway::new(move |_| {
                Ok(GatewayResponse {
                    status,
                    body: json!({
                        "error": { "code": "http.not_found", "message": "Route not found." }
                    })
                    .to_string(),
                })
            });
            let client = OrbitPanelsClient::new(transport);
            let panels = client
                .list_panels()
                .await
                .expect("404/501 should degrade cleanly to empty list");
            assert!(panels.is_empty(), "status {status} should return empty vec");
        }
    }

    #[tokio::test]
    async fn skips_malformed_rows_and_accepts_data_envelopes() {
        let body = json!({
            "data": {
                "panels": [
                    { "id": "valid", "name": "Valid", "url": "https://valid.orbit" },
                    { "id": "", "name": "Blank ID", "url": "https://a.orbit" },
                    { "id": "missing-url", "name": "No URL" },
                    { "id": "missing-name", "url": "https://b.orbit" }
                ]
            }
        })
        .to_string();

        let transport = MockGateway::new(move |_| {
            Ok(GatewayResponse {
                status: 200,
                body: body.clone(),
            })
        });
        let panels = OrbitPanelsClient::new(transport)
            .list_panels()
            .await
            .expect("list_panels");
        assert_eq!(panels.len(), 1);
        assert_eq!(panels[0].id, "valid");
        assert_eq!(panels[0].url, "https://valid.orbit");
        assert_eq!(panels[0].icon, None);
        assert!(!panels[0].needs_project);
    }

    #[tokio::test]
    async fn reports_gateway_invalid_and_transport_errors() {
        let err_transport = MockGateway::new(|_| {
            Ok(GatewayResponse {
                status: 403,
                body: json!({
                    "error": { "code": "peer.identity_unknown", "message": "Not an Orbit Node." }
                })
                .to_string(),
            })
        });
        let err = OrbitPanelsClient::new(err_transport)
            .list_panels()
            .await
            .expect_err("expected gateway error");
        assert_eq!(
            err,
            ProfileError::Gateway {
                code: "peer.identity_unknown".to_owned(),
                message: "Not an Orbit Node.".to_owned(),
                status: 403,
            }
        );

        let bad_body = MockGateway::new(|_| {
            Ok(GatewayResponse {
                status: 200,
                body: json!({ "unexpected": true }).to_string(),
            })
        });
        let err = OrbitPanelsClient::new(bad_body)
            .list_panels()
            .await
            .expect_err("expected invalid response");
        assert_eq!(
            err,
            ProfileError::InvalidResponse {
                path: "/panels".to_owned()
            }
        );

        let down = MockGateway::new(|_| Err(GatewayError::Timeout));
        let err = OrbitPanelsClient::new(down)
            .list_panels()
            .await
            .expect_err("expected unreachable");
        assert!(matches!(err, ProfileError::Unreachable(_)));
    }
}
