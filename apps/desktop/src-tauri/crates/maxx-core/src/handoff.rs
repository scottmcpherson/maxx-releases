//! Provider-neutral structured history for native cross-harness handoff.
//!
//! This module produces data, not prose. Adapters project these records into
//! the destination harness's native history and never into a prompt.

use crate::contract::{AppleDate, ProviderRuntimeEvent, RuntimeEventKind, RuntimeItemState};
use crate::persist::{ChatAttachment, ChatMessage, ChatRole};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ConversationItem {
    Message {
        id: String,
        role: ConversationRole,
        content: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ChatAttachment>,
        #[serde(rename = "createdAt")]
        created_at: AppleDate,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: Value,
        #[serde(rename = "createdAt")]
        created_at: AppleDate,
    },
    ToolResult {
        id: String,
        #[serde(rename = "callID")]
        call_id: String,
        name: String,
        output: String,
        #[serde(rename = "isError")]
        is_error: bool,
        #[serde(rename = "createdAt")]
        created_at: AppleDate,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConversationRole {
    User,
    Assistant,
}

/// Build a canonical history from Maxx's durable transcript and runtime event
/// ledger. System rows are application annotations and never cross providers.
/// Only terminal operations are included, as matched call/result pairs.
pub fn build_history(
    messages: &[ChatMessage],
    runtime_events: &[ProviderRuntimeEvent],
) -> Vec<ConversationItem> {
    let mut ordered: Vec<(AppleDate, i64, ConversationItem)> = messages
        .iter()
        .filter_map(|message| {
            let role = match message.role {
                ChatRole::User => ConversationRole::User,
                ChatRole::Assistant => ConversationRole::Assistant,
                ChatRole::System => return None,
            };
            (!message.content.trim().is_empty() || !message.attachments.is_empty()).then(|| {
                (
                    message.created_at,
                    0,
                    ConversationItem::Message {
                        id: message.id.to_string(),
                        role,
                        content: message.content.clone(),
                        attachments: message.attachments.clone(),
                        created_at: message.created_at,
                    },
                )
            })
        })
        .collect();

    let mut latest: HashMap<String, &ProviderRuntimeEvent> = HashMap::new();
    for event in runtime_events.iter().filter(|event| {
        event.kind.is(RuntimeEventKind::COMMAND) || event.kind.is(RuntimeEventKind::TOOL)
    }) {
        let key = event
            .item_id
            .or(event.request_id)
            .unwrap_or(event.id)
            .to_string();
        if latest
            .get(&key)
            .is_none_or(|current| event.sequence >= current.sequence)
        {
            latest.insert(key, event);
        }
    }

    for (key, event) in latest {
        let state = event
            .payload
            .tool
            .as_ref()
            .map(|tool| tool.state)
            .or(event.payload.state);
        let Some(state) = state.filter(|state| {
            matches!(
                state,
                RuntimeItemState::Completed | RuntimeItemState::Cancelled | RuntimeItemState::Failed
            )
        }) else {
            continue;
        };

        let (name, arguments, output, explicit_error) = if event.kind.is(RuntimeEventKind::COMMAND) {
            let mut arguments = serde_json::Map::new();
            arguments.insert(
                "command".into(),
                Value::String(event.payload.command.clone().unwrap_or_default()),
            );
            if let Some(cwd) = &event.payload.working_directory {
                arguments.insert("cwd".into(), Value::String(cwd.clone()));
            }
            (
                "bash".to_string(),
                Value::Object(arguments),
                event.payload.output.clone().unwrap_or_default(),
                event.payload.exit_code.is_some_and(|code| code != 0),
            )
        } else {
            let Some(tool) = event.payload.tool.as_ref() else {
                continue;
            };
            let arguments = tool
                .input
                .as_deref()
                .and_then(|input| serde_json::from_str(input).ok())
                .unwrap_or_else(|| json!({"input": tool.input.clone().unwrap_or_default()}));
            (
                tool.name.clone(),
                arguments,
                tool.output.clone().unwrap_or_default(),
                false,
            )
        };
        let call_id = format!("maxx-{key}");
        ordered.push((
            event.occurred_at,
            event.sequence.saturating_mul(2),
            ConversationItem::ToolCall {
                id: call_id.clone(),
                name: name.clone(),
                arguments,
                created_at: event.occurred_at,
            },
        ));
        ordered.push((
            event.occurred_at,
            event.sequence.saturating_mul(2).saturating_add(1),
            ConversationItem::ToolResult {
                id: format!("{call_id}-result"),
                call_id,
                name,
                output,
                is_error: explicit_error || state != RuntimeItemState::Completed,
                created_at: event.occurred_at,
            },
        ));
    }

    ordered.sort_by(|left, right| {
        left.0
            .total_cmp(&right.0)
            .then_with(|| left.1.cmp(&right.1))
    });
    ordered.into_iter().map(|(_, _, item)| item).collect()
}

/// A provider switch needs an import only after a real assistant response or
/// completed operation. A lone unanswered user request is not replayed.
pub fn has_transferable_history(items: &[ConversationItem]) -> bool {
    items.iter().any(|item| {
        matches!(
            item,
            ConversationItem::Message {
                role: ConversationRole::Assistant,
                ..
            } | ConversationItem::ToolResult { .. }
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{RuntimeEventPayload, CURRENT_EVENT_SCHEMA_VERSION};
    use uuid::Uuid;

    #[test]
    fn completed_command_is_a_matched_call_and_result() {
        let event = ProviderRuntimeEvent {
            schema_version: CURRENT_EVENT_SCHEMA_VERSION,
            id: Uuid::new_v4(),
            provider_instance_id: Uuid::new_v4(),
            thread_id: Uuid::new_v4(),
            turn_id: Uuid::new_v4(),
            item_id: Some(Uuid::new_v4()),
            request_id: None,
            sequence: 4,
            occurred_at: AppleDate::now(),
            kind: RuntimeEventKind::command(),
            payload: RuntimeEventPayload {
                state: Some(RuntimeItemState::Completed),
                command: Some("sleep 5".into()),
                output: Some("done".into()),
                exit_code: Some(0),
                ..Default::default()
            },
            native_reference: None,
        };
        let items = build_history(&[], &[event]);
        let ConversationItem::ToolCall { id, .. } = &items[0] else {
            panic!("first item must be a call")
        };
        let ConversationItem::ToolResult { call_id, .. } = &items[1] else {
            panic!("second item must be a result")
        };
        assert_eq!(id, call_id);
    }
}
