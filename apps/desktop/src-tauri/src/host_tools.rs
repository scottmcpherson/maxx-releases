//! Scoped host capabilities injected into provider-native sessions.
//!
//! Provider adapters receive the same neutral description regardless of the
//! harness.  The adapter is responsible only for translating that description
//! into its native MCP configuration; the endpoint and credential remain
//! ephemeral and are never persisted in a turn request or workspace.

use std::fmt;

pub const MAXX_COMPUTER_POLICY: &str = "maxx_computer is Maxx's native desktop-control surface. Use it for macOS applications and system UI, and use maxx_browser instead for websites. Observe the current desktop before acting and verify the resulting state after each action.";
pub const MAXX_AGENT_COORDINATION_POLICY: &str = "maxx_agents is Maxx's saved-Agent delegation surface. When the user explicitly asks this coordinator to delegate to or communicate with a saved @Agent, use maxx_agents: list the saved Agents, start the selected Agent with the exact task you decide to pass, repeat bounded waits until it is terminal, independently verify its work, and send concrete follow-up fixes when needed. Do not load the `maxx-agent` skill or use the `maxx-agent` CLI or Maxx Control API for this request; those manage visible terminal tabs and are a different feature. A bare @mention identifies an Agent but does not by itself authorize delegation.";

pub fn computer_policy(host_tools: &[std::sync::Arc<HostToolAccess>]) -> Option<&'static str> {
    host_tools
        .iter()
        .any(|tool| tool.name == "maxx_computer")
        .then_some(MAXX_COMPUTER_POLICY)
}

pub fn agent_coordination_policy(
    host_tools: &[std::sync::Arc<HostToolAccess>],
) -> Option<&'static str> {
    host_tools
        .iter()
        .any(|tool| tool.name == "maxx_agents")
        .then_some(MAXX_AGENT_COORDINATION_POLICY)
}

/// One authenticated, Maxx-owned MCP server available to a provider session.
#[derive(Clone, PartialEq, Eq)]
pub struct HostToolAccess {
    pub name: String,
    pub endpoint: String,
    pub bearer_token: String,
}

impl HostToolAccess {
    pub fn new(
        name: impl Into<String>,
        endpoint: impl Into<String>,
        bearer_token: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            endpoint: endpoint.into(),
            bearer_token: bearer_token.into(),
        }
    }

    /// Environment variable used by provider-native configuration files.
    /// Keep the existing browser variable stable while giving every other
    /// host tool a deterministic, collision-free variable.
    pub fn token_environment_variable(&self) -> String {
        if self.name == "maxx_browser" {
            return "MAXX_BROWSER_TOKEN".into();
        }
        let suffix = self
            .name
            .strip_prefix("maxx_")
            .unwrap_or(self.name.as_str())
            .chars()
            .map(|character| {
                if character.is_ascii_alphanumeric() {
                    character.to_ascii_uppercase()
                } else {
                    '_'
                }
            })
            .collect::<String>();
        format!("MAXX_{}_TOKEN", suffix.trim_matches('_'))
    }
}

impl fmt::Debug for HostToolAccess {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HostToolAccess")
            .field("name", &self.name)
            .field("endpoint", &self.endpoint)
            .field("bearer_token", &"[REDACTED]")
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_environment_names_are_stable_and_debug_redacts_credentials() {
        let browser = HostToolAccess::new("maxx_browser", "http://127.0.0.1/mcp", "secret");
        assert_eq!(browser.token_environment_variable(), "MAXX_BROWSER_TOKEN");
        let automation = HostToolAccess::new(
            "maxx_automations",
            "http://127.0.0.1:43124/mcp",
            "automation-secret",
        );
        assert_eq!(
            automation.token_environment_variable(),
            "MAXX_AUTOMATIONS_TOKEN"
        );
        assert!(!format!("{automation:?}").contains("automation-secret"));
    }

    #[test]
    fn saved_agent_policy_disambiguates_terminal_tab_control() {
        let agents = vec![std::sync::Arc::new(HostToolAccess::new(
            "maxx_agents",
            "http://127.0.0.1:43125/mcp",
            "agent-secret",
        ))];
        let policy = agent_coordination_policy(&agents).unwrap();
        assert!(policy.contains("exact task you decide to pass"));
        assert!(policy.contains("Do not load the `maxx-agent` skill"));
        assert!(agent_coordination_policy(&[]).is_none());
    }
}
