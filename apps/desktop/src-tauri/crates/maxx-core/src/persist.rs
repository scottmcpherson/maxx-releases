//! Port of `ChatModels.swift`, `ProviderProfiles.swift` (data model) and
//! `WorkspacePersistence.swift`: the `workspace.json` document, schema
//! migration, retention compaction, and interrupted-turn recovery.

use crate::contract::*;
use crate::handoff::ConversationItem;
use crate::error::CoreError;
use crate::order;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const CURRENT_WORKSPACE_SCHEMA_VERSION: i64 = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    User,
    Assistant,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatAttachment {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    pub path: String,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BrowserAnnotationRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BrowserAnnotationContext {
    pub id: String,
    #[serde(rename = "tabId")]
    pub tab_id: String,
    pub url: String,
    pub selector: String,
    #[serde(rename = "tagName")]
    pub tag_name: String,
    pub role: Option<String>,
    pub name: String,
    pub text: String,
    pub instruction: String,
    #[serde(rename = "previewDataUrl")]
    pub preview_data_url: String,
    pub rect: BrowserAnnotationRect,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatMessage {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    pub role: ChatRole,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ChatAttachment>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub annotations: Vec<BrowserAnnotationContext>,
    #[serde(
        rename = "textSelections",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub text_selections: Vec<ChatTextSelection>,
    #[serde(rename = "createdAt")]
    pub created_at: AppleDate,
    #[serde(
        rename = "sourceEventID",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub source_event_id: Option<Uuid>,
    /// Agent that produced this message (assistant messages in agent threads).
    #[serde(rename = "agentID", skip_serializing_if = "Option::is_none", default)]
    pub agent_id: Option<Uuid>,
}

/// A user-selected excerpt from the parent transcript attached to a side-chat
/// prompt. The full parent transcript is supplied separately as context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatTextSelection {
    pub id: String,
    pub text: String,
}

/// A preconfigured agent: a named persona with pinned instructions and runtime.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentDefinition {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    pub name: String,
    /// Operator instructions injected into the provider prompt whenever the
    /// agent handles a turn.
    #[serde(default)]
    pub instructions: String,
    pub provider: ChatProvider,
    #[serde(default)]
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub speed: Option<String>,
    /// Avatar tint; the UI derives a gradient and pairs it with initials.
    #[serde(rename = "colorHex", default)]
    pub color_hex: String,
    /// Optional emoji that replaces the initials avatar.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub emoji: Option<String>,
    /// Absolute path of an imported avatar image in the workspace's
    /// agent-images store; emoji/initials render when unset.
    #[serde(rename = "imagePath", skip_serializing_if = "Option::is_none", default)]
    pub image_path: Option<String>,
    #[serde(rename = "createdAt", default)]
    pub created_at: AppleDate,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: AppleDate,
}

/// A Maxx-owned delegation from one coordinator chat to a saved Agent.
///
/// The child is a normal persisted `ChatThread`; this parent-owned record is
/// the durable control-plane link used by the coordinator MCP tools and the
/// Subagents UI. Runtime fields are snapshotted so follow-up turns keep using
/// the Agent configuration that was selected when the delegation began.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentDelegationStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
    NeedsAttention,
}

impl AgentDelegationStatus {
    pub fn is_terminal(self) -> bool {
        self != Self::Running
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentDelegation {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    #[serde(rename = "agentID")]
    pub agent_id: Uuid,
    #[serde(rename = "childThreadID")]
    pub child_thread_id: Uuid,
    pub task: String,
    pub status: AgentDelegationStatus,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub artifacts: Vec<crate::contract::RuntimeArtifact>,
    pub provider: ChatProvider,
    #[serde(rename = "providerInstanceID")]
    pub provider_instance_id: Uuid,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub speed: Option<String>,
    #[serde(rename = "agentName")]
    pub agent_name: String,
    /// Privileged instructions pinned for durable follow-up turns. This field
    /// remains in the local workspace document and is never returned by the
    /// Agent MCP tools or delegation update events.
    #[serde(rename = "agentInstructions", default)]
    pub agent_instructions: String,
    #[serde(
        rename = "terminalState",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub terminal_state: Option<ProviderTurnTerminalState>,
    #[serde(
        rename = "needsAttention",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub needs_attention: Option<String>,
    #[serde(default = "default_delegation_attempt")]
    pub attempt: u32,
    #[serde(
        rename = "parentTurnID",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub parent_turn_id: Option<Uuid>,
    #[serde(rename = "createdAt", default)]
    pub created_at: AppleDate,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: AppleDate,
}

fn default_delegation_attempt() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatSurface {
    Gui,
    Terminal,
}

impl Default for ChatSurface {
    fn default() -> Self {
        Self::Gui
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TerminalArchive {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    pub content: String,
    #[serde(rename = "startedAt", default)]
    pub started_at: AppleDate,
    #[serde(rename = "endedAt", default)]
    pub ended_at: AppleDate,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatThread {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    pub title: String,
    pub provider: ChatProvider,
    #[serde(rename = "providerInstanceID", default)]
    pub provider_instance_id: Option<Uuid>,
    pub model: String,
    /// Reasoning / effort / thinking level when the provider supports it.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effort: Option<String>,
    /// Speed tier when the provider exposes a separate speed control.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub speed: Option<String>,
    /// Which first-class conversation surface should own this thread.
    #[serde(default)]
    pub surface: ChatSurface,
    /// Thread-scoped working directory. Present only when the chat owns an
    /// isolated Git worktree; ordinary chats use their project's folder.
    #[serde(
        rename = "workingDirectory",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub working_directory: Option<String>,
    #[serde(
        rename = "providerSessionID",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub provider_session_id: Option<String>,
    #[serde(
        rename = "providerResumeCursor",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub provider_resume_cursor: Option<String>,
    #[serde(
        rename = "lastTurnID",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub last_turn_id: Option<Uuid>,
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
    #[serde(rename = "runtimeEvents", default)]
    pub runtime_events: Vec<ProviderRuntimeEvent>,
    #[serde(rename = "interactionRequests", default)]
    pub interaction_requests: Vec<RuntimeInteractionRecord>,
    /// Rendered terminal scrollback captured at terminal-to-GUI handoff.
    #[serde(rename = "terminalArchives", default)]
    pub terminal_archives: Vec<TerminalArchive>,
    /// Maxx-owned named-Agent runs delegated by this coordinator thread.
    #[serde(default)]
    pub delegations: Vec<AgentDelegation>,
    /// Set on side threads: the main thread this conversation branched from.
    #[serde(
        rename = "parentThreadID",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub parent_thread_id: Option<Uuid>,
    /// Set on side threads: the parent-thread message the branch hangs off.
    #[serde(
        rename = "anchorMessageID",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub anchor_message_id: Option<Uuid>,
    /// Agent that most recently handled (or is handling) a turn here.
    #[serde(rename = "agentID", skip_serializing_if = "Option::is_none", default)]
    pub agent_id: Option<Uuid>,
    /// Structured parent-thread history captured when the side thread was
    /// created; imported natively when an agent starts a provider session here.
    #[serde(rename = "contextHistory", default, skip_serializing_if = "Vec::is_empty")]
    pub context_history: Vec<ConversationItem>,
    /// Monotonic revision of the latest completion that warrants attention.
    #[serde(rename = "attentionRevision", default)]
    pub attention_revision: u64,
    /// Highest attention revision acknowledged by any paired personal device.
    #[serde(rename = "readRevision", default)]
    pub read_revision: u64,
    #[serde(rename = "createdAt", default)]
    pub created_at: AppleDate,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: AppleDate,
}

impl ChatThread {
    pub fn new(title: String, provider: ChatProvider, model: String) -> Self {
        let now = AppleDate::now();
        Self {
            id: Uuid::new_v4(),
            title,
            provider,
            provider_instance_id: Some(provider.default_instance_id()),
            model,
            effort: None,
            speed: None,
            surface: ChatSurface::Gui,
            working_directory: None,
            provider_session_id: None,
            provider_resume_cursor: None,
            last_turn_id: None,
            messages: Vec::new(),
            runtime_events: Vec::new(),
            interaction_requests: Vec::new(),
            terminal_archives: Vec::new(),
            delegations: Vec::new(),
            parent_thread_id: None,
            anchor_message_id: None,
            agent_id: None,
            context_history: Vec::new(),
            attention_revision: 0,
            read_revision: 0,
            created_at: now,
            updated_at: now,
        }
    }

    /// Effective instance ID, mirroring the Swift decoding fallback to the
    /// provider's default instance.
    pub fn instance_id(&self) -> Uuid {
        self.provider_instance_id
            .unwrap_or_else(|| self.provider.default_instance_id())
    }

    /// Clone the lightweight fields needed to render thread catalogs without
    /// transferring transcript content or provider audit history. The durable
    /// source remains untouched and can be requested separately by thread ID.
    pub fn catalog_entry(&self) -> Self {
        Self {
            id: self.id,
            title: self.title.clone(),
            provider: self.provider,
            provider_instance_id: self.provider_instance_id,
            model: self.model.clone(),
            effort: self.effort.clone(),
            speed: self.speed.clone(),
            surface: self.surface.clone(),
            working_directory: self.working_directory.clone(),
            provider_session_id: self.provider_session_id.clone(),
            provider_resume_cursor: self.provider_resume_cursor.clone(),
            last_turn_id: self.last_turn_id,
            messages: Vec::new(),
            runtime_events: Vec::new(),
            interaction_requests: self.interaction_requests.clone(),
            terminal_archives: Vec::new(),
            delegations: self.delegations.clone(),
            parent_thread_id: self.parent_thread_id,
            anchor_message_id: self.anchor_message_id,
            agent_id: self.agent_id,
            context_history: Vec::new(),
            attention_revision: self.attention_revision,
            read_revision: self.read_revision,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }

    pub fn record_attention(&mut self) -> u64 {
        self.attention_revision = self
            .attention_revision
            .max(self.read_revision)
            .saturating_add(1);
        self.attention_revision
    }

    pub fn mark_read_through(&mut self, observed_revision: u64) -> bool {
        let next = self
            .read_revision
            .max(observed_revision.min(self.attention_revision));
        if next == self.read_revision {
            return false;
        }
        self.read_revision = next;
        true
    }

    pub fn is_unread(&self) -> bool {
        self.attention_revision > self.read_revision
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatProject {
    #[serde(default = "Uuid::new_v4")]
    pub id: Uuid,
    #[serde(rename = "folderPath")]
    pub folder_path: String,
    #[serde(default)]
    pub threads: Vec<ChatThread>,
}

/// Optional global runtime used for compact background text generation such
/// as thread titles. `None` means the owning thread's runtime is used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TitleGenerationRuntime {
    pub provider: ChatProvider,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub speed: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeFavoriteSource {
    Catalog,
    Custom,
}

/// A host-owned model favorite. Effort and speed are deliberately excluded so
/// the favorite remains a stable shortcut to a model identity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeFavorite {
    pub provider: ChatProvider,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub source: Option<RuntimeFavoriteSource>,
}

impl RuntimeFavorite {
    pub fn normalize(mut self) -> Self {
        self.model = self.model.trim().to_string();
        if self.model.is_empty() {
            self.model = "Default".into();
        }
        self
    }

    pub fn has_same_identity(&self, other: &Self) -> bool {
        self.provider == other.provider && self.model == other.model
    }
}

impl ChatProject {
    pub fn name(&self) -> String {
        Path::new(&self.folder_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| self.folder_path.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderProfile {
    pub id: Uuid,
    pub provider: ChatProvider,
    #[serde(rename = "displayName")]
    pub display_name: String,
    #[serde(
        rename = "executablePath",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub executable_path: Option<String>,
    #[serde(rename = "serverURL", skip_serializing_if = "Option::is_none", default)]
    pub server_url: Option<String>,
    #[serde(
        rename = "homeDirectory",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub home_directory: Option<String>,
    #[serde(default)]
    pub environment: HashMap<String, String>,
    #[serde(rename = "colorHex", default)]
    pub color_hex: String,
    #[serde(rename = "isEnabled", default = "default_true")]
    pub is_enabled: bool,
    #[serde(rename = "hiddenModels", default)]
    pub hidden_models: Vec<String>,
}

fn default_true() -> bool {
    true
}

impl ProviderProfile {
    pub fn default_for(provider: ChatProvider) -> Self {
        Self {
            id: provider.default_instance_id(),
            provider,
            display_name: provider.display_name().to_string(),
            executable_path: None,
            server_url: None,
            home_directory: None,
            environment: HashMap::new(),
            color_hex: provider.default_profile_color_hex().to_string(),
            is_enabled: true,
            hidden_models: Vec::new(),
        }
    }

    pub fn default_profiles() -> Vec<Self> {
        ChatProvider::ALL
            .iter()
            .map(|p| Self::default_for(*p))
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderConcurrencyPolicy {
    #[serde(
        rename = "globalLimit",
        alias = "global",
        default = "default_global_limit"
    )]
    pub global_limit: i64,
    #[serde(rename = "perProviderLimits", alias = "perProvider", default)]
    pub per_provider_limits: HashMap<ChatProvider, i64>,
}

fn default_global_limit() -> i64 {
    4
}

impl Default for ProviderConcurrencyPolicy {
    fn default() -> Self {
        Self {
            global_limit: 4,
            per_provider_limits: ChatProvider::ALL.iter().map(|p| (*p, 2)).collect(),
        }
    }
}

impl ProviderConcurrencyPolicy {
    pub fn limit(&self, provider: ChatProvider) -> i64 {
        self.per_provider_limits
            .get(&provider)
            .copied()
            .unwrap_or(self.global_limit)
            .max(1)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuntimeRetentionPolicy {
    #[serde(rename = "maximumEventsPerThread", default = "default_max_events")]
    pub maximum_events_per_thread: usize,
    #[serde(
        rename = "maximumTextCharactersPerEvent",
        default = "default_max_chars"
    )]
    pub maximum_text_characters_per_event: usize,
}

fn default_max_events() -> usize {
    5_000
}

fn default_max_chars() -> usize {
    64_000
}

impl Default for RuntimeRetentionPolicy {
    fn default() -> Self {
        Self {
            maximum_events_per_thread: 5_000,
            maximum_text_characters_per_event: 64_000,
        }
    }
}

impl RuntimeRetentionPolicy {
    pub fn compact(&self, events: &[ProviderRuntimeEvent]) -> Vec<ProviderRuntimeEvent> {
        let max_events = self.maximum_events_per_thread.max(100);
        let bounded: Vec<ProviderRuntimeEvent> = order::ordered(events)
            .into_iter()
            .map(|e| self.compact_event(e))
            .collect();
        if bounded.len() <= max_events {
            return bounded;
        }
        let split = bounded.len() - max_events;
        let recent = &bounded[split..];
        let retained_metadata: Vec<ProviderRuntimeEvent> = bounded[..split]
            .iter()
            .filter(|e| {
                e.kind.is(RuntimeEventKind::SESSION_BINDING)
                    || e.kind.is(RuntimeEventKind::TURN_TERMINAL)
                    || e.kind.is(RuntimeEventKind::APPROVAL_REQUEST)
                    || e.kind.is(RuntimeEventKind::USER_INPUT_REQUEST)
                    || e.kind.is(RuntimeEventKind::ASSISTANT_TEXT_DELTA)
                    || e.kind.is(RuntimeEventKind::ASSISTANT_TEXT)
            })
            .cloned()
            .collect();
        let mut combined = retained_metadata;
        combined.extend_from_slice(recent);
        order::ordered(&combined)
    }

    fn compact_event(&self, mut event: ProviderRuntimeEvent) -> ProviderRuntimeEvent {
        // Assistant text is the renderer's durable transcript. Its canonical
        // message references these events, including when old diagnostics expire.
        if !event.kind.is(RuntimeEventKind::ASSISTANT_TEXT_DELTA)
            && !event.kind.is(RuntimeEventKind::ASSISTANT_TEXT) {
            event.payload.text = self.truncate(event.payload.text.take());
        }
        event.payload.detail = self.truncate(event.payload.detail.take());
        event.payload.output = self.truncate(event.payload.output.take());
        event.payload.diff = self.truncate(event.payload.diff.take());
        if let Some(tool) = &mut event.payload.tool {
            tool.input = self.truncate(tool.input.take());
            tool.output = self.truncate(tool.output.take());
        }
        if let Some(files) = &mut event.payload.files {
            for file in files.iter_mut() {
                file.diff = self.truncate(file.diff.take());
            }
        }
        event
    }

    fn truncate(&self, value: Option<String>) -> Option<String> {
        let max = self.maximum_text_characters_per_event.max(1_000);
        let value = value?;
        if value.chars().count() <= max {
            return Some(value);
        }
        let prefix: String = value.chars().take(max).collect();
        Some(prefix + "\n… output compacted by Maxx …")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSettings {
    pub enabled: bool,
}

impl Default for BrowserSettings {
    fn default() -> Self {
        Self { enabled: true }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkspaceDocument {
    #[serde(rename = "schemaVersion", default = "default_schema_version")]
    pub schema_version: i64,
    #[serde(default)]
    pub projects: Vec<ChatProject>,
    #[serde(
        rename = "providerProfiles",
        default = "ProviderProfile::default_profiles"
    )]
    pub provider_profiles: Vec<ProviderProfile>,
    #[serde(rename = "runtimeFavorites", default)]
    pub runtime_favorites: Vec<RuntimeFavorite>,
    #[serde(default)]
    pub agents: Vec<AgentDefinition>,
    #[serde(
        rename = "titleGenerationRuntime",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub title_generation_runtime: Option<TitleGenerationRuntime>,
    #[serde(rename = "computerUse", default)]
    pub computer_use: crate::computer_use::ComputerUseSettings,
    #[serde(default)]
    pub browser: BrowserSettings,
    #[serde(rename = "concurrencyPolicy", default)]
    pub concurrency_policy: ProviderConcurrencyPolicy,
    #[serde(rename = "retentionPolicy", default)]
    pub retention_policy: RuntimeRetentionPolicy,
    /// Voice dictation preferences. Carries no credential — see
    /// [`crate::voice::VoiceSettings`].
    #[serde(default)]
    pub voice: crate::voice::VoiceSettings,
}

fn default_schema_version() -> i64 {
    1
}

impl Default for WorkspaceDocument {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_WORKSPACE_SCHEMA_VERSION,
            projects: Vec::new(),
            provider_profiles: ProviderProfile::default_profiles(),
            runtime_favorites: Vec::new(),
            agents: Vec::new(),
            title_generation_runtime: None,
            computer_use: crate::computer_use::ComputerUseSettings::default(),
            browser: BrowserSettings::default(),
            concurrency_policy: ProviderConcurrencyPolicy::default(),
            retention_policy: RuntimeRetentionPolicy::default(),
            voice: crate::voice::VoiceSettings::default(),
        }
    }
}

impl WorkspaceDocument {
    /// Return workspace settings and thread metadata while excluding the
    /// unbounded transcript fields. This is intentionally the same serialized
    /// shape as a workspace so existing catalog consumers cannot accidentally
    /// gain a second source of metadata truth.
    pub fn catalog_snapshot(&self) -> Self {
        Self {
            schema_version: self.schema_version,
            projects: self
                .projects
                .iter()
                .map(|project| ChatProject {
                    id: project.id,
                    folder_path: project.folder_path.clone(),
                    threads: project
                        .threads
                        .iter()
                        .map(ChatThread::catalog_entry)
                        .collect(),
                })
                .collect(),
            provider_profiles: self.provider_profiles.clone(),
            runtime_favorites: self.runtime_favorites.clone(),
            agents: self.agents.clone(),
            title_generation_runtime: self.title_generation_runtime.clone(),
            computer_use: self.computer_use.clone(),
            browser: self.browser.clone(),
            concurrency_policy: self.concurrency_policy.clone(),
            retention_policy: self.retention_policy.clone(),
            voice: self.voice.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceFormat {
    Missing,
    LegacyProjectArray,
    VersionedDocument(i64),
}

pub struct LoadResult {
    pub document: WorkspaceDocument,
    pub source_format: SourceFormat,
}

#[derive(Clone)]
pub struct WorkspacePersistence {
    pub path: PathBuf,
}

impl WorkspacePersistence {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn load(&self) -> Result<LoadResult, CoreError> {
        if matches!(std::fs::symlink_metadata(&self.path), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
            let mut document = WorkspaceDocument::default();
            normalize(&mut document);
            return Ok(LoadResult {
                document,
                source_format: SourceFormat::Missing,
            });
        }
        let data = std::fs::read(&self.path)
            .map_err(|e| CoreError::Persistence(format!("read {}: {e}", self.path.display())))?;

        if data.iter().find(|byte| !byte.is_ascii_whitespace()) == Some(&b'{') {
            let mut document = serde_json::from_slice::<WorkspaceDocument>(&data)
                .map_err(|e| CoreError::Persistence(format!("decode workspace: {e}")))?;
            let source_version = document.schema_version;
            document.schema_version = CURRENT_WORKSPACE_SCHEMA_VERSION;
            normalize(&mut document);
            return Ok(LoadResult {
                document,
                source_format: SourceFormat::VersionedDocument(source_version),
            });
        }

        let legacy_projects: Vec<ChatProject> = serde_json::from_slice(&data)
            .map_err(|e| CoreError::Persistence(format!("decode workspace: {e}")))?;
        let mut document = WorkspaceDocument {
            projects: legacy_projects,
            ..Default::default()
        };
        normalize(&mut document);
        Ok(LoadResult {
            document,
            source_format: SourceFormat::LegacyProjectArray,
        })
    }

    pub fn save(&self, document: &WorkspaceDocument) -> Result<(), CoreError> {
        self.save_owned(document.clone())
    }

    /// Persist an owned snapshot without cloning the complete workspace again.
    pub fn save_owned(&self, mut document: WorkspaceDocument) -> Result<(), CoreError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| CoreError::Persistence(format!("create {}: {e}", parent.display())))?;
        }
        document.schema_version = CURRENT_WORKSPACE_SCHEMA_VERSION;
        normalize(&mut document);
        for project in &mut document.projects {
            for thread in &mut project.threads {
                thread.runtime_events = document.retention_policy.compact(&thread.runtime_events);
            }
        }
        let tmp = self.path.with_extension("json.tmp");
        let file = std::fs::File::create(&tmp)
            .map_err(|e| CoreError::Persistence(format!("create {}: {e}", tmp.display())))?;
        let mut writer = std::io::BufWriter::new(file);
        serde_json::to_writer_pretty(&mut writer, &document)
            .map_err(|e| CoreError::Persistence(format!("encode workspace: {e}")))?;
        std::io::Write::flush(&mut writer)
            .map_err(|e| CoreError::Persistence(format!("flush {}: {e}", tmp.display())))?;
        writer
            .get_ref()
            .sync_all()
            .map_err(|e| CoreError::Persistence(format!("sync {}: {e}", tmp.display())))?;
        std::fs::rename(&tmp, &self.path)
            .map_err(|e| CoreError::Persistence(format!("rename {}: {e}", self.path.display())))?;
        Ok(())
    }
}

/// Port of `WorkspacePersistence.normalize`: guarantee default profiles,
/// recover profiles referenced by threads (disabled placeholders), order
/// runtime events canonically, sort profiles.
pub fn normalize(document: &mut WorkspaceDocument) {
    document.computer_use.normalize();
    let mut normalized_favorites = Vec::with_capacity(document.runtime_favorites.len());
    for favorite in std::mem::take(&mut document.runtime_favorites) {
        let favorite = favorite.normalize();
        if normalized_favorites
            .iter()
            .any(|current: &RuntimeFavorite| current.has_same_identity(&favorite))
        {
            continue;
        }
        normalized_favorites.push(favorite);
    }
    document.runtime_favorites = normalized_favorites;
    for profile in &mut document.provider_profiles {
        profile.hidden_models = profile
            .hidden_models
            .iter()
            .map(|model| model.trim())
            .filter(|model| !model.is_empty())
            .map(str::to_owned)
            .collect();
        profile.hidden_models.sort();
        profile.hidden_models.dedup();
        profile.executable_path = profile
            .executable_path
            .take()
            .map(|path| path.trim().to_owned())
            .filter(|path| !path.is_empty());
    }
    let mut known_ids: std::collections::HashSet<Uuid> =
        document.provider_profiles.iter().map(|p| p.id).collect();
    for provider in ChatProvider::ALL {
        if !known_ids.contains(&provider.default_instance_id()) {
            let profile = ProviderProfile::default_for(provider);
            known_ids.insert(profile.id);
            document.provider_profiles.push(profile);
        }
    }

    let mut recovered: Vec<ProviderProfile> = Vec::new();
    for project in &mut document.projects {
        for thread in &mut project.threads {
            thread.runtime_events = order::ordered(&thread.runtime_events);
            let instance_id = thread.instance_id();
            if !known_ids.contains(&instance_id) {
                known_ids.insert(instance_id);
                recovered.push(ProviderProfile {
                    id: instance_id,
                    provider: thread.provider,
                    display_name: format!("Unavailable {} profile", thread.provider.display_name()),
                    executable_path: None,
                    server_url: None,
                    home_directory: None,
                    environment: HashMap::new(),
                    color_hex: thread.provider.default_profile_color_hex().to_string(),
                    is_enabled: false,
                    hidden_models: Vec::new(),
                });
            }
        }
    }
    document.provider_profiles.extend(recovered);
    document.provider_profiles.sort_by(|a, b| {
        a.provider
            .raw_value()
            .cmp(b.provider.raw_value())
            .then_with(|| {
                a.display_name
                    .to_lowercase()
                    .cmp(&b.display_name.to_lowercase())
            })
    });
}

/// Port of `WorkspaceRecovery.closeInterruptedTurns`: a turn persisted without
/// a terminal event is closed exactly once as interrupted on launch.
pub fn close_interrupted_turns(projects: &mut [ChatProject]) -> usize {
    let mut recovered_count = 0;
    for project in projects.iter_mut() {
        for thread in project.threads.iter_mut() {
            let turn_id = thread
                .last_turn_id
                .or_else(|| thread.runtime_events.last().map(|e| e.turn_id));
            let Some(turn_id) = turn_id else { continue };
            let turn_events: Vec<ProviderRuntimeEvent> = order::ordered(
                &thread
                    .runtime_events
                    .iter()
                    .filter(|e| e.turn_id == turn_id)
                    .cloned()
                    .collect::<Vec<_>>(),
            );
            if !order::terminal_events(&turn_events, turn_id).is_empty() {
                continue;
            }

            let next_sequence = turn_events.iter().map(|e| e.sequence).max().unwrap_or(0) + 1;
            let can_resume =
                thread.provider_session_id.is_some() || thread.provider_resume_cursor.is_some();
            let instance_id = thread.instance_id();
            let warning = ProviderRuntimeEvent {
                schema_version: CURRENT_EVENT_SCHEMA_VERSION,
                id: Uuid::new_v4(),
                provider_instance_id: instance_id,
                thread_id: thread.id,
                turn_id,
                item_id: None,
                request_id: None,
                sequence: next_sequence,
                occurred_at: AppleDate::now(),
                kind: RuntimeEventKind::warning(),
                payload: RuntimeEventPayload {
                    title: Some(if can_resume {
                        "Turn interrupted by app exit".into()
                    } else {
                        "Session could not be recovered".into()
                    }),
                    detail: Some(if can_resume {
                        "The provider session is preserved and the next message will resume it."
                            .into()
                    } else {
                        "The provider did not leave a resumable session. Start a new turn to continue."
                            .into()
                    }),
                    ..Default::default()
                },
                native_reference: None,
            };
            let terminal = ProviderRuntimeEvent {
                schema_version: CURRENT_EVENT_SCHEMA_VERSION,
                id: Uuid::new_v4(),
                provider_instance_id: instance_id,
                thread_id: thread.id,
                turn_id,
                item_id: None,
                request_id: None,
                sequence: next_sequence + 1,
                occurred_at: AppleDate::now(),
                kind: RuntimeEventKind::turn_terminal(),
                payload: RuntimeEventPayload {
                    terminal_state: Some(ProviderTurnTerminalState::Interrupted),
                    ..Default::default()
                },
                native_reference: None,
            };
            thread.last_turn_id = Some(turn_id);
            let mut events = thread.runtime_events.clone();
            events.push(warning);
            events.push(terminal);
            thread.runtime_events = order::ordered(&events);
            recovered_count += 1;
        }
    }
    recovered_count
}

#[cfg(test)]
mod provider_profile_tests {
    use super::*;

    #[test]
    fn normalize_cleans_executable_path_and_hidden_models() {
        let mut document = WorkspaceDocument::default();
        let profile = document
            .provider_profiles
            .iter_mut()
            .find(|profile| profile.provider == ChatProvider::Codex)
            .unwrap();
        profile.executable_path = Some("  /opt/custom/codex  ".into());
        profile.hidden_models = vec![
            " gpt-5.4 ".into(),
            "".into(),
            "gpt-5.3".into(),
            "gpt-5.4".into(),
        ];

        normalize(&mut document);

        let profile = document
            .provider_profiles
            .iter()
            .find(|profile| profile.provider == ChatProvider::Codex)
            .unwrap();
        assert_eq!(
            profile.executable_path.as_deref(),
            Some("/opt/custom/codex")
        );
        assert_eq!(profile.hidden_models, ["gpt-5.3", "gpt-5.4"]);
    }

    #[test]
    fn empty_hidden_models_are_explicit_in_json_contract() {
        let json = serde_json::to_value(ProviderProfile::default_for(ChatProvider::Codex)).unwrap();
        assert_eq!(json.get("hiddenModels").unwrap(), &serde_json::json!([]));
    }

    #[test]
    fn runtime_favorites_are_normalized_deduplicated_and_kept_in_catalog_snapshots() {
        let mut document = WorkspaceDocument::default();
        document.runtime_favorites = vec![
            RuntimeFavorite {
                provider: ChatProvider::Codex,
                model: "  gpt-5.6-sol  ".into(),
                source: Some(RuntimeFavoriteSource::Catalog),
            },
            RuntimeFavorite {
                provider: ChatProvider::Codex,
                model: "gpt-5.6-sol".into(),
                source: Some(RuntimeFavoriteSource::Custom),
            },
            RuntimeFavorite {
                provider: ChatProvider::Claude,
                model: "  ".into(),
                source: None,
            },
        ];

        normalize(&mut document);

        assert_eq!(document.runtime_favorites.len(), 2);
        assert_eq!(document.runtime_favorites[0].model, "gpt-5.6-sol");
        assert_eq!(document.runtime_favorites[1].model, "Default");
        assert_eq!(
            document.catalog_snapshot().runtime_favorites,
            document.runtime_favorites
        );
    }

    #[test]
    fn browser_agent_access_is_enabled_by_default_and_survives_catalog_snapshots() {
        let defaulted: WorkspaceDocument =
            serde_json::from_value(serde_json::json!({})).expect("workspace defaults");
        assert!(defaulted.browser.enabled);

        let mut document = WorkspaceDocument::default();
        document.browser.enabled = false;
        let catalog = document.catalog_snapshot();
        assert!(!catalog.browser.enabled);
        assert_eq!(
            serde_json::to_value(catalog).expect("browser settings JSON")["browser"],
            serde_json::json!({"enabled": false})
        );
    }

    #[test]
    fn catalog_snapshot_preserves_metadata_without_transcript_content() {
        let mut thread =
            ChatThread::new("Large chat".into(), ChatProvider::Codex, "default".into());
        thread.messages.push(ChatMessage {
            id: Uuid::new_v4(),
            role: ChatRole::User,
            content: "do not transfer this transcript".repeat(1_000),
            attachments: Vec::new(),
            annotations: Vec::new(),
            text_selections: Vec::new(),
            created_at: AppleDate::default(),
            source_event_id: None,
            agent_id: None,
        });
        thread.terminal_archives.push(TerminalArchive {
            id: Uuid::new_v4(),
            content: "terminal history".repeat(1_000),
            started_at: AppleDate::default(),
            ended_at: AppleDate::default(),
        });
        thread.context_history = crate::handoff::build_history(&thread.messages, &[]);
        thread.attention_revision = 7;
        thread.read_revision = 5;
        let thread_id = thread.id;
        let mut document = WorkspaceDocument::default();
        document.projects.push(ChatProject {
            id: Uuid::new_v4(),
            folder_path: "/tmp/catalog".into(),
            threads: vec![thread],
        });

        let source = serde_json::to_vec(&document).unwrap();
        let catalog = document.catalog_snapshot();
        let entry = &catalog.projects[0].threads[0];
        assert_eq!(entry.id, thread_id);
        assert_eq!(entry.title, "Large chat");
        assert!(entry.messages.is_empty());
        assert!(entry.runtime_events.is_empty());
        assert!(entry.terminal_archives.is_empty());
        assert!(entry.context_history.is_empty());
        assert_eq!(entry.attention_revision, 7);
        assert_eq!(entry.read_revision, 5);
        assert!(serde_json::to_vec(&catalog).unwrap().len() * 10 < source.len());
    }

    #[test]
    fn read_acknowledgements_are_monotonic_and_cannot_clear_newer_attention() {
        let mut thread = ChatThread::new("Attention".into(), ChatProvider::Codex, "default".into());
        assert_eq!(thread.record_attention(), 1);
        assert_eq!(thread.record_attention(), 2);
        assert!(thread.is_unread());

        assert!(thread.mark_read_through(1));
        assert_eq!(thread.read_revision, 1);
        assert!(thread.is_unread());

        assert!(thread.mark_read_through(99));
        assert_eq!(thread.read_revision, 2);
        assert!(!thread.is_unread());
        assert!(!thread.mark_read_through(1));
        assert_eq!(thread.read_revision, 2);
    }
}
