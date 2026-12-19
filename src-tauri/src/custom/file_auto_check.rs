//! Automatic file-update check that keeps working while the app is in the
//! background.
//!
//! The check used to be a `setTimeout` chain owned by the Webview, which the
//! platform throttles (or freezes outright) as soon as the app leaves the
//! foreground. Moving the schedule and the tree walk into a Tokio service makes
//! the feature independent of the Webview: the process keeps its service lock on
//! Android for as long as [`crate::custom::mobile_keepalive`] holds the foreground
//! service, and the walk talks to the server through the same
//! `list_directory` / `get_document` backend paths the
//! interactive UI uses.
//!
//! # Division of labour with the frontend
//!
//! One native pipeline serves both modes: list the server tree, compare each
//! document's digest with the local copy, produce the pending plan, then apply
//! it. The automatic mode applies the plan itself when the user enabled
//! "download updates immediately" and removes local files the server no longer
//! lists, so the download root mirrors the server. The manual mode returns the
//! plan to the Webview, which shows the conflict prompt, records the check
//! history and asks before applying; the confirmed plan then goes back through
//! the same native apply path. Lists of inaccessible folders are simply skipped
//! and are left untouched locally. When the server provides protocol-32
//! effective masks, the walk skips operations those masks deny; without a mask,
//! only an actual download refusal is treated as a document denial. Refused
//! documents receive a recognizable local placeholder when a download actually
//! fails; later checks retry and replace it once access is restored. A
//! mask-denied document stays out of local updates until its mask grants content
//! access again.
//!
//! # Freshness
//!
//! The comparison is server SHA-256 against the local file's SHA-256, computed
//! from disk. Nothing is cached across runs, so the first check after a cold
//! start is as accurate as any other one.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

use cfms_core::constants::effective_op::{LIST_DIRECTORY, READ_CONTENT};

use crate::AppHandleState;

/// Emitted with a [`FileAutoCheckReport`] whenever a background check finishes.
pub const CHECK_EVENT: &str = "cfms:file-auto-check";

/// Emitted with a [`FileAutoCheckSchedule`] when the Rust-side timer moves.
pub const SCHEDULE_EVENT: &str = "cfms:file-auto-check-schedule";

/// Emitted with an [`ExtensionCheckHistoryRecord`] when an extension-initiated
/// quiet check finishes, so it can be written to the check history.
pub const EXTENSION_CHECK_HISTORY_EVENT: &str = "cfms:extension-check-history";

/// Upper bound on the items listed per category in one history record.
const HISTORY_RECORD_ITEM_MAX: usize = 50;

/// How often the scheduler re-reads its inputs on its own (milliseconds).
///
/// Settings changes and manual checks arrive through [`FileAutoCheckRuntime`]
/// without waiting for this; the tick only bounds how long a missed signal or a
/// login/logout can go unnoticed.
const IDLE_TICK_MS: i64 = 10_000;

/// Upper bound on the number of directory levels the walk descends into.
const MAX_WALK_DEPTH: usize = 20;

/// Pause between directory listings, mirroring the interactive check so the
/// server is not hit with a burst of requests from a background task.
const DIRECTORY_DELAY_MS: u64 = 200;

/// Downloads queued per burst before pausing (mirrors the sync engine).
const DOWNLOAD_BATCH_SIZE: usize = 25;

/// Pause between download bursts (mirrors the sync engine).
const DOWNLOAD_BATCH_DELAY_MS: u64 = 2_500;

/// How long one update application waits for its transfer tasks to settle.
const DOWNLOAD_SETTLE_TIMEOUT_MS: u64 = 300_000;

/// Poll interval while waiting for those transfer tasks.
const DOWNLOAD_SETTLE_POLL_MS: u64 = 250;

/// Pause before retrying a check that failed for a transient reason.
const RETRY_AFTER_FAILURE_MS: i64 = 120_000;

/// Pause before the very first check when "check once at startup" is enabled.
const STARTUP_CHECK_DELAY_MS: i64 = 5_000;

/// SHA-256 of the empty byte string — the digest every zero-byte file has.
const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const EMPTY_FOLDER_MARKER: &str = ".cfms-empty-folder";
const FOLDER_HOLDUP_MARKER: &str = ".cfms-folder-holdup";
/// A local stand-in written when the server refuses a document's content. It is
/// deliberately not empty: that makes it distinguishable from a real zero-byte
/// document and makes the next check retry it even after a restart.
const DENIED_PLACEHOLDER: &str =
    "CFMS placeholder: this document's content is not readable by the current account.";

/// One server document that is missing locally or superseded by a newer
/// revision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAutoCheckItem {
    /// Server document ID.
    pub id: String,
    /// Display title of the document.
    pub title: String,
    /// Download-root-relative path, which is also the display path.
    pub path: String,
    /// Server SHA-256 digest of the new revision, when the server provides one.
    pub sha256: Option<String>,
    /// Whether a local file already occupies `path` (a replacement) rather than
    /// the document being new locally.
    pub existed_locally: bool,
    /// Where an older build downloaded this document before nested paths were
    /// preserved. Used once to migrate that flat file to `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_path: Option<String>,
}

/// One document the current account cannot read.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAutoCheckDeniedItem {
    pub id: String,
    pub title: String,
    /// Download-root-relative path.
    pub path: String,
}

/// Result of one background check.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAutoCheckReport {
    /// Folder the check was limited to, or `None` for the whole download root.
    pub scope_path: Option<String>,
    /// The documents the current account cannot read.
    pub denied_items: Vec<FileAutoCheckDeniedItem>,
    /// Account the check ran for, so the UI never attributes it to another user.
    pub account: String,
    /// Server the check ran against, so same-named accounts stay separated.
    pub server_address: String,
    /// When the walk finished (Unix milliseconds).
    pub checked_at: i64,
    /// When the next check is due (Unix milliseconds).
    pub next_check_at: i64,
    /// Number of outdated documents found.
    pub outdated: u32,
    /// Documents the current account cannot read.
    pub denied: u32,
    /// Folders visited.
    pub dirs: u32,
    /// Documents inspected.
    pub docs: u32,
    /// The outdated documents themselves.
    pub items: Vec<FileAutoCheckItem>,
    /// Local files absent from every successfully checked server directory.
    pub deletions: Vec<String>,
    /// Local files deleted as part of this automatic check.
    pub deleted: u32,
    /// Whether the deletion candidates in `deletions` were already handled.
    pub deletions_applied: bool,
    /// Whether "download updates immediately" was enabled for this run.
    pub auto_download: bool,
    /// Documents queued for download by this run.
    pub downloaded: u32,
    /// Documents the download queue refused for a reason other than access.
    pub download_failed: u32,
    /// Documents left untouched by the "skip" overwrite strategy.
    pub skipped: u32,
    /// Local files moved from their old flattened path to the current path.
    pub moved: u32,
    /// Per-document result of the automatic application, when it ran.
    pub results: Vec<FileUpdateItemResult>,
}

/// Timer state handed to the frontend so the countdown survives navigation.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAutoCheckSchedule {
    /// When the last check finished (Unix milliseconds), or `0`.
    pub last_check_at: i64,
    /// When the next check is due (Unix milliseconds), or `0` when idle.
    pub next_check_at: i64,
}

/// Full scheduler state as returned by `get_file_auto_check_state`.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAutoCheckState {
    /// Most recent completed report, if any.
    pub report: Option<FileAutoCheckReport>,
    /// Current timer state.
    pub schedule: FileAutoCheckSchedule,
}

/// Who started an extension check, carried into its history record.
#[derive(Debug, Clone)]
pub struct ExtensionCheckSource {
    pub extension_id: String,
    pub task_id: Option<String>,
}

/// Standardized check-history record for extension-initiated checks.
///
/// This is the contract between the host and the history log: the same shape
/// is produced for scheduled checks and scheduled synchronizations.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCheckHistoryRecord {
    pub schema_version: u32,
    pub extension_id: String,
    pub task_id: Option<String>,
    pub account: String,
    pub server_address: String,
    /// When the check finished (Unix milliseconds).
    pub checked_at: i64,
    /// `true` when no document needed an update.
    pub no_updates: bool,
    pub scope: ExtensionCheckHistoryScope,
    pub updates: ExtensionCheckHistoryUpdates,
    pub denied: ExtensionCheckHistoryDenied,
    pub dirs: u32,
    pub docs: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCheckHistoryScope {
    /// `all` or `folder`.
    pub kind: &'static str,
    pub folder_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCheckHistoryUpdates {
    pub count: u32,
    pub items: Vec<ExtensionCheckHistoryUpdateItem>,
    /// Updates beyond the listed items.
    pub hidden: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCheckHistoryUpdateItem {
    pub id: String,
    pub title: String,
    pub path: String,
    /// `added` or `modified`.
    pub kind: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCheckHistoryDenied {
    pub count: u32,
    pub items: Vec<FileAutoCheckDeniedItem>,
    pub hidden: u32,
}

impl ExtensionCheckHistoryRecord {
    fn from_report(source: ExtensionCheckSource, report: &FileAutoCheckReport) -> Self {
        let update_items: Vec<_> = report
            .items
            .iter()
            .take(HISTORY_RECORD_ITEM_MAX)
            .map(|item| ExtensionCheckHistoryUpdateItem {
                id: item.id.clone(),
                title: item.title.clone(),
                path: item.path.clone(),
                kind: if item.existed_locally {
                    "modified"
                } else {
                    "added"
                },
            })
            .collect();
        let denied_items: Vec<_> = report
            .denied_items
            .iter()
            .take(HISTORY_RECORD_ITEM_MAX)
            .cloned()
            .collect();
        Self {
            schema_version: 1,
            extension_id: source.extension_id,
            task_id: source.task_id,
            account: report.account.clone(),
            server_address: report.server_address.clone(),
            checked_at: report.checked_at,
            no_updates: report.outdated == 0,
            scope: ExtensionCheckHistoryScope {
                kind: if report.scope_path.is_some() {
                    "folder"
                } else {
                    "all"
                },
                folder_path: report.scope_path.clone(),
            },
            updates: ExtensionCheckHistoryUpdates {
                count: report.outdated,
                hidden: report.items.len().saturating_sub(update_items.len()) as u32,
                items: update_items,
            },
            denied: ExtensionCheckHistoryDenied {
                count: report.denied,
                hidden: report.denied_items.len().saturating_sub(denied_items.len()) as u32,
                items: denied_items,
            },
            dirs: report.dirs,
            docs: report.docs,
        }
    }
}

#[derive(Debug, Clone)]
pub struct FileAutoCheckScope {
    pub folder_id: Option<String>,
    pub path_parts: Vec<String>,
}

/// One plan handed back to the UI after a manual check.
///
/// The interactive flow checks with the same engine as the background
/// service, then waits for the user to confirm the updates. The request names
/// the exact documents and deletions the user confirmed; the download or
/// deletion still happens through the backend, so the interactive and
/// automatic runs share one executor.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyFileUpdatesRequest {
    /// Account that produced this plan. Confirmed plans cannot cross accounts.
    #[serde(default)]
    pub account: Option<String>,
    /// Server that produced this plan.
    #[serde(default)]
    pub server_address: Option<String>,
    #[serde(default)]
    pub items: Vec<FileAutoCheckItem>,
    #[serde(default)]
    pub deletions: Vec<String>,
    /// Per-document overwrite decisions from the conflict dialog.
    #[serde(default)]
    pub strategies: HashMap<String, String>,
    /// Whether the user confirmed deleting local files the server no longer lists.
    #[serde(default)]
    pub delete_stale: bool,
}

/// Counts and task handles from one update application.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileUpdateApplyResult {
    /// Documents that were absent locally and are now queued.
    pub queued: u32,
    /// Documents that replaced an existing local copy and are now queued.
    pub updated: u32,
    /// Documents left untouched by the "skip" overwrite strategy.
    pub skipped: u32,
    /// Documents the server refused to hand over.
    pub denied: u32,
    /// Documents the download queue refused for another reason.
    pub failed: u32,
    /// Local files removed because the server no longer lists them.
    pub deleted: u32,
    /// Local files moved from their old flattened path to the current path.
    pub moved: u32,
    /// Per-document result of this application.
    pub results: Vec<FileUpdateItemResult>,
    /// Download task IDs created by this run, for completion tracking.
    pub task_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileUpdateItemStatus {
    /// A new local file was queued for download.
    Queued,
    /// An existing local file was replaced and queued for download.
    Updated,
    /// The overwrite strategy left the local file untouched.
    Skipped,
    /// The server refused to provide the document.
    Denied,
    /// The download queue refused the request for another reason.
    Failed,
    /// The local copy already matches the server revision.
    Current,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileUpdateItemResult {
    pub id: String,
    pub path: String,
    pub status: FileUpdateItemStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// This item's legacy flat file was moved to the current path.
    pub moved: bool,
}

#[derive(Debug, Clone, Default)]
struct ApplyOutcome {
    queued: u32,
    updated: u32,
    skipped: u32,
    denied: u32,
    failed: u32,
    moved: u32,
    denied_items: Vec<FileAutoCheckDeniedItem>,
    task_ids: Vec<String>,
    results: Vec<FileUpdateItemResult>,
}

/// Live scheduler state shared between the service, the IPC commands and the
/// preference writer.
#[derive(Debug)]
pub struct FileAutoCheckRuntime {
    report: Mutex<Option<FileAutoCheckReport>>,
    last_check_at: AtomicI64,
    next_check_at: AtomicI64,
    check_lock: tokio::sync::Mutex<()>,
    /// Set by the frontend after a manual check so the countdown restarts.
    rebase_requested: AtomicBool,
    /// Set by the preference writer so the next loop re-reads settings.
    settings_changed: AtomicBool,
    /// Wakes the scheduler out of its sleep (settings changed, rebase, ...).
    wake: tokio::sync::Notify,
}

impl Default for FileAutoCheckRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl FileAutoCheckRuntime {
    pub fn new() -> Self {
        Self {
            report: Mutex::new(None),
            last_check_at: AtomicI64::new(0),
            next_check_at: AtomicI64::new(0),
            check_lock: tokio::sync::Mutex::new(()),
            rebase_requested: AtomicBool::new(false),
            settings_changed: AtomicBool::new(false),
            wake: tokio::sync::Notify::new(),
        }
    }

    /// Snapshot for the frontend.
    pub fn state(&self) -> FileAutoCheckState {
        FileAutoCheckState {
            report: self.report.lock().ok().and_then(|report| report.clone()),
            schedule: self.schedule(),
        }
    }

    /// Current timer state.
    pub fn schedule(&self) -> FileAutoCheckSchedule {
        FileAutoCheckSchedule {
            last_check_at: self.last_check_at.load(Ordering::Relaxed),
            next_check_at: self.next_check_at.load(Ordering::Relaxed),
        }
    }

    /// Wake the scheduler because the settings it reads may have changed.
    pub fn notify_settings_changed(&self) {
        self.settings_changed.store(true, Ordering::SeqCst);
        self.wake.notify_one();
    }

    /// Ask the scheduler to restart its countdown from now.
    ///
    /// Used after a manual check, which does not move the timer itself: the
    /// timer has to agree with what the user just did, or the countdown would
    /// fire a second check moments later.
    pub fn request_rebase(&self) {
        self.rebase_requested.store(true, Ordering::SeqCst);
        self.wake.notify_one();
    }

    fn take_rebase(&self) -> bool {
        self.rebase_requested.swap(false, Ordering::SeqCst)
    }

    fn take_settings_changed(&self) -> bool {
        self.settings_changed.swap(false, Ordering::SeqCst)
    }

    fn set_schedule(&self, last_check_at: i64, next_check_at: i64) {
        self.last_check_at.store(last_check_at, Ordering::Relaxed);
        self.next_check_at.store(next_check_at, Ordering::Relaxed);
    }

    /// Drop the published report and countdown (sign-out, feature disabled).
    fn clear(&self) {
        if let Ok(mut report) = self.report.lock() {
            *report = None;
        }
        self.set_schedule(0, 0);
    }

    fn store_report(&self, report: FileAutoCheckReport) {
        if let Ok(mut stored) = self.report.lock() {
            *stored = Some(report);
        }
    }
}

/// Settings the scheduler needs, re-read from the encrypted preference file.
#[derive(Debug, Clone)]
pub struct AutoCheckSettings {
    /// Account whose preferences were read.
    pub username: String,
    /// Server whose preferences were read.
    pub server_address: String,
    pub enabled: bool,
    pub interval_minutes: u32,
    pub auto_download: bool,
    pub detect_on_startup: bool,
    pub overwrite_strategy: String,
    pub git_tracking: bool,
}

impl AutoCheckSettings {
    fn interval_ms(&self) -> i64 {
        // Keep the same bounds the settings UI enforces (5 minutes – 24 hours).
        i64::from(self.interval_minutes.clamp(5, 24 * 60)) * 60_000
    }
}

/// Read the automatic-check preferences for the signed-in account.
///
/// Returns `None` while signed out, when the preference DEK is unavailable, or
/// when the file cannot be decrypted — the caller treats all of those as "no
/// background checking right now".
async fn read_settings(app: &AppHandle) -> Option<AutoCheckSettings> {
    let state = app.state::<AppHandleState>();
    let username = state.inner.username.read().await.clone()?;
    let server_address = state.inner.server_address.read().await.clone()?;
    let load =
        match crate::commands::load_fork_account_preferences(&state.inner, &state.app_data_dir)
            .await
        {
            Ok(Some(preferences)) => preferences,
            Ok(None) => return None,
            Err(error) => {
                tracing::warn!("Failed to load automatic file-check preferences: {error}");
                return None;
            }
        };

    Some(AutoCheckSettings {
        username,
        server_address,
        enabled: load.file_auto_update_enabled,
        interval_minutes: load.file_auto_update_interval_minutes,
        auto_download: load.file_auto_update_auto_download,
        detect_on_startup: load.file_auto_detect_on_startup,
        overwrite_strategy: load.sync_overwrite_strategy,
        git_tracking: load.sync_git_tracking_enabled,
    })
}

/// Whether a session is active.
async fn is_logged_in(app: &AppHandle) -> bool {
    let state = app.state::<AppHandleState>();
    state.inner.token.read().await.is_some()
}

/// Sleep for `ms`, waking early when the scheduler is signalled.
///
/// Returns `true` when the service was asked to shut down.
async fn sleep_or_wake(
    runtime: &FileAutoCheckRuntime,
    shutdown: &mut watch::Receiver<bool>,
    ms: i64,
) -> bool {
    if *shutdown.borrow() {
        return true;
    }

    tokio::select! {
        changed = shutdown.changed() => changed.is_err() || *shutdown.borrow(),
        () = runtime.wake.notified() => false,
        () = tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)) => false,
    }
}

/// The background file-update check service.
///
/// Runs for the lifetime of the process (or until [`crate::AppHandleState`]'s
/// service manager shuts it down) and:
///
/// * keeps the Android foreground service in sync with the user's setting, so
///   the process is not frozen while the app is backgrounded;
/// * runs the recursive comparison on the configured interval;
/// * downloads the changes itself when "download updates immediately" is on;
/// * publishes both the schedule and the result as events.
pub async fn run(app: AppHandle, mut shutdown: watch::Receiver<bool>) {
    let mut settings: Option<AutoCheckSettings> = None;
    let mut settings_read_at: i64 = 0;
    let mut next_check_at: Option<i64> = None;
    let mut startup_check_done = false;
    let mut keepalive_running = false;

    loop {
        if *shutdown.borrow() {
            break;
        }

        // The managed state is installed after the service manager is created;
        // wait for it instead of panicking on a cold start.
        if app.try_state::<AppHandleState>().is_none() {
            if tokio::select! {
                changed = shutdown.changed() => changed.is_err() || *shutdown.borrow(),
                () = tokio::time::sleep(Duration::from_millis(250)) => false,
            } {
                break;
            }
            continue;
        }
        let runtime = Arc::clone(&app.state::<AppHandleState>().custom.file_auto_check);

        let identity = {
            let state = app.state::<AppHandleState>();
            (
                state.inner.username.read().await.clone(),
                state.inner.server_address.read().await.clone(),
            )
        };
        let identity_changed = settings.as_ref().is_some_and(|current| {
            identity.0.as_deref() != Some(current.username.as_str())
                || identity.1.as_deref() != Some(current.server_address.as_str())
        });
        if identity_changed {
            settings = None;
            settings_read_at = 0;
            next_check_at = None;
            startup_check_done = false;
            runtime.clear();
            emit_schedule(&app, &runtime);
        }

        let now = now_ms();
        let settings_changed = runtime.take_settings_changed();
        let previous_interval = settings.as_ref().map(AutoCheckSettings::interval_ms);
        if settings.is_none() || settings_changed || now - settings_read_at >= 60_000 {
            if let Some(fresh) = read_settings(&app).await {
                settings = Some(fresh);
            }
            settings_read_at = now;
        }
        if settings_changed
            && next_check_at.is_some()
            && let Some(current) = settings.as_ref()
            && previous_interval != Some(current.interval_ms())
        {
            let last = runtime.last_check_at.load(Ordering::Relaxed);
            let due = if last > 0 {
                (last + current.interval_ms()).max(now)
            } else {
                now + current.interval_ms()
            };
            next_check_at = Some(due);
            runtime.set_schedule(last, due);
            emit_schedule(&app, &runtime);
        }

        let logged_in = is_logged_in(&app).await;
        if !logged_in {
            // Never let the next account inherit the previous account's cached
            // settings (its username and server are part of the report).
            settings = None;
            settings_read_at = 0;
        }
        let active = logged_in && settings.as_ref().is_some_and(|s| s.enabled);

        if active != keepalive_running {
            if active {
                crate::custom::mobile_keepalive::start(&app).await;
            } else {
                crate::custom::mobile_keepalive::stop(&app).await;
                // Signed out or the feature switched off: the schedule and the
                // report belong to a session that no longer exists.
                next_check_at = None;
                startup_check_done = false;
                runtime.clear();
                emit_schedule(&app, &runtime);
            }
            keepalive_running = active;
        }

        if !active {
            // Idle until checking becomes possible again.
            if sleep_or_wake(&runtime, &mut shutdown, IDLE_TICK_MS).await {
                break;
            }
            continue;
        }

        let Some(current) = settings.clone() else {
            if sleep_or_wake(&runtime, &mut shutdown, IDLE_TICK_MS).await {
                break;
            }
            continue;
        };

        let now = now_ms();

        if runtime.take_rebase() {
            next_check_at = Some(now + current.interval_ms());
            runtime.set_schedule(now, now + current.interval_ms());
            emit_schedule(&app, &runtime);
        }

        let due_at = match next_check_at {
            Some(due_at) => due_at,
            None => {
                let delay = if current.detect_on_startup && !startup_check_done {
                    STARTUP_CHECK_DELAY_MS
                } else {
                    current.interval_ms()
                };
                let due_at = now + delay;
                next_check_at = Some(due_at);
                runtime.set_schedule(now, due_at);
                emit_schedule(&app, &runtime);
                due_at
            }
        };

        if now < due_at {
            let wait = (due_at - now).min(IDLE_TICK_MS);
            if sleep_or_wake(&runtime, &mut shutdown, wait).await {
                break;
            }
            continue;
        }

        startup_check_done = true;
        match perform_check(&app, &current, true, None, true).await {
            Ok(mut report) => {
                let finished_at = now_ms();
                let next = finished_at + current.interval_ms();
                report.checked_at = finished_at;
                report.next_check_at = next;
                runtime.store_report(report.clone());
                runtime.set_schedule(finished_at, next);
                next_check_at = Some(next);
                let _ = app.emit(CHECK_EVENT, &report);
                emit_schedule(&app, &runtime);
            }
            Err(error) => {
                tracing::warn!("Automatic file-update check failed: {error}");
                let next = now_ms() + RETRY_AFTER_FAILURE_MS.min(current.interval_ms());
                runtime.set_schedule(runtime.last_check_at.load(Ordering::Relaxed), next);
                next_check_at = Some(next);
                emit_schedule(&app, &runtime);
            }
        }

        // Settings may have been edited while the walk was running.
        settings = read_settings(&app).await;
        settings_read_at = now_ms();
    }

    crate::custom::mobile_keepalive::stop(&app).await;
    tracing::info!("Automatic file-update check service stopped");
}

fn emit_schedule(app: &AppHandle, runtime: &FileAutoCheckRuntime) {
    let _ = app.emit(SCHEDULE_EVENT, &runtime.schedule());
}

/// Walk the server tree and compare it against the local download root,
/// optionally applying the staged updates and safe deletions.
pub async fn check_for_extension(
    app: &AppHandle,
    synchronize: bool,
    scope: Option<FileAutoCheckScope>,
    quiet: bool,
    delete_stale: bool,
    source: ExtensionCheckSource,
) -> Result<FileAutoCheckReport, String> {
    if !is_logged_in(app).await {
        return Err("Not logged in".into());
    }

    let mut settings = read_settings(app)
        .await
        .ok_or_else(|| "File update settings are unavailable".to_string())?;
    settings.auto_download = synchronize;

    let mut report =
        perform_check(app, &settings, synchronize, scope.as_ref(), delete_stale).await?;
    let finished_at = now_ms();
    let next_check_at = finished_at + settings.interval_ms();
    report.checked_at = finished_at;
    report.next_check_at = next_check_at;

    if quiet {
        // Quiet checks leave the built-in schedule and report untouched but are
        // still recorded in the check history.
        let _ = app.emit(
            EXTENSION_CHECK_HISTORY_EVENT,
            ExtensionCheckHistoryRecord::from_report(source, &report),
        );
        return Ok(report);
    }

    let runtime = Arc::clone(&app.state::<AppHandleState>().custom.file_auto_check);
    runtime.store_report(report.clone());
    runtime.set_schedule(finished_at, next_check_at);
    runtime.request_rebase();
    let _ = app.emit(CHECK_EVENT, &report);
    emit_schedule(app, &runtime);

    Ok(report)
}

/// Walk the server tree and compare it with the local download root.
///
/// Every entry point — the background scheduler, extension calls and the
/// interactive "check now" button — uses this one walk. It never downloads or
/// deletes; applying the resulting plan is [perform_check]'s automatic mode or
/// the user-confirmed [apply_manual_updates].
async fn build_check_report(
    app: &AppHandle,
    download_root: &Path,
    settings: &AutoCheckSettings,
    scope: Option<&FileAutoCheckScope>,
    write_markers: bool,
) -> Result<FileAutoCheckReport, String> {
    let mut report = FileAutoCheckReport {
        account: settings.username.clone(),
        server_address: settings.server_address.clone(),
        auto_download: settings.auto_download,
        scope_path: scope
            .filter(|scope| !scope.path_parts.is_empty())
            .map(|scope| scope.path_parts.join("/")),
        ..Default::default()
    };

    let local_files = collect_download_files(download_root)?;
    let local_set: HashSet<String> = local_files.iter().cloned().collect();
    let held_folders = held_folders_from_paths(&local_files);
    let mut server_paths = HashSet::new();
    let mut walked_dirs = HashSet::new();
    let mut failed_dirs = HashSet::new();
    let mut protected_legacy = HashSet::new();
    let mut pending: Vec<(Option<String>, Vec<String>, usize)> = vec![(
        scope.and_then(|scope| scope.folder_id.clone()),
        scope.map_or_else(Vec::new, |scope| scope.path_parts.clone()),
        0,
    )];
    let scope_prefix = scope
        .filter(|scope| !scope.path_parts.is_empty())
        .map(|scope| make_download_path(&scope.path_parts));
    let mut listings = 0usize;

    while let Some((folder_id, path_parts, depth)) = pending.pop() {
        let directory_path = make_download_path(&path_parts);
        if is_path_held(&directory_path, &held_folders) {
            continue;
        }
        if listings > 0 {
            sleep_between_listings().await;
        }
        listings += 1;

        let listing = {
            let state = app.state::<AppHandleState>();
            crate::commands::browsing::list_directory_full(&state, folder_id.clone()).await
        };

        let listing = match listing {
            Ok(listing) => listing,
            Err(error) if path_parts.is_empty() => return Err(error),
            Err(error) => {
                failed_dirs.insert(directory_path.clone());
                tracing::warn!("File check could not list {}: {error}", directory_path);
                continue;
            }
        };

        walked_dirs.insert(directory_path.clone());
        report.docs += listing.documents.len() as u32;
        report.dirs += listing.folders.len() as u32;

        for document in &listing.documents {
            server_paths.insert(make_download_path_with_title(&path_parts, &document.title));
        }

        if !path_parts.is_empty() && listing.documents.is_empty() && listing.folders.is_empty() {
            let marker_path = format!("{directory_path}/{EMPTY_FOLDER_MARKER}");
            if write_markers {
                ensure_local_placeholder(download_root, &marker_path)?;
            }
            server_paths.insert(marker_path);
        }

        for document in &listing.documents {
            let path = make_download_path_with_title(&path_parts, &document.title);
            let local_state = local_document_state(download_root, &path).await;
            match document_check_action(document, &local_state) {
                DocumentCheckAction::Current => continue,
                DocumentCheckAction::Denied => {
                    report.denied += 1;
                    report.denied_items.push(FileAutoCheckDeniedItem {
                        id: document.id.clone(),
                        title: document.title.clone(),
                        path,
                    });
                    // A denied document whose current path is missing (or only a
                    // placeholder) may still have the older flattened copy. Do not
                    // let the deletion pass remove that last local content while
                    // the server withholds access.
                    if (!local_state.exists || local_state.denied_placeholder)
                        && let Some(legacy) =
                            legacy_flat_download_path(&path_parts, &document.title)
                        && local_set.contains(&legacy)
                    {
                        protected_legacy.insert(legacy);
                    }
                    continue;
                }
                DocumentCheckAction::Update => {}
            }

            report.items.push(FileAutoCheckItem {
                id: document.id.clone(),
                title: document.title.clone(),
                path,
                sha256: document.sha256.clone(),
                existed_locally: local_state.hash.is_some() && !local_state.denied_placeholder,
                legacy_path: legacy_flat_download_path(&path_parts, &document.title),
            });
        }

        for folder in &listing.folders {
            let mut child_parts = path_parts.clone();
            child_parts.push(folder.name.clone());
            let child_path = make_download_path(&child_parts);
            if is_path_held(&child_path, &held_folders) {
                continue;
            }
            if !effective_op_allowed(folder.effective_mask, LIST_DIRECTORY) {
                failed_dirs.insert(child_path);
                continue;
            }
            if depth + 1 > MAX_WALK_DEPTH {
                // This subtree was never inspected. Treat it like a directory
                // that could not be listed so the deletion pass below never
                // mistakes files under it for server-side removals.
                failed_dirs.insert(child_path);
                continue;
            }
            pending.push((Some(folder.id.clone()), child_parts, depth + 1));
        }
    }

    // A file that an older build downloaded with its flattened name still is
    // this document's local copy. Treat it as present so the user gets the
    // usual overwrite choice, and never let the deletion pass remove it before
    // the migration can move it to the real path.
    let mut legacy_owned = HashSet::new();
    for item in &mut report.items {
        if item.existed_locally {
            continue;
        }
        let Some(legacy) = item.legacy_path.as_deref() else {
            continue;
        };
        if server_paths.contains(legacy) || !local_set.contains(legacy) {
            continue;
        }
        if legacy_owned.insert(legacy.to_string()) {
            item.existed_locally = true;
        }
    }
    legacy_owned.extend(protected_legacy);

    report.outdated = report.items.len() as u32;
    for path in local_files {
        if scope_prefix
            .as_ref()
            .is_some_and(|prefix| path != *prefix && !path.starts_with(&format!("{prefix}/")))
        {
            continue;
        }
        if is_sync_metadata_or_backup(&path)
            || is_path_held(&path, &held_folders)
            || server_paths.contains(&path)
            || legacy_owned.contains(&path)
        {
            continue;
        }
        let parent = path
            .rsplit_once('/')
            .map_or("download", |(parent, _)| parent);
        if can_confirm_missing(parent, &walked_dirs, &failed_dirs) {
            report.deletions.push(path);
        }
    }

    Ok(report)
}

/// Walk once and apply the plan when automatic downloading is enabled.
async fn perform_check(
    app: &AppHandle,
    settings: &AutoCheckSettings,
    update_local_files: bool,
    scope: Option<&FileAutoCheckScope>,
    delete_stale: bool,
) -> Result<FileAutoCheckReport, String> {
    let runtime = Arc::clone(&app.state::<AppHandleState>().custom.file_auto_check);
    let _check_guard = runtime.check_lock.lock().await;
    let download_root = {
        let state = app.state::<AppHandleState>();
        crate::commands::resolve_download_root(app, &state).await?
    };
    let mut report =
        build_check_report(app, &download_root, settings, scope, update_local_files).await?;

    if update_local_files && settings.auto_download {
        let (outcome, deleted) = apply_plan(
            app,
            &download_root,
            &settings.overwrite_strategy,
            &HashMap::new(),
            &report.items,
            &report.deletions,
            delete_stale,
            settings.git_tracking,
        )
        .await?;
        report.deleted = deleted;
        report.deletions_applied = delete_stale;
        merge_apply_outcome(&mut report, outcome);
    }

    Ok(report)
}

/// Handle the interactive "check now" action.
///
/// Manual checks always stay in the pending state: they never download or
/// delete by themselves. The user confirms the staged plan and the same apply
/// path as the background service runs in [apply_manual_updates].
pub async fn check_manually(app: &AppHandle) -> Result<FileAutoCheckReport, String> {
    if !is_logged_in(app).await {
        return Err("Not logged in".into());
    }
    let mut settings = read_settings(app)
        .await
        .ok_or_else(|| "File update settings are unavailable".to_string())?;
    settings.auto_download = false;

    let runtime = Arc::clone(&app.state::<AppHandleState>().custom.file_auto_check);
    let _check_guard = runtime.check_lock.lock().await;
    let download_root = {
        let state = app.state::<AppHandleState>();
        crate::commands::resolve_download_root(app, &state).await?
    };
    let mut report = build_check_report(app, &download_root, &settings, None, true).await?;
    let finished_at = now_ms();
    report.checked_at = finished_at;
    report.next_check_at = finished_at + settings.interval_ms();
    Ok(report)
}

/// Apply the plan a user confirmed.
pub async fn apply_manual_updates(
    app: &AppHandle,
    request: ApplyFileUpdatesRequest,
) -> Result<FileUpdateApplyResult, String> {
    if !is_logged_in(app).await {
        return Err("Not logged in".into());
    }
    let settings = read_settings(app)
        .await
        .ok_or_else(|| "File update settings are unavailable".to_string())?;
    let requested_account = request
        .account
        .as_deref()
        .ok_or_else(|| "The update plan is missing its account".to_string())?;
    let requested_server = request
        .server_address
        .as_deref()
        .ok_or_else(|| "The update plan is missing its server".to_string())?;
    if requested_account != settings.username || requested_server != settings.server_address {
        return Err("The update plan belongs to another account".to_string());
    }

    let runtime = Arc::clone(&app.state::<AppHandleState>().custom.file_auto_check);
    let _check_guard = runtime.check_lock.lock().await;
    let download_root = {
        let state = app.state::<AppHandleState>();
        crate::commands::resolve_download_root(app, &state).await?
    };

    let (outcome, deleted) = apply_plan(
        app,
        &download_root,
        &settings.overwrite_strategy,
        &request.strategies,
        &request.items,
        &request.deletions,
        request.delete_stale,
        settings.git_tracking,
    )
    .await?;

    Ok(FileUpdateApplyResult {
        queued: outcome.queued,
        updated: outcome.updated,
        skipped: outcome.skipped,
        denied: outcome.denied,
        failed: outcome.failed,
        deleted,
        moved: outcome.moved,
        results: outcome.results,
        task_ids: outcome.task_ids,
    })
}

fn merge_apply_outcome(report: &mut FileAutoCheckReport, outcome: ApplyOutcome) {
    report.downloaded = outcome.queued + outcome.updated;
    report.skipped = outcome.skipped;
    report.denied += outcome.denied;
    report.download_failed = outcome.failed;
    report.moved = outcome.moved;
    report.results = outcome.results;
    report.denied_items.extend(outcome.denied_items);
}

fn collect_download_files(download_root: &Path) -> Result<Vec<String>, String> {
    fn walk(root: &Path, current: &Path, files: &mut Vec<String>) -> std::io::Result<()> {
        for entry in std::fs::read_dir(current)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            let path = entry.path();
            if file_type.is_dir() {
                if entry.file_name() == ".git" {
                    continue;
                }
                walk(root, &path, files)?;
            } else if file_type.is_file()
                && entry.file_name() != ".gitignore"
                && let Ok(relative) = path.strip_prefix(root)
            {
                files.push(relative.to_string_lossy().replace('\\', "/"));
            }
        }
        Ok(())
    }

    let mut files = Vec::new();
    walk(download_root, download_root, &mut files)
        .map_err(|error| format!("Failed to list local download files: {error}"))?;
    Ok(files)
}

fn held_folders_from_paths(paths: &[String]) -> HashSet<String> {
    paths
        .iter()
        .map(|path| path.replace('\\', "/"))
        .filter(|path| {
            path == FOLDER_HOLDUP_MARKER || path.ends_with(&format!("/{FOLDER_HOLDUP_MARKER}"))
        })
        .map(|path| {
            if path == FOLDER_HOLDUP_MARKER {
                String::new()
            } else {
                path[..path.len() - FOLDER_HOLDUP_MARKER.len() - 1].to_string()
            }
        })
        .collect()
}

fn is_path_held(path: &str, held_folders: &HashSet<String>) -> bool {
    let normalized = path.replace('\\', "/");
    held_folders.iter().any(|folder| {
        folder.is_empty() || normalized == *folder || normalized.starts_with(&format!("{folder}/"))
    })
}

fn is_sync_metadata_or_backup(path: &str) -> bool {
    if path == ".git" || path.starts_with(".git/") || path == ".gitignore" {
        return true;
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    let name = name.strip_suffix(".bak").unwrap_or(name);
    let Some((_, timestamp)) = name.rsplit_once('+') else {
        return false;
    };
    let Some((date, time)) = timestamp.split_once('-') else {
        return false;
    };
    date.len() == 8
        && time.len() == 6
        && date.bytes().all(|byte| byte.is_ascii_digit())
        && time.bytes().all(|byte| byte.is_ascii_digit())
}

fn can_confirm_missing(
    parent: &str,
    walked_dirs: &HashSet<String>,
    failed_dirs: &HashSet<String>,
) -> bool {
    let mut current = parent.to_string();
    loop {
        if failed_dirs.contains(&current) {
            return false;
        }
        if walked_dirs.contains(&current) {
            return true;
        }
        if current == "download" {
            return false;
        }
        current = current.rsplit_once('/').map_or_else(
            || "download".to_string(),
            |(ancestor, _)| ancestor.to_string(),
        );
    }
}

fn ensure_local_placeholder(download_root: &Path, relative_path: &str) -> Result<(), String> {
    let path =
        crate::commands::resolve_download_subdirectory(download_root.to_path_buf(), relative_path)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create empty-folder directory: {error}"))?;
    }
    if !path.exists() {
        std::fs::write(&path, "")
            .map_err(|error| format!("Failed to create empty-folder marker: {error}"))?;
    }
    Ok(())
}

/// Write a distinguishable stand-in for a document the server refuses to
/// provide. Existing non-empty files are preserved; an empty leftover (for
/// example from a truncated attempt) is replaced so the next check retries it.
fn ensure_denied_placeholder(download_root: &Path, relative_path: &str) -> Result<(), String> {
    let path =
        crate::commands::resolve_download_subdirectory(download_root.to_path_buf(), relative_path)?;
    if let Ok(metadata) = std::fs::metadata(&path)
        && (!metadata.is_file() || metadata.len() > 0)
    {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create denied-document directory: {error}"))?;
    }
    std::fs::write(&path, DENIED_PLACEHOLDER.as_bytes())
        .map_err(|error| format!("Failed to create denied-document placeholder: {error}"))
}

fn delete_stale_files(download_root: &Path, paths: &[String]) -> Result<u32, String> {
    let mut deleted = 0;
    let mut parents = HashSet::new();
    for relative_path in paths {
        let path = crate::commands::resolve_download_subdirectory(
            download_root.to_path_buf(),
            relative_path,
        )?;
        match std::fs::remove_file(&path) {
            Ok(()) => deleted += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(format!(
                    "Failed to delete stale download {relative_path}: {error}"
                ));
            }
        }
        if let Some(parent) = Path::new(relative_path).parent() {
            let mut relative_parent = parent.to_string_lossy().replace('\\', "/");
            while !relative_parent.is_empty() && relative_parent != "." {
                parents.insert(relative_parent.clone());
                relative_parent = relative_parent
                    .rsplit_once('/')
                    .map_or_else(String::new, |(ancestor, _)| ancestor.to_string());
            }
        }
    }
    let mut parents: Vec<_> = parents.into_iter().collect();
    parents.sort_by_key(|path| std::cmp::Reverse(path.matches('/').count()));
    for relative_path in parents {
        let path = crate::commands::resolve_download_subdirectory(
            download_root.to_path_buf(),
            &relative_path,
        )?;
        match std::fs::remove_dir(path) {
            Ok(()) => {}
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    || error.kind() == std::io::ErrorKind::DirectoryNotEmpty => {}
            Err(error) => {
                return Err(format!(
                    "Failed to remove empty download directory {relative_path}: {error}"
                ));
            }
        }
    }
    Ok(deleted)
}

/// Pacing pause between directory listings.
async fn sleep_between_listings() {
    tokio::time::sleep(Duration::from_millis(DIRECTORY_DELAY_MS)).await;
}

/// Apply one check plan: remove the stale local files (when requested) and
/// queue the downloads.
///
/// Both the automatic scheduler and the user-confirmed interactive path call
/// this, so a plan is executed by one implementation regardless of which mode
/// produced it. Deletions run first: a local file that became a directory on
/// the server would otherwise block the download that needs that directory.
async fn apply_plan(
    app: &AppHandle,
    download_root: &Path,
    default_strategy: &str,
    strategies: &HashMap<String, String>,
    items: &[FileAutoCheckItem],
    deletions: &[String],
    delete_stale: bool,
    git_tracking: bool,
) -> Result<(ApplyOutcome, u32), String> {
    let mut remaining: Vec<FileAutoCheckItem> = items.to_vec();
    let mut remaining_deletions: Vec<String> = Vec::new();
    let mut outcome = ApplyOutcome::default();

    // A local file the server no longer lists may be the same bytes under a
    // renamed path. Move it instead of deleting and downloading it again.
    let mut deletion_hashes: HashMap<String, String> = HashMap::new();
    for path in deletions {
        if let Some(hash) = local_document_hash(download_root, path).await {
            deletion_hashes.insert(path.clone(), hash);
        }
    }
    for path in deletions {
        let Some(hash) = deletion_hashes.get(path) else {
            remaining_deletions.push(path.clone());
            continue;
        };
        let Some(index) = remaining.iter().position(|item| {
            !item.existed_locally && item.sha256.as_deref() == Some(hash.as_str())
        }) else {
            remaining_deletions.push(path.clone());
            continue;
        };
        let item = remaining[index].clone();
        if local_file_exists(download_root, &item.path).await {
            remaining_deletions.push(path.clone());
            continue;
        }
        if let Some(legacy) = item.legacy_path.as_deref()
            && local_file_exists(download_root, legacy).await
        {
            remaining_deletions.push(path.clone());
            continue;
        }
        if move_local_file(download_root, path, &item.path).await {
            remaining.remove(index);
            outcome.moved += 1;
            outcome.results.push(FileUpdateItemResult {
                id: item.id,
                path: item.path,
                status: FileUpdateItemStatus::Current,
                task_id: None,
                error: None,
                moved: true,
            });
        } else {
            remaining_deletions.push(path.clone());
        }
    }

    let deleted = if delete_stale && !remaining_deletions.is_empty() {
        delete_stale_files(download_root, &remaining_deletions)?
    } else {
        0
    };
    let applied = apply_items(app, download_root, default_strategy, strategies, &remaining).await;
    merge_apply_outcomes(&mut outcome, applied);
    let settled = settle_download_tasks(app, download_root, items, &mut outcome).await;
    if git_tracking {
        let changed = outcome.queued + outcome.updated + outcome.moved + deleted > 0;
        if changed && settled && outcome.failed == 0 {
            let summary = format!(
                "+{} ~{} -{} →{}",
                outcome.queued, outcome.updated, deleted, outcome.moved
            );
            if let Err(error) = commit_applied_changes(app, &summary).await {
                tracing::warn!("Could not commit the file update snapshot: {error}");
            }
        }
    }
    Ok((outcome, deleted))
}

fn merge_apply_outcomes(target: &mut ApplyOutcome, other: ApplyOutcome) {
    target.queued += other.queued;
    target.updated += other.updated;
    target.skipped += other.skipped;
    target.denied += other.denied;
    target.failed += other.failed;
    target.moved += other.moved;
    target.denied_items.extend(other.denied_items);
    target.task_ids.extend(other.task_ids);
    target.results.extend(other.results);
}

async fn settle_download_tasks(
    app: &AppHandle,
    download_root: &Path,
    items: &[FileAutoCheckItem],
    outcome: &mut ApplyOutcome,
) -> bool {
    let task_ids: Vec<String> = outcome
        .results
        .iter()
        .filter_map(|result| result.task_id.clone())
        .collect();
    if task_ids.is_empty() {
        return true;
    }

    let deadline = tokio::time::Instant::now() + Duration::from_millis(DOWNLOAD_SETTLE_TIMEOUT_MS);
    loop {
        let settled = {
            let state = app.state::<AppHandleState>();
            task_ids.iter().all(|task_id| {
                state
                    .tasks
                    .get(task_id)
                    .is_some_and(|task| task.status.is_terminal())
            })
        };
        if settled || tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(DOWNLOAD_SETTLE_POLL_MS)).await;
    }

    let mut failures: Vec<(String, FileUpdateItemStatus, String)> = Vec::new();
    let all_terminal = {
        let state = app.state::<AppHandleState>();
        let mut all_terminal = true;
        for result in &outcome.results {
            let Some(task_id) = result.task_id.as_deref() else {
                continue;
            };
            match state.tasks.get(task_id) {
                None => all_terminal = false,
                Some(task) if task.status.is_terminal() => {
                    if task.status != cfms_core::DownloadTaskStatus::Completed {
                        let error = task.error.clone().unwrap_or_else(|| {
                            format!("Download ended with status {:?}", task.status)
                        });
                        failures.push((result.id.clone(), result.status, error));
                    }
                }
                Some(_) => all_terminal = false,
            }
        }
        all_terminal
    };

    for (id, previous, error) in failures {
        let denied = is_document_access_denied(&error);
        let item = items.iter().find(|item| item.id == id);
        let title = item.map(|item| item.title.clone()).unwrap_or_default();
        let path = item
            .map(|item| item.path.clone())
            .or_else(|| {
                outcome
                    .results
                    .iter()
                    .find(|result| result.id == id)
                    .map(|result| result.path.clone())
            })
            .unwrap_or_default();
        if let Some(result) = outcome.results.iter_mut().find(|result| result.id == id)
            && result.status == previous
        {
            result.status = if denied {
                FileUpdateItemStatus::Denied
            } else {
                FileUpdateItemStatus::Failed
            };
            result.error = Some(error);
        }
        match previous {
            FileUpdateItemStatus::Queued => outcome.queued = outcome.queued.saturating_sub(1),
            FileUpdateItemStatus::Updated => outcome.updated = outcome.updated.saturating_sub(1),
            _ => {}
        }
        if denied {
            if let Err(placeholder_error) = ensure_denied_placeholder(download_root, &path) {
                tracing::warn!(
                    "Could not create denied placeholder for {path}: {placeholder_error}"
                );
            }
            outcome
                .denied_items
                .push(FileAutoCheckDeniedItem { id, title, path });
            outcome.denied += 1;
        } else {
            outcome.failed += 1;
        }
    }

    all_terminal
}

async fn commit_applied_changes(app: &AppHandle, summary: &str) -> Result<String, String> {
    {
        let state = app.state::<AppHandleState>();
        crate::commands::browsing::download_git_init(app.clone(), state).await?;
    }
    let state = app.state::<AppHandleState>();
    let message = format!("sync {}: {summary}", utc_timestamp());
    crate::commands::browsing::download_git_commit(app.clone(), state, message).await
}

/// Queue the downloads in one plan, honouring the overwrite strategy.
async fn apply_items(
    app: &AppHandle,
    download_root: &Path,
    default_strategy: &str,
    strategies: &HashMap<String, String>,
    items: &[FileAutoCheckItem],
) -> ApplyOutcome {
    let backup_suffix = backup_suffix_for();
    let mut outcome = ApplyOutcome::default();
    for (index, item) in items.iter().enumerate() {
        if index > 0 && index % DOWNLOAD_BATCH_SIZE == 0 {
            tokio::time::sleep(Duration::from_millis(DOWNLOAD_BATCH_DELAY_MS)).await;
        }

        let strategy = strategies
            .get(&item.id)
            .map(String::as_str)
            .unwrap_or(default_strategy);
        let result = apply_one_item(app, download_root, item, strategy, &backup_suffix).await;
        match result.status {
            FileUpdateItemStatus::Queued => outcome.queued += 1,
            FileUpdateItemStatus::Updated => outcome.updated += 1,
            FileUpdateItemStatus::Skipped => outcome.skipped += 1,
            FileUpdateItemStatus::Denied => {
                outcome.denied += 1;
                outcome.denied_items.push(FileAutoCheckDeniedItem {
                    id: item.id.clone(),
                    title: item.title.clone(),
                    path: item.path.clone(),
                });
            }
            FileUpdateItemStatus::Failed => outcome.failed += 1,
            FileUpdateItemStatus::Current => {}
        }
        if result.moved {
            outcome.moved += 1;
        }
        if let Some(task_id) = &result.task_id {
            outcome.task_ids.push(task_id.clone());
        }
        outcome.results.push(result);
    }
    outcome
}

async fn apply_one_item(
    app: &AppHandle,
    download_root: &Path,
    item: &FileAutoCheckItem,
    strategy: &str,
    backup_suffix: &str,
) -> FileUpdateItemResult {
    let mut target_state = local_document_state(download_root, &item.path).await;
    if target_state.denied_placeholder {
        match remove_local_file(download_root, &item.path).await {
            Ok(_) => target_state = LocalDocumentState::default(),
            Err(error) => {
                tracing::warn!(
                    "Could not replace denied placeholder {}: {error}",
                    item.path
                );
            }
        }
    }
    let target_was_placeholder = target_state.denied_placeholder;
    let target_exists = target_state.exists;
    let migrated = if !target_exists {
        match item.legacy_path.as_deref() {
            Some(legacy) if local_file_exists(download_root, legacy).await => {
                move_local_file(download_root, legacy, &item.path).await
            }
            _ => false,
        }
    } else {
        false
    };
    let target_now = target_exists || migrated;
    let target_hash = if migrated {
        local_document_hash(download_root, &item.path).await
    } else {
        target_state.hash
    };
    if target_now
        && !target_was_placeholder
        && let Some(server_hash) = item.sha256.as_deref()
        && target_hash.as_deref() == Some(server_hash)
    {
        return FileUpdateItemResult {
            id: item.id.clone(),
            path: item.path.clone(),
            status: FileUpdateItemStatus::Current,
            task_id: None,
            error: None,
            moved: migrated,
        };
    }

    let existed_locally = item.existed_locally || (target_now && !target_was_placeholder);
    if existed_locally {
        match strategy {
            "skip" => {
                return FileUpdateItemResult {
                    id: item.id.clone(),
                    path: item.path.clone(),
                    status: FileUpdateItemStatus::Skipped,
                    task_id: None,
                    error: None,
                    moved: migrated,
                };
            }
            "backup_rename" if target_now => {
                backup_local_file(download_root, &item.path, backup_suffix).await;
            }
            _ => {}
        }
    }

    let queued = {
        let state = app.state::<AppHandleState>();
        crate::commands::browsing::enqueue_document_download(
            app,
            &state,
            &item.id,
            &item.path,
            crate::commands::browsing::DownloadBatchMeta::default(),
            true,
        )
        .await
    };

    match queued {
        Ok(value) => FileUpdateItemResult {
            id: item.id.clone(),
            path: item.path.clone(),
            status: if existed_locally {
                FileUpdateItemStatus::Updated
            } else {
                FileUpdateItemStatus::Queued
            },
            task_id: value
                .get("task_id")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            error: None,
            moved: migrated,
        },
        Err(error) => {
            if is_document_access_denied(&error) {
                // Mirror the refused document with a recognizable stand-in so
                // the next check retries it and replaces it after recovery.
                if let Err(placeholder_error) = ensure_denied_placeholder(download_root, &item.path)
                {
                    tracing::warn!(
                        "Could not create denied placeholder for {}: {placeholder_error}",
                        item.path
                    );
                }
                FileUpdateItemResult {
                    id: item.id.clone(),
                    path: item.path.clone(),
                    status: FileUpdateItemStatus::Denied,
                    task_id: None,
                    error: Some(error),
                    moved: migrated,
                }
            } else {
                tracing::warn!("File update download of {} failed: {error}", item.path);
                FileUpdateItemResult {
                    id: item.id.clone(),
                    path: item.path.clone(),
                    status: FileUpdateItemStatus::Failed,
                    task_id: None,
                    error: Some(error),
                    moved: migrated,
                }
            }
        }
    }
}

async fn local_file_exists(download_root: &Path, relative: &str) -> bool {
    let root = download_root.to_path_buf();
    let relative = relative.to_string();
    tokio::task::spawn_blocking(move || {
        crate::commands::resolve_download_subdirectory(root, &relative)
            .ok()
            .is_some_and(|path| path.is_file())
    })
    .await
    .unwrap_or(false)
}

async fn remove_local_file(download_root: &Path, relative: &str) -> Result<bool, String> {
    let root = download_root.to_path_buf();
    let relative = relative.to_string();
    tokio::task::spawn_blocking(move || {
        let path = crate::commands::resolve_download_subdirectory(root, &relative)?;
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(format!("Failed to remove placeholder {relative}: {error}")),
        }
    })
    .await
    .map_err(|error| format!("Placeholder removal task failed: {error}"))?
}

async fn move_local_file(download_root: &Path, from: &str, to: &str) -> bool {
    let root = download_root.to_path_buf();
    let from = from.to_string();
    let to = to.to_string();
    tokio::task::spawn_blocking(move || -> Result<bool, String> {
        let source = crate::commands::resolve_download_subdirectory(root.clone(), &from)?;
        if !source.is_file() {
            return Ok(false);
        }
        let target = crate::commands::resolve_download_subdirectory(root, &to)?;
        if target.exists() {
            return Ok(false);
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("Failed to create download directory: {error}"))?;
        }
        std::fs::rename(&source, &target)
            .map_err(|error| format!("Failed to migrate flattened download {from}: {error}"))?;
        Ok(true)
    })
    .await
    .is_ok_and(|result| result.unwrap_or(false))
}

/// Move an outdated local copy aside before the new revision replaces it.
async fn backup_local_file(download_root: &Path, path: &str, suffix: &str) {
    let root = download_root.to_path_buf();
    let relative = path.to_string();
    let backup_relative = format!("{path}{suffix}");
    let backed_up = tokio::task::spawn_blocking(move || -> Result<(), String> {
        let source = crate::commands::resolve_download_subdirectory(root.clone(), &relative)?;
        if !source.exists() {
            return Ok(());
        }
        let target = crate::commands::resolve_download_subdirectory(root, &backup_relative)?;
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::rename(&source, &target)
            .map_err(|error| format!("Failed to back up {relative}: {error}"))
    })
    .await;

    match backed_up {
        Ok(Ok(())) => tracing::debug!("Background update backed up {path}{suffix}"),
        Ok(Err(error)) => tracing::warn!("{error}"),
        Err(error) => tracing::warn!("Backup task for {path} failed: {error}"),
    }
}

/// What the check needs to know about one local file.
#[derive(Debug, Clone, Default)]
struct LocalDocumentState {
    exists: bool,
    hash: Option<String>,
    denied_placeholder: bool,
}

fn is_denied_placeholder_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    let marker_len = DENIED_PLACEHOLDER.len() as u64;
    if !metadata.is_file() || metadata.len() < marker_len || metadata.len() > marker_len + 2 {
        return false;
    }
    std::fs::read_to_string(path)
        .is_ok_and(|content| content.trim_end_matches(['\r', '\n']) == DENIED_PLACEHOLDER)
}

fn local_document_state_sync(download_root: &Path, relative: &str) -> LocalDocumentState {
    let Ok(path) =
        crate::commands::resolve_download_subdirectory(download_root.to_path_buf(), relative)
    else {
        return LocalDocumentState::default();
    };
    let Ok(metadata) = std::fs::metadata(&path) else {
        return LocalDocumentState::default();
    };
    if !metadata.is_file() {
        return LocalDocumentState::default();
    }
    if is_denied_placeholder_file(&path) {
        return LocalDocumentState {
            exists: true,
            denied_placeholder: true,
            ..LocalDocumentState::default()
        };
    }
    LocalDocumentState {
        exists: true,
        hash: crate::commands::browsing::file_sha256(&path).ok(),
        denied_placeholder: false,
    }
}

async fn local_document_state(download_root: &Path, path: &str) -> LocalDocumentState {
    let root = download_root.to_path_buf();
    let relative = path.to_string();
    tokio::task::spawn_blocking(move || local_document_state_sync(&root, &relative))
        .await
        .unwrap_or_default()
}

/// SHA-256 of the local copy at `path` inside the download root, when readable.
async fn local_document_hash(download_root: &Path, path: &str) -> Option<String> {
    let root = download_root.to_path_buf();
    let relative = path.to_string();
    tokio::task::spawn_blocking(move || {
        let absolute = crate::commands::resolve_download_subdirectory(root, &relative).ok()?;
        crate::commands::browsing::file_sha256(&absolute).ok()
    })
    .await
    .ok()?
}

/// Whether a protocol-32 effective mask grants an operation.
///
/// A missing mask means the server did not advertise effective permissions, not
/// that the operation is denied, so it is treated as allowed and the server
/// remains the authority at request time.
fn effective_op_allowed(mask: Option<u32>, operation: u32) -> bool {
    mask.is_none_or(|mask| mask & operation == operation)
}

/// Whether the local copy still is the revision the server holds.
///
/// Mirrors the frontend's single comparison rule so both check paths can never
/// disagree about which files need fetching.
fn is_local_copy_current(
    local_hash: Option<&str>,
    document: &cfms_core::ServerDocumentEntry,
) -> bool {
    match document.sha256.as_deref() {
        Some(server_hash) => local_hash == Some(server_hash),
        // Without a digest, size and the empty-file hash are the only proof.
        None => document.size == Some(0) && local_hash == Some(EMPTY_SHA256),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DocumentCheckAction {
    Current,
    Denied,
    Update,
}

/// Decide what one listed document needs.
///
/// A protocol-32 mask can deny the content request before it is made. Without
/// one, the document stays an update candidate and only the real download path
/// may classify it as denied. A recognized placeholder is never accepted as
/// current, even when its empty contents would otherwise match a zero-byte
/// document.
fn document_check_action(
    document: &cfms_core::ServerDocumentEntry,
    local_state: &LocalDocumentState,
) -> DocumentCheckAction {
    if !local_state.denied_placeholder
        && is_local_copy_current(local_state.hash.as_deref(), document)
    {
        return DocumentCheckAction::Current;
    }
    if !effective_op_allowed(document.effective_mask, READ_CONTENT) {
        return DocumentCheckAction::Denied;
    }
    DocumentCheckAction::Update
}

/// `Server returned 403: ...` for this document, as opposed to a refused session.
fn is_document_access_denied(message: &str) -> bool {
    let trimmed = message.trim_start();
    let lowered = trimmed.to_ascii_lowercase();
    if lowered.starts_with("access denied") {
        return true;
    }
    // A core-level rejection refuses every request alike and says nothing about
    // this document.
    if lowered.contains("connection rejected") || lowered.contains("server rejected request") {
        return false;
    }
    trimmed.contains("403")
}

/// Download-root-relative path for one document in `path_parts`.
fn make_download_path_with_title(path_parts: &[String], title: &str) -> String {
    let mut parts = path_parts.to_vec();
    parts.push(title.to_string());
    make_download_path(&parts)
}

/// Mirror of the frontend's `makeDownloadPath`.
///
/// Each segment goes through the same sanitiser the final download path uses,
/// so the path a check compares against is the path a download actually writes.
fn make_download_path(parts: &[String]) -> String {
    let safe: Vec<String> = parts
        .iter()
        .map(|part| cfms_service::files::download_paths::sanitize_name(part))
        .collect();
    if safe.is_empty() {
        "download".to_string()
    } else {
        safe.join("/")
    }
}

/// The path an older build used for a nested document.
///
/// Before nested paths were preserved, the frontend built the relative path
/// with its older, weaker sanitiser and then asked the backend for a flat file
/// name, which mapped `/` to a space. Reconstruct that name so one migration
/// pass can find and move those files.
fn legacy_flat_download_path(path_parts: &[String], title: &str) -> Option<String> {
    fn legacy_sanitize_segment(part: &str) -> String {
        let mut out = String::with_capacity(part.len());
        let mut last_was_space = false;
        for ch in part.chars() {
            let replaced = matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
                || ch.is_whitespace();
            if replaced {
                if !last_was_space {
                    out.push(' ');
                    last_was_space = true;
                }
                continue;
            }
            out.push(ch);
            last_was_space = false;
        }
        out.trim().to_string()
    }

    let mut parts = path_parts.to_vec();
    parts.push(title.to_string());
    let safe: Vec<String> = parts
        .iter()
        .map(|part| legacy_sanitize_segment(part))
        .filter(|part| !part.is_empty())
        .collect();
    let legacy = if safe.is_empty() {
        "download".to_string()
    } else {
        safe.join("/")
    };
    let flat = cfms_service::files::download_paths::sanitize_name(&legacy);
    (flat != make_download_path(&parts)).then_some(flat)
}

/// `<name>+YYYYMMDD-HHMMSS.bak`, the snapshot suffix the sync engine recognises.
fn backup_suffix_for() -> String {
    format!("+{}.bak", utc_timestamp())
}

/// Current UTC time as `YYYYMMDD-HHMMSS`.
fn utc_timestamp() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    let days = seconds.div_euclid(86_400);
    let seconds_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = seconds_of_day / 3_600;
    let minute = (seconds_of_day % 3_600) / 60;
    let second = seconds_of_day % 60;
    format!("{year:04}{month:02}{day:02}-{hour:02}{minute:02}{second:02}")
}

/// Convert days since 1970-01-01 to a civil (year, month, day).
///
/// Howard Hinnant's `civil_from_days`, which needs no calendar dependency.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(sha256: Option<&str>, size: Option<u64>) -> cfms_core::ServerDocumentEntry {
        cfms_core::ServerDocumentEntry {
            id: "doc".to_string(),
            title: "file.txt".to_string(),
            size,
            last_modified: None,
            sha256: sha256.map(ToString::to_string),
            effective_mask: None,
        }
    }

    #[test]
    fn history_record_flags_no_updates_and_scope() {
        let source = || ExtensionCheckSource {
            extension_id: "ext".into(),
            task_id: Some("t1".into()),
        };
        let empty =
            ExtensionCheckHistoryRecord::from_report(source(), &FileAutoCheckReport::default());
        assert!(empty.no_updates);
        assert_eq!(empty.scope.kind, "all");
        assert_eq!(empty.schema_version, 1);

        let report = FileAutoCheckReport {
            scope_path: Some("docs".into()),
            outdated: 60,
            denied: 1,
            denied_items: vec![FileAutoCheckDeniedItem {
                id: "d".into(),
                title: "x".into(),
                path: "docs/x".into(),
            }],
            items: (0..60)
                .map(|i| FileAutoCheckItem {
                    id: i.to_string(),
                    title: "t".into(),
                    path: format!("docs/{i}"),
                    sha256: None,
                    existed_locally: i % 2 == 0,
                    legacy_path: None,
                })
                .collect(),
            ..Default::default()
        };
        let record = ExtensionCheckHistoryRecord::from_report(source(), &report);
        assert!(!record.no_updates);
        assert_eq!(record.scope.kind, "folder");
        assert_eq!(record.updates.items.len(), HISTORY_RECORD_ITEM_MAX);
        assert_eq!(record.updates.hidden, 10);
        assert_eq!(record.updates.items[0].kind, "modified");
        assert_eq!(record.updates.items[1].kind, "added");
        assert_eq!(record.denied.items.len(), 1);
    }

    #[test]
    fn confirmed_plan_accepts_the_ui_payload() {
        let request: ApplyFileUpdatesRequest = serde_json::from_value(serde_json::json!({
            "account": "alice",
            "serverAddress": "wss://server.example",
            "items": [{
                "id": "doc-1",
                "title": "report.txt",
                "path": "docs/report.txt",
                "sha256": "HASH",
                "existedLocally": true
            }],
            "deletions": ["docs/old.txt"],
            "strategies": { "doc-1": "skip" },
            "deleteStale": true
        }))
        .unwrap();

        assert_eq!(request.account.as_deref(), Some("alice"));
        assert_eq!(
            request.server_address.as_deref(),
            Some("wss://server.example")
        );
        assert_eq!(request.items.len(), 1);
        assert!(request.items[0].existed_locally);
        assert_eq!(request.deletions, vec!["docs/old.txt"]);
        assert_eq!(
            request.strategies.get("doc-1").map(String::as_str),
            Some("skip")
        );
        assert!(request.delete_stale);
    }

    #[test]
    fn civil_dates_match_known_days() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(1), (1970, 1, 2));
        assert_eq!(civil_from_days(19_000), (2022, 1, 8));
        assert_eq!(civil_from_days(19_723), (2024, 1, 1));
        assert_eq!(civil_from_days(-1), (1969, 12, 31));
    }

    #[test]
    fn backup_suffix_matches_the_sync_engine_pattern() {
        let suffix = backup_suffix_for();
        let trimmed = suffix.trim_start_matches('+').trim_end_matches(".bak");
        assert_eq!(trimmed.len(), 15, "expected YYYYMMDD-HHMMSS, got {trimmed}");
        let (date, time) = trimmed.split_once('-').expect("date and time halves");
        assert_eq!(date.len(), 8);
        assert_eq!(time.len(), 6);
        assert!(suffix.ends_with(".bak"));
    }

    #[test]
    fn download_paths_sanitize_like_the_frontend() {
        assert_eq!(make_download_path(&[]), "download");
        assert_eq!(
            make_download_path(&["a/b".to_string(), "c:d".to_string()]),
            "a b/c d"
        );
        assert_eq!(
            make_download_path(&["  spaced  ".to_string(), String::new()]),
            "spaced/download"
        );
        assert_eq!(
            make_download_path_with_title(&["folder".to_string()], "x*y.txt"),
            "folder/x y.txt"
        );
        assert_eq!(
            make_download_path_with_title(&["folder".to_string()], "CON.txt"),
            "folder/_CON.txt"
        );
        assert_eq!(make_download_path_with_title(&[], "name."), "name");
        assert_eq!(make_download_path_with_title(&[], ".."), "download");
    }

    #[test]
    fn legacy_flattened_paths_are_reconstructed() {
        assert_eq!(
            legacy_flat_download_path(&["folder".into()], "child.txt").as_deref(),
            Some("folder child.txt")
        );
        assert_eq!(
            legacy_flat_download_path(&["docs".into()], "CON.txt").as_deref(),
            Some("docs CON.txt")
        );
        assert_eq!(
            legacy_flat_download_path(&["docs".into()], "a/b").as_deref(),
            Some("docs a b")
        );
        assert_eq!(legacy_flat_download_path(&[], "file.txt"), None);
    }

    #[tokio::test]
    async fn legacy_flat_file_is_migrated_to_the_nested_path() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("folder child.txt"), b"data").unwrap();

        assert!(move_local_file(root.path(), "folder child.txt", "folder/child.txt").await);
        assert!(root.path().join("folder/child.txt").is_file());
        assert!(!root.path().join("folder child.txt").exists());
    }

    #[test]
    fn settings_notifications_are_consumed_once() {
        let runtime = FileAutoCheckRuntime::new();
        assert!(!runtime.take_settings_changed());
        runtime.notify_settings_changed();
        assert!(runtime.take_settings_changed());
        assert!(!runtime.take_settings_changed());
    }

    #[test]
    fn update_item_status_serializes_for_the_ui() {
        let payload = serde_json::to_value(FileUpdateItemResult {
            id: "doc-1".into(),
            path: "docs/a.txt".into(),
            status: FileUpdateItemStatus::Denied,
            task_id: None,
            error: Some("403".into()),
            moved: true,
        })
        .unwrap();

        assert_eq!(payload["status"], "denied");
        assert_eq!(payload["moved"], true);
        assert_eq!(payload["error"], "403");
        assert!(payload.get("taskId").is_none());
    }

    #[test]
    fn local_copy_is_current_only_on_a_matching_digest() {
        let current = document(Some("abc"), Some(3));
        assert!(is_local_copy_current(Some("abc"), &current));
        assert!(!is_local_copy_current(Some("def"), &current));
        assert!(!is_local_copy_current(None, &current));

        // Without a server digest, only an empty file proves currency.
        let empty = document(None, Some(0));
        assert!(is_local_copy_current(Some(EMPTY_SHA256), &empty));
        assert!(!is_local_copy_current(Some("abc"), &empty));
        let unknown_size = document(None, None);
        assert!(!is_local_copy_current(Some(EMPTY_SHA256), &unknown_size));
    }

    #[test]
    fn missing_local_files_are_confirmed_only_inside_walked_accessible_trees() {
        let walked = HashSet::from(["download".to_string()]);
        let failed = HashSet::from(["locked".to_string()]);
        assert!(can_confirm_missing("archive", &walked, &HashSet::new()));
        assert!(!can_confirm_missing("locked", &walked, &failed));
        assert!(is_path_held(
            "archive/old.txt",
            &HashSet::from(["archive".to_string()])
        ));
        assert!(is_sync_metadata_or_backup("old+20261028-014100.bak"));
        assert!(!is_sync_metadata_or_backup("old.txt"));
    }

    #[test]
    fn denied_documents_are_told_apart_from_rejected_sessions() {
        assert!(is_document_access_denied("Server returned 403: no access"));
        assert!(is_document_access_denied("Access denied: document"));
        assert!(!is_document_access_denied(
            "connection rejected (403): banned subnet"
        ));
        assert!(!is_document_access_denied("Server returned 429: slow down"));
    }

    #[test]
    fn effective_masks_gate_permissions_only_when_present() {
        assert!(effective_op_allowed(None, READ_CONTENT));
        assert!(!effective_op_allowed(Some(0), READ_CONTENT));
        assert!(effective_op_allowed(Some(READ_CONTENT), READ_CONTENT));
        assert!(effective_op_allowed(
            Some(READ_CONTENT | LIST_DIRECTORY),
            READ_CONTENT
        ));
        assert!(!effective_op_allowed(Some(LIST_DIRECTORY), READ_CONTENT));

        assert!(effective_op_allowed(None, LIST_DIRECTORY));
        assert!(!effective_op_allowed(Some(0), LIST_DIRECTORY));
        assert!(effective_op_allowed(Some(LIST_DIRECTORY), LIST_DIRECTORY));
    }

    #[test]
    fn masked_denials_skip_content_requests_and_placeholders_are_retried() {
        let mut hidden = document(Some("abc"), Some(3));
        hidden.effective_mask = Some(LIST_DIRECTORY);
        let missing = LocalDocumentState::default();
        assert_eq!(
            document_check_action(&hidden, &missing),
            DocumentCheckAction::Denied
        );

        // A current local copy needs no download even when content access is denied.
        let current = LocalDocumentState {
            exists: true,
            hash: Some("abc".into()),
            denied_placeholder: false,
        };
        assert_eq!(
            document_check_action(&hidden, &current),
            DocumentCheckAction::Current
        );

        let mut unknown = hidden.clone();
        unknown.effective_mask = None;
        assert_eq!(
            document_check_action(&unknown, &missing),
            DocumentCheckAction::Update
        );

        let mut readable = document(Some("abc"), Some(3));
        readable.effective_mask = Some(READ_CONTENT);
        let placeholder = LocalDocumentState {
            exists: true,
            denied_placeholder: true,
            ..LocalDocumentState::default()
        };
        assert_eq!(
            document_check_action(&readable, &placeholder),
            DocumentCheckAction::Update
        );

        // The empty placeholder must not look current for a hashless zero-byte document.
        let mut empty = document(None, Some(0));
        empty.effective_mask = None;
        assert_eq!(
            document_check_action(&empty, &placeholder),
            DocumentCheckAction::Update
        );
    }

    #[tokio::test]
    async fn denied_placeholders_are_recognizable_and_preserve_content() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("locked.txt");
        assert!(
            !local_document_state(root.path(), "locked.txt")
                .await
                .denied_placeholder
        );

        ensure_denied_placeholder(root.path(), "locked.txt").unwrap();
        assert!(
            local_document_state(root.path(), "locked.txt")
                .await
                .denied_placeholder
        );
        assert_eq!(std::fs::read(&path).unwrap(), DENIED_PLACEHOLDER.as_bytes());

        let state = local_document_state(root.path(), "locked.txt").await;
        assert!(state.exists);
        assert!(state.denied_placeholder);
        assert!(state.hash.is_none());

        std::fs::write(&path, b"real content").unwrap();
        ensure_denied_placeholder(root.path(), "locked.txt").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"real content");

        // A truncated/empty target is not real content and is replaced.
        std::fs::write(&path, b"").unwrap();
        ensure_denied_placeholder(root.path(), "locked.txt").unwrap();
        assert!(
            local_document_state(root.path(), "locked.txt")
                .await
                .denied_placeholder
        );

        // Line-ending normalization from a Git checkout must not hide it.
        std::fs::write(&path, format!("{DENIED_PLACEHOLDER}\r\n")).unwrap();
        assert!(
            local_document_state(root.path(), "locked.txt")
                .await
                .denied_placeholder
        );

        let normal = root.path().join("normal.txt");
        std::fs::write(&normal, b"abc").unwrap();
        let state = local_document_state(root.path(), "normal.txt").await;
        assert!(state.exists);
        assert!(!state.denied_placeholder);
        assert!(state.hash.is_some());
    }

    #[test]
    fn interval_is_clamped_to_the_settings_bounds() {
        let settings = |minutes| AutoCheckSettings {
            username: "alice".to_string(),
            server_address: "wss://server.example".to_string(),
            enabled: true,
            interval_minutes: minutes,
            auto_download: false,
            detect_on_startup: false,
            overwrite_strategy: "backup_rename".to_string(),
            git_tracking: false,
        };
        assert_eq!(settings(0).interval_ms(), 5 * 60_000);
        assert_eq!(settings(1).interval_ms(), 5 * 60_000);
        assert_eq!(settings(60).interval_ms(), 60 * 60_000);
        assert_eq!(settings(10_000).interval_ms(), 24 * 60 * 60_000);
    }
}
