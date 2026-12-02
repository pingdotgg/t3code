//! `conn-server environment link-orbit`: links this environment to a peer Orbit lists.

use laravel::console::{Console, clap};

use crate::{
    console::{GlobalStateDirArgs, parse_access_arg},
    orbit_link,
};

/// Manage linked environments.
#[derive(Debug, clap::Parser)]
#[command(name = "environment")]
pub struct EnvironmentCommand {
    #[command(flatten)]
    pub state: GlobalStateDirArgs,
    #[command(subcommand)]
    pub action: EnvironmentAction,
}

#[derive(Debug, clap::Subcommand)]
pub enum EnvironmentAction {
    /// Link this server to an environment listed by the Orbit Gateway.
    #[command(name = "link-orbit")]
    LinkOrbit {
        /// Gateway environment id to link with.
        environment_id: String,
        /// Access ceiling for the linked environment.
        #[arg(long = "access", default_value = "approval-required", value_parser = parse_access_arg)]
        access: String,
        /// Orbit Gateway base URL.
        #[arg(long = "gateway-url", default_value = orbit_link::DEFAULT_GATEWAY_URL)]
        gateway_url: String,
    },
}

#[laravel::console::command]
impl EnvironmentCommand {
    async fn handle(self, console: &mut Console) -> laravel::Result<u8> {
        let state_dir = self.state.resolve().map_err(laravel::Error::msg)?;
        match self.action {
            EnvironmentAction::LinkOrbit {
                environment_id,
                access,
                gateway_url,
            } => {
                match orbit_link::link_from_state_dir(
                    &state_dir,
                    &environment_id,
                    &access,
                    &gateway_url,
                )
                .await
                {
                    Ok(link) => {
                        crate::thread_push::remember_gateway(&state_dir, &gateway_url);
                        console.line(format!(
                            "Linked {} ({}) with {} access, until {}.",
                            link["label"].as_str().unwrap_or_default(),
                            link["environmentId"].as_str().unwrap_or_default(),
                            link["access"].as_str().unwrap_or_default(),
                            link["expiresAt"].as_str().unwrap_or_default(),
                        ));
                        Ok(0)
                    }
                    Err(error) => {
                        // Scripts branch on the code, so it leads the message on stderr.
                        console.error(format!("{}: {}", error.code, error.message));
                        Ok(1)
                    }
                }
            }
        }
    }
}
