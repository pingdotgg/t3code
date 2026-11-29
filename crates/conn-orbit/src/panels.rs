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

/// Descriptor for one dynamic web panel advertised by Orbit Gateway (`GET /api/v1/conn/panels`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrbitPanelDescriptor {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub icon: Option<String>,
    pub url: String,
    #[serde(default, alias = "needs_project")]
    pub needs_project: bool,
    #[serde(default)]
    pub tools: Vec<OrbitPanelTool>,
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

fn decode_panel(value: &Value) -> Option<OrbitPanelDescriptor> {
    let obj = value.as_object()?;
    let id = optional_text(obj.get("id"))?;
    let name = optional_text(obj.get("name"))?;
    let url = optional_text(obj.get("url"))?;
    let icon = optional_text(obj.get("icon"));
    let needs_project = obj
        .get("needsProject")
        .or_else(|| obj.get("needs_project"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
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
        needs_project,
        tools,
    })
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
