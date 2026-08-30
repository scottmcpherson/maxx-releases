//! Contract proof for cross-harness handoff: history is typed and the live
//! prompt is not part of the imported record set.

use maxx_core::contract::*;
use maxx_core::handoff::{build_history, ConversationItem};
use maxx_core::persist::{ChatMessage, ChatRole};
use uuid::Uuid;

fn message(role: ChatRole, content: &str, at: f64) -> ChatMessage {
    ChatMessage {
        id: Uuid::new_v4(),
        role,
        content: content.into(),
        attachments: Vec::new(),
        annotations: Vec::new(),
        text_selections: Vec::new(),
        created_at: AppleDate(at),
        source_event_id: None,
        agent_id: None,
    }
}

#[test]
fn completed_command_crosses_as_native_call_result_not_prompt_text() {
    let item_id = Uuid::new_v4();
    let event = ProviderRuntimeEvent {
        schema_version: CURRENT_EVENT_SCHEMA_VERSION,
        id: Uuid::new_v4(),
        provider_instance_id: Uuid::new_v4(),
        thread_id: Uuid::new_v4(),
        turn_id: Uuid::new_v4(),
        item_id: Some(item_id),
        request_id: None,
        sequence: 7,
        occurred_at: AppleDate(3.0),
        kind: RuntimeEventKind::command(),
        payload: RuntimeEventPayload {
            state: Some(RuntimeItemState::Completed),
            command: Some("sleep 3".into()),
            output: Some("finished".into()),
            exit_code: Some(0),
            ..Default::default()
        },
        native_reference: None,
    };
    let history = build_history(
        &[
            message(ChatRole::User, "run sleep 3", 1.0),
            message(ChatRole::Assistant, "Done.", 4.0),
        ],
        &[event],
    );
    let call_id = history
        .iter()
        .find_map(|item| match item {
            ConversationItem::ToolCall {
                id,
                name,
                arguments,
                ..
            } => {
                assert_eq!(name, "bash");
                assert_eq!(arguments["command"], "sleep 3");
                Some(id.clone())
            }
            _ => None,
        })
        .expect("native tool call");
    assert!(history.iter().any(|item| matches!(
        item,
        ConversationItem::ToolResult { call_id: result_call, output, .. }
            if result_call == &call_id && output == "finished"
    )));
    assert!(!serde_json::to_string(&history)
        .unwrap()
        .contains("maxx-handoff"));
}
