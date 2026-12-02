//! Concrete feature services and `conn-mcp` port wiring.
//!
//! `Deps` and `EngineHooks` hold [`ServerFeatures`] with the concrete services so RPC methods,
//! HTTP routes and engine cleanup hooks can call their full surfaces, while `/mcp` receives
//! trait-object ports through [`ServerFeatures::to_mcp`].

use std::sync::Arc;

use conn_mcp::{AnnotationsPort, PanelsPort, ScheduledTasksPort, SecretsPort, TestLoginsPort};

/// The concrete feature services built once in `serve::feature_services` and shared by
/// `Deps`, `EngineHooks` and `/mcp`.
#[derive(Clone, Debug, Default)]
pub struct ServerFeatures {
    /// The browser: preview tabs and the HTML preview.
    pub preview: Option<conn_preview::tabs::Preview>,
    /// Device hosts; without them the device methods and tools answer that device access is off.
    pub devices: Option<conn_devices::Devices>,
    /// Scheduled tasks; without it the scheduled task methods and tools are not served.
    pub scheduled_tasks: Option<crate::services::scheduled::ScheduledTasks>,
    /// Annotations; without it the annotation methods and tools are not served.
    pub annotations: Option<crate::services::annotations::Annotations>,
    /// Shared by `secrets.answerRequest` and the agent secret tools.
    pub secrets: Option<crate::services::secrets::SecretRequests>,
    pub test_logins: Option<crate::services::test_logins::TestLogins>,
    /// Shared by `panels.requests`, `panels.respond` and the agent panel tools.
    pub panels: Option<crate::services::panels::PanelBroker>,
    /// Each thread call's compact result, for ACP agents that drop it (`McpProviderSessions`).
    pub tool_results: Option<conn_provider::McpToolResults>,
}

impl ServerFeatures {
    /// Adapts these services to the decoupled [`conn_mcp::Features`] ports.
    pub fn to_mcp(&self) -> conn_mcp::Features {
        conn_mcp::Features {
            preview: self.preview.clone(),
            devices: self.devices.clone(),
            scheduled_tasks: self
                .scheduled_tasks
                .clone()
                .map(|tasks| Arc::new(tasks) as Arc<dyn ScheduledTasksPort>),
            annotations: self
                .annotations
                .clone()
                .map(|store| Arc::new(store) as Arc<dyn AnnotationsPort>),
            secrets: self
                .secrets
                .clone()
                .map(|store| Arc::new(store) as Arc<dyn SecretsPort>),
            test_logins: self
                .test_logins
                .clone()
                .map(|store| Arc::new(store) as Arc<dyn TestLoginsPort>),
            panels: self
                .panels
                .clone()
                .map(|broker| Arc::new(broker) as Arc<dyn PanelsPort>),
            tool_results: self.tool_results.clone(),
        }
    }
}
