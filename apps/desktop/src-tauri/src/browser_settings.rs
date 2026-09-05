use crate::state::AppState;
use maxx_core::BrowserSettings;
use std::sync::Arc;

pub async fn update_browser_settings(
    state: Arc<AppState>,
    settings: BrowserSettings,
) -> Result<BrowserSettings, String> {
    state.browser.configure_agent_access(settings.enabled).await;
    {
        let mut workspace = state.workspace.lock().await;
        workspace.browser = settings.clone();
    }
    state.save().await?;
    state.runtime.reload_host_tools().await;
    state.terminals.shutdown().await;
    Ok(settings)
}
