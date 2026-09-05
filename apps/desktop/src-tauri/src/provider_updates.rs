use crate::engine::launch::{launch_configuration, LaunchConfiguration};
use crate::state::AppState;
use maxx_core::contract::ChatProvider;
use maxx_core::persist::ProviderProfile;
use serde::Serialize;
use serde_json::Value;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use uuid::Uuid;

const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProviderUpdateState {
    UpToDate,
    Available,
    Unavailable,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUpdateStatus {
    #[serde(rename = "profileID")]
    pub profile_id: Uuid,
    pub state: ProviderUpdateState,
    pub current_version: Option<String>,
    pub latest_version: Option<String>,
    pub message: String,
}

struct CommandOutput {
    success: bool,
    stdout: String,
    text: String,
}

async fn configured_profile(state: &AppState, profile_id: Uuid) -> Result<ProviderProfile, String> {
    let workspace = state.workspace.lock().await;
    let mut profile = workspace
        .provider_profiles
        .iter()
        .find(|profile| profile.id == profile_id)
        .cloned()
        .ok_or_else(|| "Unknown provider profile".to_string())?;
    // Update checks need the same executable resolution as health checks,
    // including for a disabled-but-installed profile.
    profile.is_enabled = true;
    Ok(profile)
}

async fn run_cli(
    configuration: &LaunchConfiguration,
    arguments: &[&str],
    timeout: Duration,
) -> Result<CommandOutput, String> {
    let mut command = Command::new(&configuration.executable);
    command
        .args(arguments)
        .current_dir(&configuration.home)
        .env_clear()
        .envs(&configuration.environment)
        .env("CI", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(timeout, command.output())
        .await
        .map_err(|_| format!("{} timed out.", configuration.executable.display()))?
        .map_err(|error| {
            format!(
                "Could not run {}: {error}",
                configuration.executable.display()
            )
        })?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    Ok(CommandOutput {
        success: output.status.success(),
        stdout: stdout.trim().to_string(),
        text: format!("{stdout}\n{stderr}").trim().to_string(),
    })
}

fn version_token(text: &str) -> Option<String> {
    text.split_whitespace().find_map(|token| {
        let token = token.rsplit('/').next().unwrap_or(token);
        let token = token.trim_matches(|character: char| {
            !(character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '+'))
        });
        let token = token.strip_prefix('v').unwrap_or(token);
        (token
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_digit())
            && token.contains('.'))
        .then(|| token.to_string())
    })
}

async fn installed_version(configuration: &LaunchConfiguration) -> Option<String> {
    run_cli(configuration, &["--version"], CHECK_TIMEOUT)
        .await
        .ok()
        .and_then(|output| version_token(&output.text))
}

fn status(
    profile_id: Uuid,
    state: ProviderUpdateState,
    current_version: Option<String>,
    latest_version: Option<String>,
    message: impl Into<String>,
) -> ProviderUpdateStatus {
    ProviderUpdateStatus {
        profile_id,
        state,
        current_version,
        latest_version,
        message: message.into(),
    }
}

fn compared_status(
    profile_id: Uuid,
    current_version: Option<String>,
    latest_version: String,
) -> ProviderUpdateStatus {
    let normalized_latest = latest_version.trim_start_matches('v').to_string();
    let Some(current) = current_version.as_deref() else {
        return status(
            profile_id,
            ProviderUpdateState::Failed,
            None,
            Some(normalized_latest),
            "Could not read the installed harness version.",
        );
    };
    let available = current.trim_start_matches('v') != normalized_latest;
    if available {
        status(
            profile_id,
            ProviderUpdateState::Available,
            current_version,
            Some(normalized_latest),
            "An update is available.",
        )
    } else {
        status(
            profile_id,
            ProviderUpdateState::UpToDate,
            current_version,
            Some(normalized_latest),
            "This harness is up to date.",
        )
    }
}

fn value_string(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_string)
}

fn codex_status(
    profile_id: Uuid,
    current_version: Option<String>,
    output: &str,
) -> ProviderUpdateStatus {
    let Ok(report) = serde_json::from_str::<Value>(output) else {
        return status(
            profile_id,
            ProviderUpdateState::Failed,
            current_version,
            None,
            "Codex returned an unreadable update response.",
        );
    };
    // Doctor can fail unrelated checks (such as a non-interactive terminal).
    // Its update summary describes configuration health, not version availability.
    let update = &report["checks"]["updates.status"];
    let details = &update["details"];
    let latest_version = value_string(details, "latest version");
    if update["status"].as_str() == Some("ok") {
        let state = match details["latest version status"].as_str() {
            Some("newer version is available") => Some(ProviderUpdateState::Available),
            Some("current version is not older") => Some(ProviderUpdateState::UpToDate),
            _ => None,
        };
        if let Some(state) = state {
            return status(
                profile_id,
                state,
                current_version,
                latest_version,
                if state == ProviderUpdateState::Available {
                    "An update is available."
                } else {
                    "This harness is up to date."
                },
            );
        }
    } else if let Some(message) = value_string(update, "summary") {
        return status(
            profile_id,
            ProviderUpdateState::Failed,
            current_version,
            latest_version,
            message,
        );
    }
    status(
        profile_id,
        ProviderUpdateState::Failed,
        current_version,
        latest_version,
        "Codex did not report update availability.",
    )
}

fn grok_status(
    profile_id: Uuid,
    fallback_current_version: Option<String>,
    output: &str,
) -> ProviderUpdateStatus {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return status(
            profile_id,
            ProviderUpdateState::Failed,
            fallback_current_version,
            None,
            "Grok returned an unreadable update response.",
        );
    };
    if let Some(error) = value_string(&value, "error") {
        return status(
            profile_id,
            ProviderUpdateState::Failed,
            value_string(&value, "currentVersion").or(fallback_current_version),
            value_string(&value, "latestVersion"),
            error,
        );
    }
    let current = value_string(&value, "currentVersion").or(fallback_current_version);
    let latest = value_string(&value, "latestVersion");
    if value.get("updateAvailable").and_then(Value::as_bool) == Some(true) {
        status(
            profile_id,
            ProviderUpdateState::Available,
            current,
            latest,
            "An update is available.",
        )
    } else {
        status(
            profile_id,
            ProviderUpdateState::UpToDate,
            current,
            latest,
            "This harness is up to date.",
        )
    }
}

fn openclaw_status(
    profile_id: Uuid,
    current_version: Option<String>,
    output: &str,
) -> ProviderUpdateStatus {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return status(
            profile_id,
            ProviderUpdateState::Failed,
            current_version,
            None,
            "OpenClaw returned an unreadable update response.",
        );
    };
    let availability = &value["availability"];
    let latest = value_string(availability, "latestVersion");
    if availability.get("available").and_then(Value::as_bool) == Some(true) {
        status(
            profile_id,
            ProviderUpdateState::Available,
            current_version,
            latest,
            "An update is available on the configured channel.",
        )
    } else {
        status(
            profile_id,
            ProviderUpdateState::UpToDate,
            current_version,
            latest,
            "This harness is up to date on the configured channel.",
        )
    }
}

fn omp_status(
    profile_id: Uuid,
    current_version: Option<String>,
    output: &str,
) -> ProviderUpdateStatus {
    if let Some(latest_line) = output
        .lines()
        .find(|line| line.to_ascii_lowercase().contains("new version available"))
    {
        return status(
            profile_id,
            ProviderUpdateState::Available,
            current_version,
            latest_line
                .split_once(':')
                .and_then(|(_, value)| version_token(value)),
            "An update is available.",
        );
    }
    let normalized = output.to_ascii_lowercase();
    if normalized.contains("up to date") || normalized.contains("latest version") {
        return status(
            profile_id,
            ProviderUpdateState::UpToDate,
            current_version.clone(),
            current_version,
            "This harness is up to date.",
        );
    }
    status(
        profile_id,
        ProviderUpdateState::Failed,
        current_version,
        None,
        output
            .lines()
            .last()
            .unwrap_or("OMP did not report update availability."),
    )
}

fn hermes_status(
    profile_id: Uuid,
    current_version: Option<String>,
    output: &str,
) -> ProviderUpdateStatus {
    let normalized = output.to_ascii_lowercase();
    if normalized.contains("update available") || normalized.contains("behind origin/") {
        return status(
            profile_id,
            ProviderUpdateState::Available,
            current_version,
            None,
            "An update is available.",
        );
    }
    if normalized.contains("up to date") || normalized.contains("no update") {
        return status(
            profile_id,
            ProviderUpdateState::UpToDate,
            current_version.clone(),
            current_version,
            "This harness is up to date.",
        );
    }
    status(
        profile_id,
        ProviderUpdateState::Failed,
        current_version,
        None,
        output
            .lines()
            .last()
            .unwrap_or("Hermes did not report update availability."),
    )
}

fn release_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(CHECK_TIMEOUT)
        .user_agent("Maxx harness update checker")
        .build()
        .map_err(|error| format!("Could not create the update checker: {error}"))
}

async fn plain_release_version(url: &str) -> Result<String, String> {
    release_client()?
        .get(url)
        .send()
        .await
        .map_err(|error| format!("Could not check for updates: {error}"))?
        .error_for_status()
        .map_err(|error| format!("Could not check for updates: {error}"))?
        .text()
        .await
        .map(|text| text.trim().to_string())
        .map_err(|error| format!("Could not read the release response: {error}"))
}

async fn json_release_version(url: &str, key: &str) -> Result<String, String> {
    let value = release_client()?
        .get(url)
        .send()
        .await
        .map_err(|error| format!("Could not check for updates: {error}"))?
        .error_for_status()
        .map_err(|error| format!("Could not check for updates: {error}"))?
        .json::<Value>()
        .await
        .map_err(|error| format!("Could not read the release response: {error}"))?;
    value_string(&value, key)
        .ok_or_else(|| "The release response did not include a version.".to_string())
}

fn npm_package_for_executable(executable: &std::path::Path) -> Option<(String, String)> {
    let resolved = std::fs::canonicalize(executable).ok()?;
    let mut directory = resolved.parent();
    for _ in 0..8 {
        let candidate = directory?.join("package.json");
        if let Ok(contents) = std::fs::read_to_string(candidate) {
            if let Ok(value) = serde_json::from_str::<Value>(&contents) {
                if let (Some(name), Some(version)) = (
                    value.get("name").and_then(Value::as_str),
                    value.get("version").and_then(Value::as_str),
                ) {
                    return Some((name.to_string(), version.to_string()));
                }
            }
        }
        directory = directory?.parent();
    }
    None
}

async fn check_status(
    profile_id: Uuid,
    provider: ChatProvider,
    configuration: &LaunchConfiguration,
    current_version: Option<String>,
) -> ProviderUpdateStatus {
    match provider {
        ChatProvider::Codex => {
            match run_cli(configuration, &["doctor", "--json"], CHECK_TIMEOUT).await {
                Ok(output) => codex_status(profile_id, current_version, &output.stdout),
                Err(error) => status(
                    profile_id,
                    ProviderUpdateState::Failed,
                    current_version,
                    None,
                    error,
                ),
            }
        }
        ChatProvider::Claude => {
            match plain_release_version("https://downloads.claude.ai/claude-code-releases/latest")
                .await
            {
                Ok(latest) => compared_status(profile_id, current_version, latest),
                Err(error) => status(
                    profile_id,
                    ProviderUpdateState::Failed,
                    current_version,
                    None,
                    error,
                ),
            }
        }
        ChatProvider::Grok => match run_cli(
            configuration,
            &["update", "--check", "--json"],
            CHECK_TIMEOUT,
        )
        .await
        {
            Ok(output) => grok_status(profile_id, current_version, &output.text),
            Err(error) => status(
                profile_id,
                ProviderUpdateState::Failed,
                current_version,
                None,
                error,
            ),
        },
        ChatProvider::Openclaw => match run_cli(
            configuration,
            &["update", "status", "--json"],
            CHECK_TIMEOUT,
        )
        .await
        {
            Ok(output) => openclaw_status(profile_id, current_version, &output.text),
            Err(error) => status(
                profile_id,
                ProviderUpdateState::Failed,
                current_version,
                None,
                error,
            ),
        },
        ChatProvider::Opencode => {
            match json_release_version(
                "https://api.github.com/repos/anomalyco/opencode/releases/latest",
                "tag_name",
            )
            .await
            {
                Ok(latest) => compared_status(profile_id, current_version, latest),
                Err(error) => status(
                    profile_id,
                    ProviderUpdateState::Failed,
                    current_version,
                    None,
                    error,
                ),
            }
        }
        ChatProvider::Omp => {
            match run_cli(configuration, &["update", "--check"], CHECK_TIMEOUT).await {
                Ok(output) => omp_status(profile_id, current_version, &output.text),
                Err(error) => status(
                    profile_id,
                    ProviderUpdateState::Failed,
                    current_version,
                    None,
                    error,
                ),
            }
        }
        ChatProvider::Hermes => {
            match run_cli(configuration, &["update", "--check"], CHECK_TIMEOUT).await {
                Ok(output) => hermes_status(profile_id, current_version, &output.text),
                Err(error) => status(
                    profile_id,
                    ProviderUpdateState::Failed,
                    current_version,
                    None,
                    error,
                ),
            }
        }
        ChatProvider::Cursor => status(
            profile_id,
            ProviderUpdateState::Unavailable,
            current_version,
            None,
            "Cursor does not expose a read-only update check.",
        ),
        ChatProvider::Pi => {
            let Some((package, package_version)) =
                npm_package_for_executable(&configuration.executable)
            else {
                return status(
                    profile_id,
                    ProviderUpdateState::Unavailable,
                    current_version,
                    None,
                    "This Pi installation does not expose a read-only update check.",
                );
            };
            let package_path = package.replace('/', "%2F");
            let url = format!("https://registry.npmjs.org/{package_path}/latest");
            match json_release_version(&url, "version").await {
                Ok(latest) => compared_status(
                    profile_id,
                    current_version.or(Some(package_version)),
                    latest,
                ),
                Err(error) => status(
                    profile_id,
                    ProviderUpdateState::Failed,
                    current_version,
                    None,
                    error,
                ),
            }
        }
    }
}

pub async fn provider_update_status(
    state: Arc<AppState>,
    profile_id: Uuid,
) -> Result<ProviderUpdateStatus, String> {
    let profile = configured_profile(&state, profile_id).await?;
    let configuration = match launch_configuration(&profile) {
        Ok(configuration) => configuration,
        Err(message) => {
            return Ok(status(
                profile_id,
                ProviderUpdateState::Unavailable,
                None,
                None,
                message,
            ))
        }
    };
    let current_version = installed_version(&configuration).await;
    Ok(check_status(
        profile_id,
        profile.provider,
        &configuration,
        current_version,
    )
    .await)
}

fn update_arguments(provider: ChatProvider) -> &'static [&'static str] {
    match provider {
        ChatProvider::Codex => &["update"],
        ChatProvider::Claude => &["update"],
        ChatProvider::Grok => &["update"],
        ChatProvider::Cursor => &["update"],
        ChatProvider::Openclaw => &["update", "--yes", "--json"],
        ChatProvider::Opencode => &["upgrade"],
        ChatProvider::Pi => &["update", "--self"],
        ChatProvider::Omp => &["update"],
        ChatProvider::Hermes => &["update", "--yes"],
    }
}

fn concise_output(output: &str) -> String {
    const LIMIT: usize = 800;
    let trimmed = output.trim();
    if trimmed.chars().count() <= LIMIT {
        return trimmed.to_string();
    }
    let suffix = trimmed
        .chars()
        .rev()
        .take(LIMIT)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    format!("…{suffix}")
}

pub async fn update_provider(
    state: Arc<AppState>,
    profile_id: Uuid,
) -> Result<ProviderUpdateStatus, String> {
    let profile = configured_profile(&state, profile_id).await?;
    let configuration = launch_configuration(&profile)?;
    let before = installed_version(&configuration).await;
    let output = run_cli(
        &configuration,
        update_arguments(profile.provider),
        UPDATE_TIMEOUT,
    )
    .await?;
    if !output.success {
        let detail = concise_output(&output.text);
        return Ok(status(
            profile_id,
            ProviderUpdateState::Failed,
            before,
            None,
            if detail.is_empty() {
                format!("{} update failed.", profile.provider.display_name())
            } else {
                detail
            },
        ));
    }
    let current = installed_version(&configuration).await.or(before);
    Ok(status(
        profile_id,
        ProviderUpdateState::UpToDate,
        current.clone(),
        current,
        format!("{} is up to date.", profile.provider.display_name()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::os::unix::fs::PermissionsExt;

    fn id() -> Uuid {
        Uuid::nil()
    }

    #[test]
    fn extracts_versions_from_supported_cli_formats() {
        assert_eq!(version_token("codex-cli 0.153.2"), Some("0.153.2".into()));
        assert_eq!(version_token("omp/18.1.9"), Some("18.1.9".into()));
        assert_eq!(
            version_token("Hermes Agent v0.20.0 (2026.8.3)"),
            Some("0.20.0".into())
        );
        assert_eq!(
            version_token("2026.08.11-e8db854"),
            Some("2026.08.11-e8db854".into())
        );
    }

    fn codex_report(version_status: &str) -> Value {
        serde_json::json!({
            "schemaVersion": 1,
            "overallStatus": "fail",
            "checks": {
                "terminal.env": { "status": "fail", "summary": "TERM=dumb" },
                "updates.status": {
                    "status": "ok",
                    "summary": "update configuration is locally consistent",
                    "details": {
                        "cached latest version": "0.150.1",
                        "latest version": "0.153.4",
                        "latest version status": version_status
                    }
                }
            }
        })
    }

    #[test]
    fn codex_configuration_success_uses_live_version_details() {
        for (current, detail, expected) in [
            (
                "0.153.2",
                "newer version is available",
                ProviderUpdateState::Available,
            ),
            (
                "0.153.4",
                "current version is not older",
                ProviderUpdateState::UpToDate,
            ),
            (
                "0.154.0",
                "current version is not older",
                ProviderUpdateState::UpToDate,
            ),
        ] {
            let result = codex_status(
                id(),
                Some(current.into()),
                &codex_report(detail).to_string(),
            );
            assert_eq!(result.state, expected);
            assert_eq!(result.current_version.as_deref(), Some(current));
            assert_eq!(result.latest_version.as_deref(), Some("0.153.4"));
        }
    }

    #[test]
    fn codex_does_not_treat_missing_or_failed_update_checks_as_current() {
        for output in [
            "not JSON".to_string(),
            "{}".into(),
            codex_report("unavailable").to_string(),
        ] {
            assert_eq!(
                codex_status(id(), Some("0.153.4".into()), &output).state,
                ProviderUpdateState::Failed
            );
        }
        let mut report = codex_report("current version is not older");
        report["checks"]["updates.status"]["status"] = "fail".into();
        report["checks"]["updates.status"]["summary"] = "Could not check for updates".into();
        let result = codex_status(id(), Some("0.153.4".into()), &report.to_string());
        assert_eq!(result.state, ProviderUpdateState::Failed);
        assert_eq!(result.message, "Could not check for updates");
    }

    #[tokio::test]
    async fn codex_check_reads_json_stdout_despite_stderr_and_unrelated_failure() {
        let directory = std::env::temp_dir().join(format!("maxx-codex-check-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let executable = directory.join("codex");
        std::fs::write(&executable, format!(
            "#!/bin/sh\n[ \"$1\" = doctor ] && [ \"$2\" = --json ] || exit 2\ncat <<'REPORT'\n{}\nREPORT\necho 'diagnostic on stderr' >&2\nexit 1\n",
            codex_report("current version is not older")
        )).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        let configuration = LaunchConfiguration {
            executable,
            home: directory.clone(),
            environment: HashMap::from([("PATH".into(), "/usr/bin:/bin".into())]),
        };
        let result = check_status(
            id(),
            ChatProvider::Codex,
            &configuration,
            Some("0.153.4".into()),
        )
        .await;
        assert_eq!(result.state, ProviderUpdateState::UpToDate);
        assert_eq!(result.latest_version.as_deref(), Some("0.153.4"));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn parses_structured_grok_and_openclaw_checks() {
        let grok = grok_status(
            id(),
            None,
            r#"{"currentVersion":"1.0.18","latestVersion":"1.0.19","updateAvailable":true,"error":null}"#,
        );
        assert_eq!(grok.state, ProviderUpdateState::Available);
        assert_eq!(grok.latest_version.as_deref(), Some("1.0.19"));

        let openclaw = openclaw_status(
            id(),
            Some("2026.7.1-2".into()),
            r#"{"availability":{"available":true,"latestVersion":"2026.9.1"}}"#,
        );
        assert_eq!(openclaw.state, ProviderUpdateState::Available);
        assert_eq!(openclaw.latest_version.as_deref(), Some("2026.9.1"));
    }

    #[test]
    fn uses_each_harness_owned_updater_without_a_shell() {
        assert_eq!(update_arguments(ChatProvider::Codex), &["update"]);
        assert_eq!(update_arguments(ChatProvider::Claude), &["update"]);
        assert_eq!(update_arguments(ChatProvider::Grok), &["update"]);
        assert_eq!(update_arguments(ChatProvider::Cursor), &["update"]);
        assert_eq!(
            update_arguments(ChatProvider::Openclaw),
            &["update", "--yes", "--json"]
        );
        assert_eq!(update_arguments(ChatProvider::Opencode), &["upgrade"]);
        assert_eq!(update_arguments(ChatProvider::Pi), &["update", "--self"]);
        assert_eq!(update_arguments(ChatProvider::Omp), &["update"]);
        assert_eq!(update_arguments(ChatProvider::Hermes), &["update", "--yes"]);
    }

    #[test]
    fn discovers_the_installed_pi_package_instead_of_assuming_one_distribution() {
        let directory = std::env::temp_dir().join(format!("maxx-pi-package-{}", Uuid::new_v4()));
        let executable = directory.join("dist/bundle/cli.js");
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(&executable, "").unwrap();
        std::fs::write(
            directory.join("package.json"),
            r#"{"name":"@example/pi-coding-agent","version":"9.8.7"}"#,
        )
        .unwrap();

        assert_eq!(
            npm_package_for_executable(&executable),
            Some(("@example/pi-coding-agent".into(), "9.8.7".into()))
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn executes_an_updater_directly_with_the_profile_environment() {
        let directory =
            std::env::temp_dir().join(format!("maxx-provider-update-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let executable = directory.join("fake-codex");
        let result_path = directory.join("result");
        std::fs::write(
            &executable,
            "#!/bin/sh\nprintf '%s' \"$1\" > \"$MAXX_FAKE_UPDATE_RESULT\"\n",
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).unwrap();
        let configuration = LaunchConfiguration {
            executable,
            home: directory.clone(),
            environment: HashMap::from([
                ("PATH".into(), "/usr/bin:/bin".into()),
                (
                    "MAXX_FAKE_UPDATE_RESULT".into(),
                    result_path.to_string_lossy().to_string(),
                ),
            ]),
        };

        let output = run_cli(&configuration, &["update"], Duration::from_secs(2))
            .await
            .unwrap();

        assert!(output.success);
        assert_eq!(std::fs::read_to_string(result_path).unwrap(), "update");
        std::fs::remove_dir_all(directory).unwrap();
    }
}
