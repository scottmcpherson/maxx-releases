use maxx_core::contract::*;
use maxx_core::handoff::ConversationItem;
use maxx_core::persist::ProviderProfile;
use maxx_lib::engine::runtime::Runtime;
use maxx_lib::engine::TurnRequest;
use uuid::Uuid;

fn fake_omp_profile() -> ProviderProfile {
    let script = format!(
        "{}/tests/fixtures/fake_omp_acp.py",
        env!("CARGO_MANIFEST_DIR")
    );
    let _ = std::process::Command::new("chmod")
        .args(["+x", &script])
        .status();
    let mut profile = ProviderProfile::default_for(ChatProvider::Omp);
    profile.executable_path = Some(script);
    profile
}

async fn collect_turn(
    runtime: &Runtime,
    request: TurnRequest,
) -> Vec<maxx_core::contract::ProviderRuntimeEvent> {
    let turn_id = request.turn_id;
    let mut events = runtime.events_for(Uuid::nil(), request).await;
    let mut collected = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        match tokio::time::timeout_at(deadline, events.recv()).await {
            Ok(Some(event)) => {
                let terminal = event.kind.is(RuntimeEventKind::TURN_TERMINAL);
                collected.push(event);
                if terminal {
                    break;
                }
            }
            Ok(None) => break,
            Err(_) => panic!("fake OMP turn timed out; events so far: {collected:?}"),
        }
    }
    runtime.finish_turn(turn_id).await;
    collected
}

#[tokio::test]
async fn fake_omp_turn_configures_model_and_thinking_before_prompting() {
    let runtime = Runtime::without_browser();
    let profile = fake_omp_profile();
    let request = TurnRequest {
        turn_id: Uuid::new_v4(),
        thread_id: Uuid::new_v4(),
        provider_instance_id: profile.id,
        provider: ChatProvider::Omp,
        model: "sparky/qwen".into(),
        effort: Some("off".into()),
        speed: None,
        agent_instructions: None,
        initial_history: Vec::new(),
        prompt: "Confirm configuration".into(),
        attachments: Vec::new(),
        working_directory: std::env::temp_dir().to_string_lossy().to_string(),
        session_id: None,
        ephemeral: false,
        unattended: false,
        auto_approve_tools: false,
        agent_id: None,
        host_tools: Vec::new(),
        profile,
    };

    let collected = collect_turn(&runtime, request).await;
    runtime.shutdown().await;

    assert!(collected.iter().any(|event| {
        event.kind.is(RuntimeEventKind::SESSION_BINDING)
            && event.payload.session_binding.as_deref() == Some("fake-omp-session-1")
    }));
    let text = collected
        .iter()
        .filter(|event| event.kind.is(RuntimeEventKind::ASSISTANT_TEXT_DELTA))
        .filter_map(|event| event.payload.text.as_deref())
        .collect::<String>();
    assert_eq!(text, "OMP configured");
    let terminals = collected
        .iter()
        .filter(|event| event.kind.is(RuntimeEventKind::TURN_TERMINAL))
        .collect::<Vec<_>>();
    assert_eq!(terminals.len(), 1, "events: {collected:?}");
    assert_eq!(
        terminals[0].payload.terminal_state,
        Some(ProviderTurnTerminalState::Completed)
    );
}

#[tokio::test]
async fn fake_omp_default_restores_the_model_thinking_default() {
    let runtime = Runtime::without_browser();
    let mut profile = fake_omp_profile();
    profile
        .environment
        .insert("FAKE_OMP_EXPECT_THINKING_SEQUENCE".into(), "off,low".into());
    let thread_id = Uuid::new_v4();
    let mut request = TurnRequest {
        turn_id: Uuid::new_v4(),
        thread_id,
        provider_instance_id: profile.id,
        provider: ChatProvider::Omp,
        model: "sparky/qwen".into(),
        effort: Some("off".into()),
        speed: None,
        agent_instructions: None,
        initial_history: Vec::new(),
        prompt: "Use explicit thinking".into(),
        attachments: Vec::new(),
        working_directory: std::env::temp_dir().to_string_lossy().to_string(),
        session_id: None,
        ephemeral: false,
        unattended: false,
        auto_approve_tools: false,
        agent_id: None,
        host_tools: Vec::new(),
        profile: profile.clone(),
    };

    let first = collect_turn(&runtime, request.clone()).await;
    assert!(first.iter().any(|event| {
        event.kind.is(RuntimeEventKind::TURN_TERMINAL)
            && event.payload.terminal_state == Some(ProviderTurnTerminalState::Completed)
    }));

    request.turn_id = Uuid::new_v4();
    request.effort = None;
    request.prompt = "Restore default thinking".into();
    let second = collect_turn(&runtime, request).await;
    runtime.shutdown().await;

    assert!(
        second.iter().any(|event| {
            event.kind.is(RuntimeEventKind::TURN_TERMINAL)
                && event.payload.terminal_state == Some(ProviderTurnTerminalState::Completed)
        }),
        "events: {second:?}"
    );
    let text = second
        .iter()
        .filter(|event| event.kind.is(RuntimeEventKind::ASSISTANT_TEXT_DELTA))
        .filter_map(|event| event.payload.text.as_deref())
        .collect::<String>();
    assert_eq!(text, "OMP configured");
}

#[tokio::test]
async fn fake_omp_loads_structured_history_before_the_live_prompt() {
    let runtime = Runtime::without_browser();
    let mut profile = fake_omp_profile();
    let home = std::env::temp_dir().join(format!("maxx-omp-handoff-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&home).unwrap();
    profile.home_directory = Some(home.to_string_lossy().into_owned());
    profile
        .environment
        .insert("FAKE_OMP_EXPECT_IMPORTED_COMMAND".into(), "sleep 3".into());
    let call_id = "maxx-call-1".to_string();
    let request = TurnRequest {
        turn_id: Uuid::new_v4(),
        thread_id: Uuid::new_v4(),
        provider_instance_id: profile.id,
        provider: ChatProvider::Omp,
        model: "sparky/qwen".into(),
        effort: Some("off".into()),
        speed: None,
        agent_instructions: None,
        initial_history: vec![
            ConversationItem::ToolCall {
                id: call_id.clone(),
                name: "bash".into(),
                arguments: serde_json::json!({"command": "sleep 3"}),
                created_at: AppleDate(1.0),
            },
            ConversationItem::ToolResult {
                id: "maxx-result-1".into(),
                call_id,
                name: "bash".into(),
                output: "finished".into(),
                is_error: false,
                created_at: AppleDate(2.0),
            },
        ],
        prompt: "LIVE PROMPT".into(),
        attachments: Vec::new(),
        working_directory: std::env::temp_dir().to_string_lossy().to_string(),
        session_id: None,
        ephemeral: false,
        unattended: false,
        auto_approve_tools: false,
        agent_id: None,
        host_tools: Vec::new(),
        profile,
    };

    let collected = collect_turn(&runtime, request).await;
    runtime.shutdown().await;
    assert!(
        collected.iter().any(|event| {
            event.kind.is(RuntimeEventKind::TURN_TERMINAL)
                && event.payload.terminal_state == Some(ProviderTurnTerminalState::Completed)
        }),
        "events: {collected:?}"
    );
    std::fs::remove_dir_all(home).ok();
}
