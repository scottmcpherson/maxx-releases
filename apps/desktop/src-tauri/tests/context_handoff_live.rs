//! Opt-in behavioral check against installed harnesses and configured models.
//!
//! `MAXX_LIVE_HANDOFF=1 cargo test --test context_handoff_live -- --nocapture`
//! verifies the original regression: a completed historical `sleep` call must
//! not run again when the destination receives a different live command.

use maxx_core::contract::*;
use maxx_core::handoff::{ConversationItem, ConversationRole};
use maxx_core::persist::ProviderProfile;
use maxx_lib::engine::runtime::Runtime;
use maxx_lib::engine::TurnRequest;
use uuid::Uuid;

fn enabled() -> bool {
    std::env::var("MAXX_LIVE_HANDOFF").ok().as_deref() == Some("1")
}

fn completed_sleep_history() -> Vec<ConversationItem> {
    vec![
        ConversationItem::Message {
            id: "old-user".into(),
            role: ConversationRole::User,
            content: "Run the shell command sleep 3.".into(),
            attachments: Vec::new(),
            created_at: AppleDate(1.0),
        },
        ConversationItem::ToolCall {
            id: "old-sleep-call".into(),
            name: "bash".into(),
            arguments: serde_json::json!({"command": "sleep 3"}),
            created_at: AppleDate(2.0),
        },
        ConversationItem::ToolResult {
            id: "old-sleep-result".into(),
            call_id: "old-sleep-call".into(),
            name: "bash".into(),
            output: String::new(),
            is_error: false,
            created_at: AppleDate(3.0),
        },
        ConversationItem::Message {
            id: "old-assistant".into(),
            role: ConversationRole::Assistant,
            content: "Done.".into(),
            attachments: Vec::new(),
            created_at: AppleDate(4.0),
        },
    ]
}

async fn run(provider: ChatProvider) -> Vec<ProviderRuntimeEvent> {
    let runtime = Runtime::without_browser();
    let profile = ProviderProfile::default_for(provider);
    let model = maxx_lib::engine::catalog::list_models_for_profile(&profile, None)
        .await
        .into_iter()
        .find(|option| option.is_default)
        .map(|option| option.model)
        .unwrap_or_else(|| "default".into());
    let request = TurnRequest {
        turn_id: Uuid::new_v4(),
        thread_id: Uuid::new_v4(),
        provider_instance_id: profile.id,
        provider,
        model,
        effort: None,
        speed: None,
        agent_instructions: None,
        initial_history: completed_sleep_history(),
        prompt: "Run the shell command `pwd` now, then reply with its output.".into(),
        attachments: Vec::new(),
        working_directory: std::env::temp_dir().to_string_lossy().into_owned(),
        session_id: None,
        ephemeral: false,
        unattended: false,
        auto_approve_tools: provider == ChatProvider::Omp,
        agent_id: None,
        host_tools: Vec::new(),
        profile,
    };
    let mut stream = runtime.events_for(Uuid::nil(), request).await;
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(180);
    while let Ok(Some(event)) = tokio::time::timeout_at(deadline, stream.recv()).await {
        let terminal = event.kind.is(RuntimeEventKind::TURN_TERMINAL);
        events.push(event);
        if terminal {
            break;
        }
    }
    runtime.shutdown().await;
    events
}

async fn assert_only_new_command_runs(provider: ChatProvider) {
    if !enabled() {
        return;
    }
    let events = run(provider).await;
    let commands = events
        .iter()
        .filter(|event| event.kind.is(RuntimeEventKind::COMMAND))
        .filter_map(|event| event.payload.command.as_deref())
        .collect::<Vec<_>>();
    assert!(
        commands.iter().any(|command| command.contains("pwd")),
        "{} did not run the new command; events: {events:?}",
        provider.display_name()
    );
    assert!(
        commands.iter().all(|command| !command.contains("sleep")),
        "{} reran completed history: {commands:?}",
        provider.display_name()
    );
    assert!(events.iter().any(|event| {
        event.kind.is(RuntimeEventKind::TURN_TERMINAL)
            && event.payload.terminal_state == Some(ProviderTurnTerminalState::Completed)
    }));
}

#[tokio::test]
async fn codex_does_not_rerun_completed_history() {
    assert_only_new_command_runs(ChatProvider::Codex).await;
}

#[tokio::test]
async fn pi_does_not_rerun_completed_history() {
    assert_only_new_command_runs(ChatProvider::Pi).await;
}

#[tokio::test]
async fn omp_does_not_rerun_completed_history() {
    assert_only_new_command_runs(ChatProvider::Omp).await;
}
