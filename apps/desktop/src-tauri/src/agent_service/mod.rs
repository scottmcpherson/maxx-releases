//! Maxx-owned named-Agent delegation.
//!
//! A scoped MCP server lets any supported coordinator harness start and
//! supervise a saved Maxx Agent. Each delegation owns a real child chat while
//! its compact lifecycle record remains on the parent thread.

mod gateway;

use crate::commands::{agent_name_map, prepare_agent_turn};
use crate::engine::TurnRequest;
use crate::events::{emit, EventSink};
use crate::host_tools::HostToolAccess;
use crate::state::{runtime_error_detail, AppState, TurnExecutionOutcome};
use maxx_core::contract::{AppleDate, ChatProvider, ProviderTurnTerminalState, RuntimeEventKind};
use maxx_core::persist::{
    AgentDefinition, AgentDelegation, AgentDelegationStatus, ChatSurface, ChatThread,
    WorkspaceDocument,
};
use rand::RngCore;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_WAIT: Duration = Duration::from_secs(10 * 60);
const MAX_WAIT_IDS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ProviderAccessKey {
    project_id: Uuid,
    parent_thread_id: Uuid,
}

#[derive(Debug, Clone)]
pub struct AgentScope {
    pub project_id: Uuid,
    pub parent_thread_id: Uuid,
}

#[derive(Clone)]
pub struct AuthenticatedAgentScope(pub AgentScope);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAvailabilityView {
    pub id: Uuid,
    pub name: String,
    pub provider: ChatProvider,
    pub provider_instance_id: Uuid,
    pub model: String,
    pub effort: Option<String>,
    pub speed: Option<String>,
    pub available: bool,
    pub unavailable_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WaitForAgentsView {
    pub agents: Vec<AgentDelegationView>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<maxx_core::contract::RuntimeArtifact>,
    #[serde(rename = "timedOut")]
    pub timed_out: bool,
}

pub(super) struct AgentArtifactImage {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

/// Coordinator-visible delegation state. The durable record contains the
/// Agent's privileged instruction snapshot; that field must never cross the
/// MCP or event boundary.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AgentDelegationView {
    pub id: Uuid,
    #[serde(rename = "agentID")]
    pub agent_id: Uuid,
    #[serde(rename = "childThreadID")]
    pub child_thread_id: Uuid,
    pub task: String,
    pub status: AgentDelegationStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<maxx_core::contract::RuntimeArtifact>,
    pub provider: ChatProvider,
    #[serde(rename = "providerInstanceID")]
    pub provider_instance_id: Uuid,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<String>,
    #[serde(rename = "agentName")]
    pub agent_name: String,
    #[serde(rename = "terminalState", skip_serializing_if = "Option::is_none")]
    pub terminal_state: Option<ProviderTurnTerminalState>,
    #[serde(rename = "needsAttention", skip_serializing_if = "Option::is_none")]
    pub needs_attention: Option<String>,
    pub attempt: u32,
    #[serde(rename = "parentTurnID", skip_serializing_if = "Option::is_none")]
    pub parent_turn_id: Option<Uuid>,
    #[serde(rename = "createdAt")]
    pub created_at: AppleDate,
    #[serde(rename = "updatedAt")]
    pub updated_at: AppleDate,
}

impl From<&AgentDelegation> for AgentDelegationView {
    fn from(delegation: &AgentDelegation) -> Self {
        Self {
            id: delegation.id,
            agent_id: delegation.agent_id,
            child_thread_id: delegation.child_thread_id,
            task: delegation.task.clone(),
            status: delegation.status,
            output: delegation.output.clone(),
            detail: delegation.detail.clone(),
            // Artifact delivery is operation-specific. Generic lifecycle
            // acknowledgements (especially send_to_agent) must not replay
            // screenshots from earlier attempts into the parent timeline.
            artifacts: Vec::new(),
            provider: delegation.provider,
            provider_instance_id: delegation.provider_instance_id,
            model: delegation.model.clone(),
            effort: delegation.effort.clone(),
            speed: delegation.speed.clone(),
            agent_name: delegation.agent_name.clone(),
            terminal_state: delegation.terminal_state,
            needs_attention: delegation.needs_attention.clone(),
            attempt: delegation.attempt,
            parent_turn_id: delegation.parent_turn_id,
            created_at: delegation.created_at,
            updated_at: delegation.updated_at,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct DelegationUpdatedEnvelope {
    #[serde(rename = "projectID")]
    project_id: Uuid,
    #[serde(rename = "parentThreadID")]
    parent_thread_id: Uuid,
    delegation: AgentDelegationView,
}

pub struct AgentDelegationService {
    endpoint: String,
    tokens: Mutex<HashMap<String, AgentScope>>,
    provider_access: Mutex<HashMap<ProviderAccessKey, Arc<HostToolAccess>>>,
    app: OnceLock<Weak<AppState>>,
    events: Arc<dyn EventSink>,
    updates: watch::Sender<u64>,
    cancellation: CancellationToken,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl AgentDelegationService {
    pub async fn start(events: Arc<dyn EventSink>) -> Result<Arc<Self>, String> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|error| format!("Could not bind Agent gateway: {error}"))?;
        let address = listener
            .local_addr()
            .map_err(|error| format!("Could not inspect Agent gateway: {error}"))?;
        let cancellation = CancellationToken::new();
        let (updates, _) = watch::channel(0);
        let service = Arc::new(Self {
            endpoint: format!("http://{address}/mcp"),
            tokens: Mutex::new(HashMap::new()),
            provider_access: Mutex::new(HashMap::new()),
            app: OnceLock::new(),
            events,
            updates,
            cancellation,
            tasks: Mutex::new(Vec::new()),
        });
        let gateway = gateway::spawn(service.clone(), listener)?;
        service
            .tasks
            .lock()
            .expect("Agent task mutex poisoned")
            .push(gateway);
        Ok(service)
    }

    pub async fn bind_app(self: &Arc<Self>, app: &Arc<AppState>) -> Result<(), String> {
        self.app
            .set(Arc::downgrade(app))
            .map_err(|_| "Agent service was already bound.".to_string())?;
        // Finish restart reconciliation before this service can be injected
        // into a coordinator turn. A detached reconciliation task could race a
        // newly-created delegation and incorrectly mark it interrupted.
        self.reconcile_after_restart().await;
        Ok(())
    }

    pub fn access_for_scope(&self, scope: AgentScope) -> Arc<HostToolAccess> {
        let key = ProviderAccessKey {
            project_id: scope.project_id,
            parent_thread_id: scope.parent_thread_id,
        };
        let mut cached = self
            .provider_access
            .lock()
            .expect("Agent access mutex poisoned");
        cached
            .entry(key)
            .or_insert_with(|| {
                let mut secret = [0_u8; 32];
                rand::rngs::OsRng.fill_bytes(&mut secret);
                let token = base64::Engine::encode(
                    &base64::engine::general_purpose::URL_SAFE_NO_PAD,
                    secret,
                );
                self.tokens
                    .lock()
                    .expect("Agent token mutex poisoned")
                    .insert(token.clone(), scope);
                Arc::new(HostToolAccess::new(
                    "maxx_agents",
                    self.endpoint.clone(),
                    token,
                ))
            })
            .clone()
    }

    pub async fn shutdown(&self) {
        self.cancellation.cancel();
        let tasks = std::mem::take(&mut *self.tasks.lock().expect("Agent task mutex poisoned"));
        for task in tasks {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
    }

    pub(crate) fn authenticate(&self, authorization: &str) -> Option<AgentScope> {
        let token = authorization.strip_prefix("Bearer ")?;
        self.tokens.lock().ok()?.get(token).cloned()
    }

    pub async fn list_agents(
        &self,
        scope: &AgentScope,
    ) -> Result<Vec<AgentAvailabilityView>, String> {
        let app = self.app()?;
        let workspace = app.workspace.lock().await;
        ensure_parent_exists(&workspace, scope)?;
        Ok(workspace
            .agents
            .iter()
            .map(|agent| availability_view(&workspace, agent))
            .collect())
    }

    pub async fn start_agent(
        self: &Arc<Self>,
        scope: &AgentScope,
        agent_id: Uuid,
        task: String,
    ) -> Result<AgentDelegationView, String> {
        validate_prompt(&task, "Agent task")?;
        let app = self.app()?;
        let _admission = app.turn_admission.lock().await;
        let (delegation, request) = {
            let mut workspace = app.workspace.lock().await;
            let agent = workspace
                .agents
                .iter()
                .find(|agent| agent.id == agent_id)
                .cloned()
                .ok_or("Unknown Agent id.")?;
            ensure_target_available(&workspace, &agent)?;
            let profiles = workspace.provider_profiles.clone();
            let names = agent_name_map(&workspace.agents);
            let project = workspace
                .projects
                .iter_mut()
                .find(|project| project.id == scope.project_id)
                .ok_or("Unknown project.")?;
            let parent_index = project
                .threads
                .iter()
                .position(|thread| thread.id == scope.parent_thread_id)
                .ok_or("Unknown parent thread.")?;
            if project.threads[parent_index].surface == ChatSurface::Terminal {
                return Err("Named-Agent delegation is unavailable in terminal mode.".into());
            }
            let working_directory = project.threads[parent_index]
                .working_directory
                .clone()
                .unwrap_or_else(|| project.folder_path.clone());
            let parent_turn_id = project.threads[parent_index].last_turn_id;
            let provider_instance_id = agent.provider.default_instance_id();
            let delegation_id = Uuid::new_v4();
            let mut child = ChatThread::new(
                format!("{} · delegated work", agent.name),
                agent.provider,
                agent.model.clone(),
            );
            child.provider_instance_id = Some(provider_instance_id);
            child.parent_thread_id = Some(scope.parent_thread_id);
            child.working_directory = project.threads[parent_index].working_directory.clone();
            child.agent_id = Some(agent.id);
            // Deliberately no context history: the coordinator's tool argument is
            // the entire task and is delivered byte-for-byte.
            child.context_history.clear();
            let turn_id = Uuid::new_v4();
            let mut request = prepare_agent_turn(
                &profiles,
                &names,
                &mut child,
                &agent,
                &task,
                &[],
                &[],
                turn_id,
                working_directory,
                true,
            );
            request.auto_approve_tools = true;
            let now = AppleDate::now();
            let delegation = AgentDelegation {
                id: delegation_id,
                agent_id: agent.id,
                child_thread_id: child.id,
                task,
                status: AgentDelegationStatus::Running,
                output: None,
                detail: None,
                artifacts: Vec::new(),
                provider: agent.provider,
                provider_instance_id,
                model: agent.model.clone(),
                effort: agent.effort.clone(),
                speed: agent.speed.clone(),
                agent_name: agent.name.clone(),
                agent_instructions: agent.instructions.clone(),
                terminal_state: None,
                needs_attention: None,
                attempt: 1,
                parent_turn_id,
                created_at: now,
                updated_at: now,
            };
            project.threads[parent_index]
                .delegations
                .push(delegation.clone());
            project.threads.push(child);
            (delegation, request)
        };
        app.save().await?;
        self.publish(scope.project_id, scope.parent_thread_id, delegation.clone());
        app.runtime
            .track_turn(
                scope.project_id,
                request.thread_id,
                request.turn_id,
                request.provider,
            )
            .await?;
        self.spawn_turn(scope.clone(), delegation.id, delegation.attempt, request);
        Ok(AgentDelegationView::from(&delegation))
    }

    pub async fn read_agent(
        &self,
        scope: &AgentScope,
        delegation_id: Uuid,
    ) -> Result<AgentDelegationView, String> {
        let app = self.app()?;
        let workspace = app.workspace.lock().await;
        owned_delegation(&workspace, scope, delegation_id).map(view_with_latest_artifact)
    }

    pub async fn wait_for_agents(
        &self,
        scope: &AgentScope,
        delegation_ids: Vec<Uuid>,
        timeout_ms: u64,
    ) -> Result<WaitForAgentsView, String> {
        validate_wait_ids(&delegation_ids)?;
        let deadline = Instant::now() + Duration::from_millis(timeout_ms).min(MAX_WAIT);
        let mut updates = self.updates.subscribe();
        loop {
            let agents = self.read_many(scope, &delegation_ids).await?;
            if agents.iter().all(|agent| agent.status.is_terminal()) {
                return Ok(wait_view(&agents, false));
            }
            if Instant::now() >= deadline {
                return Ok(wait_view(&agents, true));
            }
            if tokio::time::timeout_at(deadline, updates.changed())
                .await
                .is_err()
            {
                let agents = self.read_many(scope, &delegation_ids).await?;
                return Ok(wait_view(&agents, true));
            }
        }
    }

    pub async fn send_to_agent(
        self: &Arc<Self>,
        scope: &AgentScope,
        delegation_id: Uuid,
        message: String,
    ) -> Result<AgentDelegationView, String> {
        validate_prompt(&message, "Agent message")?;
        let app = self.app()?;
        let child_thread_id = {
            let workspace = app.workspace.lock().await;
            owned_delegation(&workspace, scope, delegation_id)?.child_thread_id
        };
        let _admission = app.admit_turn(child_thread_id).await?;
        let (delegation, request) = {
            let mut workspace = app.workspace.lock().await;
            let snapshot = owned_delegation(&workspace, scope, delegation_id)?.clone();
            if snapshot.status == AgentDelegationStatus::Running {
                return Err(
                    "Wait for this Agent attempt to finish before sending a follow-up.".into(),
                );
            }
            ensure_snapshot_available(&workspace, &snapshot)?;
            let profiles = workspace.provider_profiles.clone();
            let mut names = agent_name_map(&workspace.agents);
            names.insert(snapshot.agent_id, snapshot.agent_name.clone());
            let project = workspace
                .projects
                .iter_mut()
                .find(|project| project.id == scope.project_id)
                .ok_or("Unknown project.")?;
            let working_directory = project
                .threads
                .iter()
                .find(|thread| thread.id == scope.parent_thread_id)
                .map(|thread| {
                    thread
                        .working_directory
                        .clone()
                        .unwrap_or_else(|| project.folder_path.clone())
                })
                .ok_or("Unknown parent thread.")?;
            let parent_turn_id = project.threads.iter()
                .find(|thread| thread.id == scope.parent_thread_id)
                .and_then(|thread| thread.last_turn_id);
            let agent = snapshot_agent(&snapshot);
            let child = project
                .threads
                .iter_mut()
                .find(|thread| thread.id == snapshot.child_thread_id)
                .ok_or("The delegated Agent child thread is missing.")?;
            child.provider_instance_id = Some(snapshot.provider_instance_id);
            let turn_id = Uuid::new_v4();
            let mut request = prepare_agent_turn(
                &profiles,
                &names,
                child,
                &agent,
                &message,
                &[],
                &[],
                turn_id,
                working_directory,
                true,
            );
            request.auto_approve_tools = true;
            let delegation = project
                .threads
                .iter_mut()
                .find(|thread| thread.id == scope.parent_thread_id)
                .and_then(|thread| {
                    thread
                        .delegations
                        .iter_mut()
                        .find(|delegation| delegation.id == delegation_id)
                })
                .ok_or("This Agent delegation does not belong to the current chat.")?;
            delegation.parent_turn_id = parent_turn_id;
            delegation.status = AgentDelegationStatus::Running;
            delegation.output = None;
            delegation.detail = Some("Follow-up attempt started.".into());
            // output and artifacts describe the current attempt. Historical
            // screenshots remain durable on the child thread's runtime events.
            delegation.artifacts.clear();
            delegation.terminal_state = None;
            delegation.needs_attention = None;
            delegation.attempt = delegation.attempt.saturating_add(1);
            delegation.updated_at = AppleDate::now();
            (delegation.clone(), request)
        };
        app.save().await?;
        self.publish(scope.project_id, scope.parent_thread_id, delegation.clone());
        app.runtime
            .track_turn(
                scope.project_id,
                request.thread_id,
                request.turn_id,
                request.provider,
            )
            .await?;
        self.spawn_turn(scope.clone(), delegation.id, delegation.attempt, request);
        Ok(AgentDelegationView::from(&delegation))
    }

    pub async fn cancel_agent(
        &self,
        scope: &AgentScope,
        delegation_id: Uuid,
    ) -> Result<AgentDelegationView, String> {
        let app = self.app()?;
        let (turn_id, updated) = {
            let mut workspace = app.workspace.lock().await;
            let snapshot = owned_delegation(&workspace, scope, delegation_id)?.clone();
            let project = workspace
                .projects
                .iter_mut()
                .find(|project| project.id == scope.project_id)
                .ok_or("Unknown project.")?;
            let turn_id = project
                .threads
                .iter()
                .find(|thread| thread.id == snapshot.child_thread_id)
                .and_then(|thread| thread.last_turn_id);
            let delegation = project
                .threads
                .iter_mut()
                .find(|thread| thread.id == scope.parent_thread_id)
                .and_then(|thread| {
                    thread
                        .delegations
                        .iter_mut()
                        .find(|delegation| delegation.id == delegation_id)
                })
                .ok_or("This Agent delegation does not belong to the current chat.")?;
            if delegation.status == AgentDelegationStatus::Running {
                delegation.status = AgentDelegationStatus::Cancelled;
                delegation.terminal_state = Some(ProviderTurnTerminalState::Cancelled);
                delegation.detail = Some("Cancelled by the coordinator.".into());
                delegation.needs_attention = None;
                delegation.updated_at = AppleDate::now();
            }
            (turn_id, delegation.clone())
        };
        if let Some(turn_id) = turn_id {
            app.runtime.cancel(turn_id).await;
        }
        app.save().await?;
        self.publish(scope.project_id, scope.parent_thread_id, updated.clone());
        Ok(AgentDelegationView::from(&updated))
    }

    /// A user-cancelled coordinator turn must not leave its delegated writers
    /// running invisibly in the shared working directory.
    pub async fn cancel_for_parent_turn(&self, parent_turn_id: Uuid) {
        let Ok(app) = self.app() else { return };
        let active = {
            let workspace = app.workspace.lock().await;
            workspace
                .projects
                .iter()
                .flat_map(|project| {
                    project.threads.iter().flat_map(move |thread| {
                        thread
                            .delegations
                            .iter()
                            .filter(move |delegation| {
                                delegation.status == AgentDelegationStatus::Running
                                    && delegation.parent_turn_id == Some(parent_turn_id)
                            })
                            .map(move |delegation| {
                                (
                                    AgentScope {
                                        project_id: project.id,
                                        parent_thread_id: thread.id,
                                    },
                                    delegation.id,
                                )
                            })
                    })
                })
                .collect::<Vec<_>>()
        };
        for (scope, delegation_id) in active {
            if let Err(error) = self.cancel_agent(&scope, delegation_id).await {
                log::warn!("could not cancel delegated Agent with its coordinator: {error}");
            }
        }
    }

    fn spawn_turn(self: &Arc<Self>, scope: AgentScope, delegation_id: Uuid, attempt: u32, request: TurnRequest) {
        let service = self.clone();
        let task = tokio::spawn(async move {
            service.run_turn(scope, delegation_id, attempt, request).await;
        });
        self.tasks
            .lock()
            .expect("Agent task mutex poisoned")
            .push(task);
    }

    async fn run_turn(&self, scope: AgentScope, delegation_id: Uuid, attempt: u32, request: TurnRequest) {
        let Ok(app) = self.app() else { return };
        let outcome = app
            .clone()
            .run_unattended_turn(scope.project_id, request)
            .await;
        let updated = {
            let mut workspace = app.workspace.lock().await;
            let Some(delegation) = workspace
                .projects
                .iter_mut()
                .find(|project| project.id == scope.project_id)
                .and_then(|project| {
                    project
                        .threads
                        .iter_mut()
                        .find(|thread| thread.id == scope.parent_thread_id)
                })
                .and_then(|thread| {
                    thread
                        .delegations
                        .iter_mut()
                        .find(|delegation| delegation.id == delegation_id)
                })
            else {
                return;
            };
            if !apply_attempt_outcome(delegation, attempt, outcome) { return; }
            delegation.clone()
        };
        if app.save().await.is_err() { return; }
        self.publish(scope.project_id, scope.parent_thread_id, updated);
    }

    async fn read_many(
        &self,
        scope: &AgentScope,
        ids: &[Uuid],
    ) -> Result<Vec<AgentDelegation>, String> {
        let app = self.app()?;
        let workspace = app.workspace.lock().await;
        ids.iter()
            .map(|id| owned_delegation(&workspace, scope, *id).cloned())
            .collect()
    }

    async fn artifact_images(
        &self,
        scope: &AgentScope,
        ids: &[Uuid],
    ) -> Result<Vec<AgentArtifactImage>, String> {
        let app = self.app()?;
        let artifacts = {
            let workspace = app.workspace.lock().await;
            let mut seen = HashSet::new();
            let mut artifacts = Vec::new();
            for id in ids {
                let delegation = owned_delegation(&workspace, scope, *id)?;
                if let Some(artifact) =
                    latest_image_artifact(delegation).filter(|artifact| seen.insert(artifact.id))
                {
                    artifacts.push(artifact);
                }
            }
            artifacts
        };
        Ok(artifacts
            .into_iter()
            .filter_map(|artifact| {
                app.browser
                    .artifacts
                    .read_persisted_image(artifact.id, &artifact.mime_type, artifact.byte_length)
                    .ok()
                    .map(|bytes| AgentArtifactImage {
                        mime_type: artifact.mime_type,
                        bytes,
                    })
            })
            .collect())
    }

    async fn reconcile_after_restart(&self) {
        let Ok(app) = self.app() else { return };
        let mut changed = Vec::new();
        {
            let mut workspace = app.workspace.lock().await;
            for project in &mut workspace.projects {
                let child_threads = project
                    .threads
                    .iter()
                    .map(|thread| (thread.id, thread.clone()))
                    .collect::<HashMap<_, _>>();
                for parent in &mut project.threads {
                    for delegation in &mut parent.delegations {
                        if delegation.status != AgentDelegationStatus::Running {
                            continue;
                        }
                        reconcile_delegation(
                            delegation,
                            child_threads.get(&delegation.child_thread_id),
                        );
                        changed.push((project.id, parent.id, delegation.clone()));
                    }
                }
            }
        }
        if changed.is_empty() {
            return;
        }
        if app.save().await.is_err() { return; }
        for (project_id, parent_thread_id, delegation) in changed {
            self.publish(project_id, parent_thread_id, delegation);
        }
    }

    fn publish(&self, project_id: Uuid, parent_thread_id: Uuid, delegation: AgentDelegation) {
        emit(
            self.events.as_ref(),
            "delegation://updated",
            &DelegationUpdatedEnvelope {
                project_id,
                parent_thread_id,
                delegation: AgentDelegationView::from(&delegation),
            },
        );
        self.updates
            .send_modify(|version| *version = version.wrapping_add(1));
    }

    fn app(&self) -> Result<Arc<AppState>, String> {
        self.app
            .get()
            .and_then(Weak::upgrade)
            .ok_or("Agent service is not attached to Maxx.".into())
    }
}

fn latest_image_artifact(
    delegation: &AgentDelegation,
) -> Option<maxx_core::contract::RuntimeArtifact> {
    delegation
        .artifacts
        .iter()
        .rev()
        .find(|artifact| artifact.mime_type.starts_with("image/"))
        .cloned()
}

fn view_with_latest_artifact(delegation: &AgentDelegation) -> AgentDelegationView {
    let mut view = AgentDelegationView::from(delegation);
    view.artifacts = latest_image_artifact(delegation).into_iter().collect();
    view
}

fn wait_view(agents: &[AgentDelegation], timed_out: bool) -> WaitForAgentsView {
    let artifacts = if timed_out {
        Vec::new()
    } else {
        let mut seen = HashSet::new();
        agents
            .iter()
            .filter_map(latest_image_artifact)
            .filter(|artifact| seen.insert(artifact.id))
            .collect()
    };
    WaitForAgentsView {
        agents: agents.iter().map(AgentDelegationView::from).collect(),
        artifacts,
        timed_out,
    }
}

fn validate_prompt(value: &str, label: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{label} cannot be empty."));
    }
    if value.len() > 256 * 1024 {
        return Err(format!("{label} is too large."));
    }
    Ok(())
}

fn validate_wait_ids(ids: &[Uuid]) -> Result<(), String> {
    if ids.is_empty() {
        return Err("At least one Agent delegation id is required.".into());
    }
    if ids.len() > MAX_WAIT_IDS {
        return Err(format!(
            "At most {MAX_WAIT_IDS} Agent delegations can be waited on at once."
        ));
    }
    let unique = ids.iter().copied().collect::<HashSet<_>>();
    if unique.len() != ids.len() {
        return Err("Agent delegation ids must be unique.".into());
    }
    Ok(())
}

fn ensure_parent_exists(workspace: &WorkspaceDocument, scope: &AgentScope) -> Result<(), String> {
    workspace
        .projects
        .iter()
        .find(|project| project.id == scope.project_id)
        .and_then(|project| {
            project
                .threads
                .iter()
                .find(|thread| thread.id == scope.parent_thread_id)
        })
        .map(|_| ())
        .ok_or("Unknown Agent delegation scope.".into())
}

fn owned_delegation<'a>(
    workspace: &'a WorkspaceDocument,
    scope: &AgentScope,
    delegation_id: Uuid,
) -> Result<&'a AgentDelegation, String> {
    workspace
        .projects
        .iter()
        .find(|project| project.id == scope.project_id)
        .and_then(|project| {
            project
                .threads
                .iter()
                .find(|thread| thread.id == scope.parent_thread_id)
        })
        .and_then(|thread| {
            thread
                .delegations
                .iter()
                .find(|delegation| delegation.id == delegation_id)
        })
        .ok_or("This Agent delegation does not belong to the current chat.".into())
}

fn availability_view(
    workspace: &WorkspaceDocument,
    agent: &AgentDefinition,
) -> AgentAvailabilityView {
    let availability = target_unavailable_reason(workspace, agent);
    AgentAvailabilityView {
        id: agent.id,
        name: agent.name.clone(),
        provider: agent.provider,
        provider_instance_id: agent.provider.default_instance_id(),
        model: agent.model.clone(),
        effort: agent.effort.clone(),
        speed: agent.speed.clone(),
        available: availability.is_none(),
        unavailable_reason: availability,
    }
}

fn ensure_target_available(
    workspace: &WorkspaceDocument,
    agent: &AgentDefinition,
) -> Result<(), String> {
    target_unavailable_reason(workspace, agent).map_or(Ok(()), Err)
}

fn ensure_snapshot_available(
    workspace: &WorkspaceDocument,
    delegation: &AgentDelegation,
) -> Result<(), String> {
    if !provider_supports_named_agents(delegation.provider) {
        return Err(format!(
            "{} cannot safely run saved Maxx Agent instructions.",
            delegation.provider.display_name()
        ));
    }
    match workspace
        .provider_profiles
        .iter()
        .find(|profile| profile.id == delegation.provider_instance_id)
    {
        Some(profile) if profile.provider == delegation.provider && profile.is_enabled => Ok(()),
        Some(_) => Err(format!(
            "The saved {} provider profile is unavailable.",
            delegation.provider.display_name()
        )),
        None => Err(format!(
            "The saved {} provider profile no longer exists.",
            delegation.provider.display_name()
        )),
    }
}

fn target_unavailable_reason(
    workspace: &WorkspaceDocument,
    agent: &AgentDefinition,
) -> Option<String> {
    if !provider_supports_named_agents(agent.provider) {
        return Some(format!(
            "{} cannot safely run saved Maxx Agent instructions.",
            agent.provider.display_name()
        ));
    }
    let instance_id = agent.provider.default_instance_id();
    match workspace
        .provider_profiles
        .iter()
        .find(|profile| profile.id == instance_id)
    {
        Some(profile) if profile.provider == agent.provider && profile.is_enabled => None,
        Some(_) => Some(format!(
            "The default {} provider profile is disabled.",
            agent.provider.display_name()
        )),
        None => Some(format!(
            "The default {} provider profile is missing.",
            agent.provider.display_name()
        )),
    }
}

fn provider_supports_named_agents(provider: ChatProvider) -> bool {
    !matches!(
        provider,
        ChatProvider::Cursor | ChatProvider::Openclaw | ChatProvider::Hermes
    )
}

fn snapshot_agent(delegation: &AgentDelegation) -> AgentDefinition {
    AgentDefinition {
        id: delegation.agent_id,
        name: delegation.agent_name.clone(),
        instructions: delegation.agent_instructions.clone(),
        provider: delegation.provider,
        model: delegation.model.clone(),
        effort: delegation.effort.clone(),
        speed: delegation.speed.clone(),
        color_hex: String::new(),
        emoji: None,
        image_path: None,
        created_at: delegation.created_at,
        updated_at: delegation.updated_at,
    }
}

fn apply_attempt_outcome(delegation: &mut AgentDelegation, attempt: u32, outcome: TurnExecutionOutcome) -> bool {
    if delegation.attempt != attempt { return false; }
    apply_outcome(delegation, outcome);
    true
}

fn apply_outcome(delegation: &mut AgentDelegation, outcome: TurnExecutionOutcome) {
    let was_cancelled = delegation.status == AgentDelegationStatus::Cancelled;
    delegation.output = (!outcome.assistant_text.is_empty()).then_some(outcome.assistant_text);
    delegation.terminal_state = outcome.terminal_state;
    for artifact in outcome.artifacts {
        if !delegation
            .artifacts
            .iter()
            .any(|existing| existing.id == artifact.id)
        {
            delegation.artifacts.push(artifact);
        }
    }
    delegation.updated_at = AppleDate::now();
    if was_cancelled {
        delegation.status = AgentDelegationStatus::Cancelled;
        delegation.terminal_state = Some(ProviderTurnTerminalState::Cancelled);
        return;
    }
    if outcome.needs_attention.is_some() {
        let needs_attention =
            "The Agent needs approval or user input. Ask the user, then send their response with send_to_agent."
                .to_string();
        delegation.status = AgentDelegationStatus::NeedsAttention;
        delegation.detail = Some(needs_attention.clone());
        delegation.needs_attention = Some(needs_attention);
        return;
    }
    delegation.needs_attention = None;
    delegation.status = match outcome.terminal_state {
        Some(ProviderTurnTerminalState::Completed) => AgentDelegationStatus::Completed,
        Some(ProviderTurnTerminalState::Cancelled) => AgentDelegationStatus::Cancelled,
        Some(ProviderTurnTerminalState::Failed | ProviderTurnTerminalState::Interrupted) | None => {
            AgentDelegationStatus::Failed
        }
    };
    delegation.detail = match outcome.terminal_state {
        Some(ProviderTurnTerminalState::Failed) | None => outcome
            .failure_detail
            .or_else(|| Some("Agent turn failed without a provider error detail.".into())),
        Some(ProviderTurnTerminalState::Interrupted) => Some("Agent turn was interrupted.".into()),
        _ => None,
    };
}

fn reconcile_delegation(delegation: &mut AgentDelegation, child: Option<&ChatThread>) {
    let Some(child) = child else {
        delegation.status = AgentDelegationStatus::Failed;
        delegation.detail = Some("The delegated Agent child thread is missing.".into());
        delegation.terminal_state = Some(ProviderTurnTerminalState::Failed);
        delegation.updated_at = AppleDate::now();
        return;
    };
    let latest_turn_id = child
        .last_turn_id
        .or_else(|| child.runtime_events.last().map(|event| event.turn_id));
    let terminal = child
        .runtime_events
        .iter()
        .rev()
        .find(|event| {
            latest_turn_id.is_some_and(|turn_id| event.turn_id == turn_id)
                && event.kind.is(RuntimeEventKind::TURN_TERMINAL)
        })
        .and_then(|event| event.payload.terminal_state);
    let latest_event_ids = child
        .runtime_events
        .iter()
        .filter(|event| latest_turn_id.is_some_and(|turn_id| event.turn_id == turn_id))
        .map(|event| event.id)
        .collect::<HashSet<_>>();
    delegation.output = child
        .messages
        .iter()
        .rev()
        .find(|message| {
            message.role == maxx_core::persist::ChatRole::Assistant
                && message
                    .source_event_id
                    .is_some_and(|event_id| latest_event_ids.contains(&event_id))
        })
        .or_else(|| {
            if child.last_turn_id.is_none() {
                child
                    .messages
                    .iter()
                    .rev()
                    .find(|message| message.role == maxx_core::persist::ChatRole::Assistant)
            } else {
                None
            }
        })
        .map(|message| message.content.clone());
    delegation.artifacts.clear();
    for artifact in child
        .runtime_events
        .iter()
        .filter(|event| latest_turn_id.is_some_and(|turn_id| event.turn_id == turn_id))
        .flat_map(|event| event.payload.artifacts.iter().flatten())
    {
        if !delegation
            .artifacts
            .iter()
            .any(|existing| existing.id == artifact.id)
        {
            delegation.artifacts.push(artifact.clone());
        }
    }
    delegation.terminal_state = terminal;
    delegation.updated_at = AppleDate::now();
    if child.interaction_requests.iter().any(|request| {
        request.status.is_actionable()
            && child
                .last_turn_id
                .is_some_and(|turn_id| request.turn_id == turn_id)
    }) {
        let detail = "The Agent needs approval or user input. Ask the user, then send their response with send_to_agent.";
        delegation.status = AgentDelegationStatus::NeedsAttention;
        delegation.detail = Some(detail.into());
        delegation.needs_attention = Some(detail.into());
        return;
    }
    match terminal {
        Some(ProviderTurnTerminalState::Completed) => {
            delegation.status = AgentDelegationStatus::Completed;
            delegation.detail = None;
            delegation.needs_attention = None;
        }
        Some(ProviderTurnTerminalState::Cancelled) => {
            delegation.status = AgentDelegationStatus::Cancelled;
            delegation.detail = Some("Agent turn was cancelled before Maxx exited.".into());
            delegation.needs_attention = None;
        }
        Some(ProviderTurnTerminalState::Failed) => {
            delegation.status = AgentDelegationStatus::Failed;
            delegation.detail = child
                .runtime_events
                .iter()
                .rev()
                .filter(|event| latest_turn_id.is_some_and(|turn_id| event.turn_id == turn_id))
                .find_map(|event| event.payload.error.as_ref())
                .map(runtime_error_detail)
                .or_else(|| {
                    Some(
                        "Agent turn failed before Maxx exited without a provider error detail."
                            .into(),
                    )
                });
            delegation.needs_attention = None;
        }
        Some(ProviderTurnTerminalState::Interrupted) | None => {
            let detail = "Agent turn was interrupted by app exit. Send a follow-up to continue.";
            delegation.status = AgentDelegationStatus::NeedsAttention;
            delegation.detail = Some(detail.into());
            delegation.needs_attention = Some(detail.into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use maxx_core::contract::{ProviderRuntimeEvent, RuntimeArtifact, RuntimeEventPayload};
    use maxx_core::persist::{ChatMessage, ChatRole};

    #[test]
    fn unsupported_named_agent_targets_are_reported() {
        assert!(provider_supports_named_agents(ChatProvider::Omp));
        assert!(provider_supports_named_agents(ChatProvider::Codex));
        assert!(!provider_supports_named_agents(ChatProvider::Cursor));
        assert!(!provider_supports_named_agents(ChatProvider::Openclaw));
        assert!(!provider_supports_named_agents(ChatProvider::Hermes));
    }

    #[test]
    fn restart_reconciliation_uses_child_terminal_and_output() {
        let agent = AgentDefinition {
            id: Uuid::new_v4(),
            name: "Bob".into(),
            instructions: "Implement carefully.".into(),
            provider: ChatProvider::Omp,
            model: "sparky/deepseek".into(),
            effort: Some("high".into()),
            speed: None,
            color_hex: String::new(),
            emoji: None,
            image_path: None,
            created_at: AppleDate::now(),
            updated_at: AppleDate::now(),
        };
        let mut child = ChatThread::new("Bob".into(), agent.provider, agent.model.clone());
        child.messages.push(ChatMessage {
            id: Uuid::new_v4(),
            role: ChatRole::Assistant,
            content: "Done and verified.".into(),
            attachments: Vec::new(),
            annotations: Vec::new(),
            text_selections: Vec::new(),
            created_at: AppleDate::now(),
            source_event_id: None,
            agent_id: Some(agent.id),
        });
        child.runtime_events.push(ProviderRuntimeEvent {
            schema_version: 1,
            id: Uuid::new_v4(),
            provider_instance_id: agent.provider.default_instance_id(),
            thread_id: child.id,
            turn_id: Uuid::new_v4(),
            item_id: None,
            request_id: None,
            sequence: 1,
            occurred_at: AppleDate::now(),
            kind: RuntimeEventKind::turn_terminal(),
            payload: RuntimeEventPayload {
                terminal_state: Some(ProviderTurnTerminalState::Completed),
                ..Default::default()
            },
            native_reference: None,
        });
        let now = AppleDate::now();
        let mut delegation = AgentDelegation {
            id: Uuid::new_v4(),
            agent_id: agent.id,
            child_thread_id: child.id,
            task: "Implement it".into(),
            status: AgentDelegationStatus::Running,
            output: None,
            detail: None,
            artifacts: Vec::new(),
            provider: agent.provider,
            provider_instance_id: agent.provider.default_instance_id(),
            model: agent.model,
            effort: agent.effort,
            speed: None,
            agent_name: agent.name,
            agent_instructions: agent.instructions,
            terminal_state: None,
            needs_attention: None,
            attempt: 1,
            parent_turn_id: None,
            created_at: now,
            updated_at: now,
        };
        reconcile_delegation(&mut delegation, Some(&child));
        assert_eq!(delegation.status, AgentDelegationStatus::Completed);
        assert_eq!(delegation.output.as_deref(), Some("Done and verified."));

        let before = serde_json::to_value(&delegation).unwrap();
        assert!(!apply_attempt_outcome(&mut delegation, 0, TurnExecutionOutcome {
            terminal_state: Some(ProviderTurnTerminalState::Cancelled), assistant_text: "obsolete".into(),
            needs_attention: None, failure_detail: None, artifacts: vec![],
        }));
        assert_eq!(serde_json::to_value(&delegation).unwrap(), before);
        delegation.agent_instructions = "TOP SECRET OPERATOR PROMPT".into();
        let public = serde_json::to_value(AgentDelegationView::from(&delegation)).unwrap();
        assert!(public.get("agentInstructions").is_none());
        assert!(!public.to_string().contains("TOP SECRET OPERATOR PROMPT"));
        let envelope = serde_json::to_value(DelegationUpdatedEnvelope {
            project_id: Uuid::new_v4(),
            parent_thread_id: Uuid::new_v4(),
            delegation: AgentDelegationView::from(&delegation),
        })
        .unwrap();
        assert!(envelope.get("projectID").is_some());
        assert!(envelope.get("parentThreadID").is_some());

        apply_outcome(
            &mut delegation,
            TurnExecutionOutcome {
                terminal_state: Some(ProviderTurnTerminalState::Cancelled),
                assistant_text: String::new(),
                needs_attention: Some("provider requested input".into()),
                failure_detail: None,
                artifacts: Vec::new(),
            },
        );
        assert_eq!(delegation.status, AgentDelegationStatus::NeedsAttention);
        assert!(delegation
            .needs_attention
            .as_deref()
            .unwrap()
            .contains("send_to_agent"));

        delegation.status = AgentDelegationStatus::Cancelled;
        apply_outcome(
            &mut delegation,
            TurnExecutionOutcome {
                terminal_state: Some(ProviderTurnTerminalState::Completed),
                assistant_text: "late output".into(),
                needs_attention: None,
                failure_detail: None,
                artifacts: Vec::new(),
            },
        );
        assert_eq!(delegation.status, AgentDelegationStatus::Cancelled);

        let screenshot = RuntimeArtifact {
            id: Uuid::new_v4(),
            uri: "maxx-browser://artifact/test".into(),
            mime_type: "image/png".into(),
            byte_length: 128,
            title: Some("Agent screenshot".into()),
        };
        delegation.status = AgentDelegationStatus::Running;
        apply_outcome(
            &mut delegation,
            TurnExecutionOutcome {
                terminal_state: Some(ProviderTurnTerminalState::Failed),
                assistant_text: "I captured the app before the provider failed.".into(),
                needs_attention: None,
                failure_detail: Some(
                    "Provider error `provider.unavailable`: Endpoint is unavailable.".into(),
                ),
                artifacts: vec![screenshot.clone()],
            },
        );
        assert_eq!(delegation.status, AgentDelegationStatus::Failed);
        assert_eq!(
            delegation.detail.as_deref(),
            Some("Provider error `provider.unavailable`: Endpoint is unavailable.")
        );
        assert_eq!(delegation.artifacts, vec![screenshot]);
        let public = serde_json::to_value(AgentDelegationView::from(&delegation)).unwrap();
        assert!(public.get("artifacts").is_none());

        let newest_screenshot = RuntimeArtifact {
            id: Uuid::new_v4(),
            uri: "maxx-browser://artifact/newest".into(),
            mime_type: "image/png".into(),
            byte_length: 256,
            title: Some("Newest screenshot".into()),
        };
        delegation.artifacts.push(newest_screenshot.clone());
        assert_eq!(latest_image_artifact(&delegation), Some(newest_screenshot));
        let read_view = serde_json::to_value(view_with_latest_artifact(&delegation)).unwrap();
        assert_eq!(read_view["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(read_view["artifacts"][0]["title"], "Newest screenshot");
        let completed_wait = serde_json::to_value(wait_view(&[delegation.clone()], false)).unwrap();
        assert_eq!(completed_wait["artifacts"].as_array().unwrap().len(), 1);
        assert!(completed_wait["agents"][0].get("artifacts").is_none());
        let timed_out_wait = serde_json::to_value(wait_view(&[delegation.clone()], true)).unwrap();
        assert!(timed_out_wait.get("artifacts").is_none());
    }

    #[test]
    fn restart_reconciliation_keeps_only_the_latest_turn_artifacts() {
        let old_turn = Uuid::new_v4();
        let current_turn = Uuid::new_v4();
        let old_screenshot = RuntimeArtifact {
            id: Uuid::new_v4(),
            uri: "maxx-browser://artifact/old".into(),
            mime_type: "image/png".into(),
            byte_length: 100,
            title: Some("Old screenshot".into()),
        };
        let current_screenshot = RuntimeArtifact {
            id: Uuid::new_v4(),
            uri: "maxx-browser://artifact/current".into(),
            mime_type: "image/png".into(),
            byte_length: 200,
            title: Some("Current screenshot".into()),
        };
        let mut child = ChatThread::new("Child".into(), ChatProvider::Codex, "default".into());
        child.last_turn_id = Some(current_turn);
        for (sequence, turn_id, artifact) in [
            (1, old_turn, old_screenshot.clone()),
            (2, current_turn, current_screenshot.clone()),
        ] {
            child.runtime_events.push(ProviderRuntimeEvent {
                schema_version: 1,
                id: Uuid::new_v4(),
                provider_instance_id: ChatProvider::Codex.default_instance_id(),
                thread_id: child.id,
                turn_id,
                item_id: None,
                request_id: None,
                sequence,
                occurred_at: AppleDate::now(),
                kind: RuntimeEventKind::tool(),
                payload: RuntimeEventPayload {
                    artifacts: Some(vec![artifact]),
                    ..Default::default()
                },
                native_reference: None,
            });
        }
        let now = AppleDate::now();
        let mut delegation = AgentDelegation {
            id: Uuid::new_v4(),
            agent_id: Uuid::new_v4(),
            child_thread_id: child.id,
            task: "Continue".into(),
            status: AgentDelegationStatus::Running,
            output: None,
            detail: None,
            artifacts: vec![old_screenshot],
            provider: ChatProvider::Codex,
            provider_instance_id: ChatProvider::Codex.default_instance_id(),
            model: "default".into(),
            effort: None,
            speed: None,
            agent_name: "Agent".into(),
            agent_instructions: String::new(),
            terminal_state: None,
            needs_attention: None,
            attempt: 2,
            parent_turn_id: None,
            created_at: now,
            updated_at: now,
        };

        reconcile_delegation(&mut delegation, Some(&child));

        assert_eq!(delegation.artifacts, vec![current_screenshot]);
    }

    #[test]
    fn availability_requires_the_snapshotted_default_profile() {
        let agent = AgentDefinition {
            id: Uuid::new_v4(),
            name: "Bob".into(),
            instructions: String::new(),
            provider: ChatProvider::Omp,
            model: "default".into(),
            effort: None,
            speed: None,
            color_hex: String::new(),
            emoji: None,
            image_path: None,
            created_at: AppleDate::now(),
            updated_at: AppleDate::now(),
        };
        let mut workspace = WorkspaceDocument::default();
        assert!(target_unavailable_reason(&workspace, &agent).is_none());
        workspace
            .provider_profiles
            .iter_mut()
            .find(|profile| profile.provider == ChatProvider::Omp)
            .unwrap()
            .is_enabled = false;
        assert!(target_unavailable_reason(&workspace, &agent)
            .unwrap()
            .contains("disabled"));
    }
}
