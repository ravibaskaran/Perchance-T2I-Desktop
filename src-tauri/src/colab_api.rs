//! Official Google Colab API adapter.
//!
//! Implemented in this module: the app-owned standard T4 runtime lifecycle,
//! the kernel and MOSS worker transport, and image retrieval. Only a runtime
//! created by this app and verified through its ownership record is controlled.
//!
//! Ownership is a non-secret journal in the app local data folder. The journal
//! stores an install id, one runtime id (which embeds the first eight hex
//! characters of the install id) and the UUID4 request id of the logical start.
//! A runtime is controlled only when its journal entry matches this install and
//! that runtime id. The module never lists the account's runtimes, so it can
//! never adopt a runtime it did not create.
//!
//! Every lifecycle transition publishes a snapshot on the `colab-runtime-state`
//! event. Snapshots, errors and logs never contain an OAuth token, a runtime
//! proxy token, a prompt, or a URL that could carry a token.

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{watch, Mutex, MutexGuard};
use url::Url;
use zeroize::Zeroizing;

use crate::colab_kernel::{self, ExecOutput, KernelError, RuntimeConnection};
use crate::google_oauth::{self, AccessToken, OAuthError};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Production Colab REST endpoint.
pub const COLAB_API_BASE: &str = "https://colaboratory.googleapis.com";
/// Tauri event name; the payload is always `ColabRuntimeSnapshot`.
pub const STATE_EVENT: &str = "colab-runtime-state";
/// Non-secret ownership record in the app local data folder.
pub const JOURNAL_FILENAME: &str = "colab_runtime_journal.json";
/// Startup window measured from the Start click. Setup and loading have their
/// own budget and are never folded into this window.
pub const ALLOCATION_WINDOW: Duration = Duration::from_secs(600);
const API_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(45 * 60);
const EXEC_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const GENERATION_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const STATUS_TIMEOUT: Duration = Duration::from_secs(120);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(300);
const HEALTH_MAX_ATTEMPTS: u32 = 60;
const KERNEL_TIMEOUT: Duration = Duration::from_secs(300);
/// Upper bound for the best-effort worker interrupt after a generation cancel.
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(35);
/// The close hook must not hold the window open indefinitely. A delete that is
/// still ambiguous when this expires stays journalled for the next start.
const CLOSE_STOP_TIMEOUT: Duration = Duration::from_secs(60);
/// A missing frontend listener must never make the window unclosable. After
/// this long, a repeated close attempt is allowed through.
const CLOSE_GRACE_MS: i64 = 60_000;
const IMAGE_CAP: usize = 32 * 1024 * 1024;
const MAX_IMAGES: usize = 2;
const WORKER_PATH: &str = "content/perchance/moss_worker.py";
const JOB_DIR: &str = "content/perchance/jobs";
const OUTPUT_DIR: &str = "content/ComfyUI/output";
// The worker must live in its own module object so its globals never collide
// with the kernel namespace. This is the loading pattern the worker documents.
const WORKER_LOAD_CODE: &str = r#"import types
perchance_worker = types.ModuleType("perchance_worker")
source = open("/content/perchance/moss_worker.py", "r", encoding="utf-8").read()
exec(compile(source, "moss_worker.py", "exec"), perchance_worker.__dict__)"#;
// The Jupyter contents API requires the parent directory to exist. The worker
// cannot create it before it is loaded, so prepare the job folder first. Do not
// touch /content/ComfyUI: the worker refuses a non-empty tree without git data.
const WORKER_PREPARE_CODE: &str = r#"import os as _pc_os
_pc_os.makedirs("/content/perchance/jobs", exist_ok=True)"#;
// The worker's status() and run_job() already return JSON strings, so print
// them directly. The status wrapper adds background bootstrap completion flags
// and is safe to call while the bootstrap thread runs.
const WORKER_STATUS_CODE: &str = r#"import json as _pc_json
_pc_status = _pc_json.loads(perchance_worker.status())
_pc_status["bootstrap_done"] = bool(getattr(perchance_worker, "_pc_bootstrap_done", False))
_pc_status["bootstrap_error"] = getattr(perchance_worker, "_pc_bootstrap_error", None)
print(_pc_json.dumps(_pc_status))"#;
// The worker blocks inside bootstrap(variant), so run it on a daemon thread and
// poll status() for real byte counters. The variant is one of the worker's
// VARIANT_KEYS and is chosen before the runtime is created.
fn bootstrap_code(variant: &str) -> String {
    let variant = normalize_variant(Some(variant));
    format!(
        r#"import threading as _pc_threading
def _pc_bootstrap_job():
    try:
        perchance_worker.bootstrap("{variant}")
        perchance_worker._pc_bootstrap_done = True
    except Exception as _pc_exc:
        perchance_worker._pc_bootstrap_error = type(_pc_exc).__name__
perchance_worker._pc_bootstrap_done = False
perchance_worker._pc_bootstrap_error = None
_pc_threading.Thread(target=_pc_bootstrap_job, daemon=True).start()"#
    )
}

const WORKER_START_COMFY_CODE: &str = "perchance_worker.start_comfy()";
const WORKER_INTERRUPT_CODE: &str = "perchance_worker.interrupt()";
const WORKER_SCRIPT: &str = include_str!("colab_worker/moss_worker.py");

/// `None` or an unknown value means `sft`, matching the worker default.
fn normalize_variant(value: Option<&str>) -> String {
    match value.map(str::trim) {
        Some("base") => "base".to_string(),
        _ => "sft".to_string(),
    }
}

/// A runtime that has already generated uses that model; otherwise the
/// frontend-selected variant decides what bootstrap downloads.
fn choose_bootstrap_variant(requested: Option<&str>, last_generated: Option<&str>) -> String {
    last_generated
        .map(|value| normalize_variant(Some(value)))
        .unwrap_or_else(|| normalize_variant(requested))
}

const SAMPLERS: [&str; 9] = [
    "er_sde",
    "euler",
    "euler_ancestral",
    "dpmpp_2m",
    "dpmpp_sde",
    "dpmpp_2m_sde",
    "uni_pc",
    "res_multistep",
    "lcm",
];
const SCHEDULERS: [&str; 7] = [
    "simple",
    "normal",
    "karras",
    "exponential",
    "sgm_uniform",
    "ddim_uniform",
    "beta",
];

/// Stable, safe detail codes carried by the snapshot.
pub mod codes {
    pub const ALLOCATION_WINDOW_ELAPSED: &str = "allocation_window_elapsed";
    pub const CAPACITY_UNAVAILABLE: &str = "capacity_unavailable";
    pub const QUOTA_USED_UP: &str = "quota_used_up";
    pub const TOO_MANY_RUNTIMES: &str = "too_many_runtimes";
    pub const ALLOCATION_REFUSED: &str = "allocation_refused";
    pub const CLEANUP_PENDING: &str = "cleanup_pending";
    pub const CREATE_PENDING: &str = "create_pending";
    pub const AUTH: &str = "auth";
    pub const OWNED_RUNTIME_FOUND: &str = "owned_runtime_found";
    pub const RUNTIME_LOST: &str = "runtime_lost";
    pub const OWNERSHIP_MISMATCH: &str = "ownership_mismatch";
    pub const WORKER_NOT_READY: &str = "worker_not_ready";
    pub const WORKER_UNREADABLE: &str = "worker_unreadable";
    pub const WORKER_ERROR: &str = "worker_error";
    pub const BOOTSTRAP_TIMEOUT: &str = "bootstrap_timeout";
    pub const KERNEL_TIMEOUT: &str = "kernel_timeout";
    pub const KERNEL_ERROR: &str = "kernel_error";
    pub const NETWORK: &str = "network";
    pub const RATE_LIMITED: &str = "rate_limited";
    pub const PROTOCOL: &str = "protocol";
    pub const JOURNAL_RESET: &str = "journal_reset";
    pub const RUNTIME_UNREACHABLE: &str = "runtime_unreachable";
    pub const RUNTIME_NOT_READY: &str = "runtime_not_ready";
    pub const GENERATION_FAILED: &str = "generation_failed";
}

fn code_message(code: &str) -> String {
    let text = match code {
        codes::ALLOCATION_WINDOW_ELAPSED => {
            "Colab has not confirmed the T4 runtime after 10 minutes. Startup is still pending; keep waiting or stop."
        }
        codes::CAPACITY_UNAVAILABLE => {
            "Colab has no T4 capacity for this account right now. Try again later, or use another provider."
        }
        codes::QUOTA_USED_UP => {
            "This Google account's Colab usage quota is used up. Try again when it resets."
        }
        codes::TOO_MANY_RUNTIMES => {
            "This Google account already has the maximum number of active Colab runtimes. Close one in Colab, then try again."
        }
        codes::ALLOCATION_REFUSED => {
            "Colab refused this runtime request. Check Colab for an active runtime, then try again."
        }
        codes::CLEANUP_PENDING => {
            "Colab did not confirm that the app-owned runtime was removed. It may still be running; press Stop to try again."
        }
        codes::CREATE_PENDING => {
            "A pending Colab create may still complete. Start checks the recorded runtime id before creating anything."
        }
        codes::AUTH => {
            "Google sign-in needs to be renewed. Reconnect Google, then try again."
        }
        codes::RUNTIME_LOST => "The app-owned Colab runtime is gone.",
        codes::OWNERSHIP_MISMATCH => {
            "The saved runtime record does not belong to this installation, so the app will not touch that runtime."
        }
        codes::WORKER_NOT_READY => "The MOSS worker did not report ComfyUI ready.",
        codes::WORKER_UNREADABLE => "The MOSS worker returned an unreadable result.",
        codes::WORKER_ERROR => "The MOSS worker reported a Python error.",
        codes::BOOTSTRAP_TIMEOUT => "Colab setup did not finish within 45 minutes.",
        codes::KERNEL_TIMEOUT => "The Colab kernel did not answer in time.",
        codes::KERNEL_ERROR => "The Colab kernel reported an error.",
        codes::NETWORK => "The app could not reach Google Colab.",
        codes::RATE_LIMITED => {
            "Google Colab is rate limiting requests from this account. Wait a minute, then try again."
        }
        codes::PROTOCOL => "Google Colab returned an unexpected response.",
        codes::JOURNAL_RESET => {
            "The saved Colab ownership record was unreadable. Check Colab for a leftover runtime, then start again."
        }
        codes::RUNTIME_UNREACHABLE => {
            "The Colab runtime did not answer after it was created. Stop it, then start again."
        }
        codes::RUNTIME_NOT_READY => {
            "The Colab runtime exists but has not reported connection details yet."
        }
        codes::GENERATION_FAILED => "The MOSS worker did not return an image.",
        _ => "The Colab session could not continue.",
    };
    text.to_string()
}

// ---------------------------------------------------------------------------
// Snapshot and state machine
// ---------------------------------------------------------------------------

/// The only lifecycle states. Serialized exactly as written (snake case).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ColabState {
    SignedOut,
    Idle,
    WaitingForT4,
    RuntimeStarting,
    MossSetup,
    ModelLoading,
    Ready,
    Generating,
    Stopping,
    Stopped,
    RecoveryRequired,
    Error,
}

/// Real byte progress reported by the worker. There is deliberately no
/// percentage and no estimate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabDownload {
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub step: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabRuntimeSnapshot {
    pub state: ColabState,
    pub phase_started_at_ms: i64,
    pub detail_code: Option<String>,
    pub detail_message: Option<String>,
    pub runtime_id: Option<String>,
    pub request_id: Option<String>,
    pub cleanup_pending: bool,
    pub worker_version: Option<String>,
    pub account_email: Option<String>,
    pub download: Option<ColabDownload>,
}

#[derive(Debug, Clone)]
struct ColabMachine {
    state: ColabState,
    phase_started_at_ms: i64,
    detail_code: Option<String>,
    detail_message: Option<String>,
    runtime_id: Option<String>,
    request_id: Option<String>,
    cleanup_pending: bool,
    worker_version: Option<String>,
    account_email: Option<String>,
    download: Option<ColabDownload>,
}

impl ColabMachine {
    fn new(now_ms: i64) -> Self {
        Self {
            state: ColabState::Idle,
            phase_started_at_ms: now_ms,
            detail_code: None,
            detail_message: None,
            runtime_id: None,
            request_id: None,
            cleanup_pending: false,
            worker_version: None,
            account_email: None,
            download: None,
        }
    }

    fn snapshot(&self) -> ColabRuntimeSnapshot {
        ColabRuntimeSnapshot {
            state: self.state,
            phase_started_at_ms: self.phase_started_at_ms,
            detail_code: self.detail_code.clone(),
            detail_message: self.detail_message.clone(),
            runtime_id: self.runtime_id.clone(),
            request_id: self.request_id.clone(),
            cleanup_pending: self.cleanup_pending,
            worker_version: self.worker_version.clone(),
            account_email: self.account_email.clone(),
            download: self.download.clone(),
        }
    }

    fn apply(&mut self, state: ColabState, now_ms: i64) {
        if self.state != state {
            self.state = state;
            self.phase_started_at_ms = now_ms;
        }
        self.detail_code = None;
        self.detail_message = None;
    }

    /// A new logical Start always restarts the phase clock, even when the state
    /// is unchanged (for example a retry after the allocation window).
    fn begin_start(&mut self, state: ColabState, now_ms: i64) {
        self.state = state;
        self.phase_started_at_ms = now_ms;
        self.detail_code = None;
        self.detail_message = None;
    }

    fn set_detail(&mut self, code: &str, message: &str) {
        self.detail_code = Some(code.to_string());
        self.detail_message = Some(message.to_string());
    }

    /// Applies the 10 minute allocation rule without leaving `waiting_for_t4`.
    /// The phase start stays the Start click, even when resuming from
    /// `runtime_starting`. Returns true when the code was set by this call.
    fn tick_allocation(&mut self, allocation_started_ms: i64, now_ms: i64) -> bool {
        if self.state != ColabState::WaitingForT4
            || self.detail_code.as_deref() == Some(codes::ALLOCATION_WINDOW_ELAPSED)
        {
            return false;
        }
        if !allocation_window_elapsed(allocation_started_ms, now_ms) {
            return false;
        }
        self.state = ColabState::WaitingForT4;
        self.phase_started_at_ms = allocation_started_ms;
        self.set_detail(
            codes::ALLOCATION_WINDOW_ELAPSED,
            &code_message(codes::ALLOCATION_WINDOW_ELAPSED),
        );
        true
    }
}

fn allocation_window_elapsed(started_ms: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(started_ms) >= ALLOCATION_WINDOW.as_millis() as i64
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Journal and ownership
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum JournalPhase {
    #[default]
    Idle,
    Creating,
    Running,
    Stopping,
    RecoveryRequired,
}

/// Non-secret ownership record. Never holds a token or a prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabJournal {
    pub install_id: String,
    #[serde(default)]
    pub runtime_id: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub phase: JournalPhase,
    #[serde(default)]
    pub updated_at_ms: i64,
}

impl ColabJournal {
    fn fresh(install_id: String, now_ms: i64) -> Self {
        Self {
            install_id,
            runtime_id: None,
            request_id: None,
            phase: JournalPhase::Idle,
            updated_at_ms: now_ms,
        }
    }

    fn clear_runtime(&mut self, now_ms: i64) {
        self.runtime_id = None;
        self.request_id = None;
        self.phase = JournalPhase::Idle;
        self.updated_at_ms = now_ms;
    }
}

fn journal_cleanup_pending(phase: JournalPhase) -> bool {
    matches!(
        phase,
        JournalPhase::Creating | JournalPhase::Stopping | JournalPhase::RecoveryRequired
    )
}

/// True only for a runtime id recorded by this installation that may still
/// exist. A manually created runtime is never in the journal, so it is never
/// counted or touched.
fn journal_needs_close_warning(journal: &ColabJournal) -> bool {
    let Some(runtime_id) = journal.runtime_id.as_deref() else {
        return false;
    };
    if !valid_install_id(&journal.install_id)
        || !runtime_id_belongs_to(&journal.install_id, runtime_id)
    {
        return false;
    }
    matches!(
        journal.phase,
        JournalPhase::Creating | JournalPhase::Running
    ) || journal_cleanup_pending(journal.phase)
}

fn valid_install_id(raw: &str) -> bool {
    uuid::Uuid::parse_str(raw).is_ok()
}

/// First eight hex characters of the install id, lower case.
fn install_prefix(install_id: &str) -> String {
    let mut out = String::with_capacity(8);
    for ch in install_id.chars() {
        if ch.is_ascii_hexdigit() {
            out.push(ch.to_ascii_lowercase());
            if out.len() == 8 {
                break;
            }
        }
    }
    out
}

fn runtime_id_belongs_to(install_id: &str, runtime_id: &str) -> bool {
    let prefix = install_prefix(install_id);
    !prefix.is_empty()
        && valid_runtime_id(runtime_id)
        && runtime_id.starts_with(&format!("perchance-{prefix}-"))
}

/// RFC-1034: 1 to 63 characters, lower case letters, digits and hyphens,
/// starts with a letter, ends with a letter or digit.
fn valid_runtime_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 63 {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() {
        return false;
    }
    let last = id.chars().last().unwrap_or(first);
    if !last.is_ascii_alphanumeric() {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn runtime_id_for(install_id: &str) -> String {
    use rand::distributions::{Alphanumeric, DistString};
    let prefix = install_prefix(install_id);
    let mut rng = rand::thread_rng();
    let suffix = Alphanumeric.sample_string(&mut rng, 6).to_ascii_lowercase();
    format!("perchance-{prefix}-{suffix}")
}

fn valid_job_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    id.len() <= 64
        && first.is_ascii_alphanumeric()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Ownership proof is this app's journal file plus the runtime id prefix. The
/// journal is the app's own non-secret record; a runtime id that does not embed
/// the journal's install id is never adopted, attached, generated on or deleted.
fn verify_owned(journal: &ColabJournal, runtime_id: &str) -> bool {
    journal.runtime_id.as_deref() == Some(runtime_id)
        && valid_install_id(&journal.install_id)
        && runtime_id_belongs_to(&journal.install_id, runtime_id)
}

struct JournalLoad {
    journal: ColabJournal,
    reset: bool,
}

fn journal_path(dir: &Path) -> PathBuf {
    dir.join(JOURNAL_FILENAME)
}

/// Reads the journal, creating a fresh install id when absent. A corrupt file
/// is moved aside and reported so no runtime is ever guessed at.
fn load_journal(dir: &Path, now: i64) -> JournalLoad {
    let path = journal_path(dir);
    if let Ok(text) = fs::read_to_string(&path) {
        if let Ok(journal) = serde_json::from_str::<ColabJournal>(&text) {
            if valid_install_id(&journal.install_id) {
                return JournalLoad {
                    journal,
                    reset: false,
                };
            }
        }
    }

    let reset = path.exists();
    if reset {
        let backup = path.with_file_name(format!("{JOURNAL_FILENAME}.corrupt"));
        let _ = fs::rename(&path, backup);
    }
    let journal = ColabJournal::fresh(uuid::Uuid::new_v4().to_string(), now);
    let _ = write_journal(dir, &journal);
    JournalLoad { journal, reset }
}

fn write_journal(dir: &Path, journal: &ColabJournal) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|_| "Failed to create the Colab data folder.".to_string())?;
    let path = journal_path(dir);
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(journal)
        .map_err(|_| "Failed to encode the Colab ownership record.".to_string())?;
    fs::write(&tmp, body.as_bytes())
        .map_err(|_| "Failed to write the Colab ownership record.".to_string())?;
    // Windows rename does not replace an existing file, so fall back to an
    // in-place write. The record is non-secret and a torn write is detected as
    // `reset` on the next load, which never guesses ownership.
    if fs::rename(&tmp, &path).is_err() {
        fs::write(&path, body.as_bytes())
            .map_err(|_| "Failed to save the Colab ownership record.".to_string())?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// REST client
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ColabApiError {
    Auth,
    NotFound,
    Deadline,
    RateLimited,
    Refused(&'static str),
    Conflict,
    Network,
    Server(u16),
    Protocol,
}

impl ColabApiError {
    fn code(self) -> &'static str {
        match self {
            ColabApiError::Auth => codes::AUTH,
            ColabApiError::NotFound => codes::RUNTIME_LOST,
            ColabApiError::Deadline => codes::NETWORK,
            ColabApiError::RateLimited => codes::RATE_LIMITED,
            ColabApiError::Refused(code) => code,
            ColabApiError::Conflict => codes::ALLOCATION_REFUSED,
            ColabApiError::Network => codes::NETWORK,
            ColabApiError::Server(_) => codes::NETWORK,
            ColabApiError::Protocol => codes::PROTOCOL,
        }
    }
}

impl fmt::Display for ColabApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&code_message(self.code()))
    }
}

struct RuntimeInfo {
    runtime_id: String,
    connection: RuntimeConnection,
}

impl fmt::Debug for RuntimeInfo {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RuntimeInfo")
            .field("runtime_id", &self.runtime_id)
            .finish_non_exhaustive()
    }
}

enum RuntimeLookup {
    Absent,
    Present(RuntimeInfo),
    /// The runtime exists but `connectionInfo` was missing. Callers must treat
    /// this as "exists", never as "absent".
    Incomplete,
}

enum CreateOutcome {
    Ready(RuntimeInfo),
    Pending,
}

#[derive(Debug, Clone, Copy)]
struct RetryPolicy {
    initial_ms: u64,
    max_ms: u64,
}

const PRODUCTION_RETRY: RetryPolicy = RetryPolicy {
    initial_ms: 2_000,
    max_ms: 20_000,
};

#[derive(Debug, PartialEq, Eq)]
enum CreateFailure {
    WindowElapsed,
    Cancelled,
    Refused(&'static str),
    Finished(ColabApiError),
}

struct ColabApi {
    http: reqwest::Client,
    base: Url,
    token: Zeroizing<String>,
}

impl ColabApi {
    fn new(base: Url, token: String) -> Result<Self, ColabApiError> {
        validate_base(&base)?;
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .map_err(|_| ColabApiError::Protocol)?;
        Ok(Self {
            http,
            base,
            token: Zeroizing::new(token),
        })
    }

    fn runtime_url(&self, runtime_id: &str) -> Result<Url, ColabApiError> {
        if !valid_runtime_id(runtime_id) {
            return Err(ColabApiError::Protocol);
        }
        self.base
            .join(&format!("/v1beta/runtimes/{runtime_id}"))
            .map_err(|_| ColabApiError::Protocol)
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<(u16, String), ColabApiError> {
        let response = request
            .bearer_auth(self.token.as_str())
            .timeout(API_TIMEOUT)
            .send()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    ColabApiError::Deadline
                } else {
                    ColabApiError::Network
                }
            })?;
        let status = response.status().as_u16();
        let text = response.text().await.map_err(|_| ColabApiError::Network)?;
        Ok((status, text))
    }

    /// POST the idempotent create. The caller reuses both ids on every retry.
    async fn create(
        &self,
        runtime_id: &str,
        request_id: &str,
    ) -> Result<CreateOutcome, ColabApiError> {
        if !valid_runtime_id(runtime_id) || !valid_install_id(request_id) {
            return Err(ColabApiError::Protocol);
        }
        let mut url = self
            .base
            .join("/v1beta/runtimes")
            .map_err(|_| ColabApiError::Protocol)?;
        url.query_pairs_mut()
            .append_pair("requestId", request_id)
            .append_pair("runtimeId", runtime_id);
        let body = json!({
            "runtimeSpec": {
                "variant": "VARIANT_GPU",
                "accelerator": "T4",
                "shape": "SHAPE_STANDARD"
            }
        })
        .to_string();
        let request = self
            .http
            .post(url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body);
        let (status, text) = self.send(request).await?;

        if (200..300).contains(&status) {
            let value: Value = serde_json::from_str(&text).map_err(|_| ColabApiError::Protocol)?;
            if let Some(error) = value.get("error") {
                return Err(classify_error(error).unwrap_or(ColabApiError::Protocol));
            }
            let done = value.get("done").and_then(Value::as_bool).unwrap_or(false);
            if !done {
                return Ok(CreateOutcome::Pending);
            }
            let runtime = value.get("response").unwrap_or(&Value::Null);
            return match parse_runtime(runtime, runtime_id)? {
                Some(info) => Ok(CreateOutcome::Ready(info)),
                None => Ok(CreateOutcome::Pending),
            };
        }

        Err(classify_http(status, &text))
    }

    async fn get(&self, runtime_id: &str) -> Result<RuntimeLookup, ColabApiError> {
        let url = self.runtime_url(runtime_id)?;
        let (status, text) = self.send(self.http.get(url)).await?;
        if status == 404 {
            return Ok(RuntimeLookup::Absent);
        }
        if !(200..300).contains(&status) {
            return Err(classify_http(status, &text));
        }
        let value: Value = serde_json::from_str(&text).map_err(|_| ColabApiError::Protocol)?;
        match parse_runtime(&value, runtime_id)? {
            Some(info) => Ok(RuntimeLookup::Present(info)),
            None => Ok(RuntimeLookup::Incomplete),
        }
    }

    /// Returns true on a 2xx delete, false when the runtime was already absent.
    async fn delete(&self, runtime_id: &str) -> Result<bool, ColabApiError> {
        let url = self.runtime_url(runtime_id)?;
        let (status, text) = self.send(self.http.delete(url)).await?;
        if status == 404 {
            return Ok(false);
        }
        if !(200..300).contains(&status) {
            return Err(classify_http(status, &text));
        }
        Ok(true)
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum DeleteOutcome {
    Gone,
    StillPresent,
    Unverified(&'static str),
}

/// What the DELETE request told us, before verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeleteProbe {
    Accepted,
    AlreadyAbsent,
    Failed(&'static str),
}

/// What the verifying GET told us. `None` means DELETE failed, so no GET ran.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GetProbe {
    Absent,
    Present,
    Failed(&'static str),
}

fn classify_delete(delete: DeleteProbe, get: Option<GetProbe>) -> DeleteOutcome {
    match delete {
        DeleteProbe::Failed(code) => DeleteOutcome::Unverified(code),
        DeleteProbe::Accepted | DeleteProbe::AlreadyAbsent => match get {
            Some(GetProbe::Absent) => DeleteOutcome::Gone,
            Some(GetProbe::Present) => DeleteOutcome::StillPresent,
            Some(GetProbe::Failed(code)) => DeleteOutcome::Unverified(code),
            None => DeleteOutcome::Unverified(codes::NETWORK),
        },
    }
}

/// DELETE then GET the exact id. Anything short of a confirmed 404 stays
/// unverified so the journal keeps ownership.
async fn delete_verified(api: &ColabApi, runtime_id: &str) -> DeleteOutcome {
    let delete = match api.delete(runtime_id).await {
        Ok(_) => DeleteProbe::Accepted,
        Err(ColabApiError::NotFound) => DeleteProbe::AlreadyAbsent,
        Err(ColabApiError::Auth) => DeleteProbe::Failed(codes::AUTH),
        Err(_) => DeleteProbe::Failed(codes::NETWORK),
    };
    if let DeleteProbe::Failed(_) = delete {
        return classify_delete(delete, None);
    }
    let get = match api.get(runtime_id).await {
        Ok(RuntimeLookup::Absent) => GetProbe::Absent,
        Ok(_) => GetProbe::Present,
        Err(ColabApiError::Auth) => GetProbe::Failed(codes::AUTH),
        Err(_) => GetProbe::Failed(codes::NETWORK),
    };
    classify_delete(delete, Some(get))
}

fn validate_base(base: &Url) -> Result<(), ColabApiError> {
    let scheme_ok =
        base.scheme() == "https" || (base.scheme() == "http" && is_loopback(base.host_str()));
    if !scheme_ok || !base.username().is_empty() || base.password().is_some() {
        return Err(ColabApiError::Protocol);
    }
    Ok(())
}

fn validate_connection_url(raw: &str) -> Result<(), ColabApiError> {
    let parsed = Url::parse(raw).map_err(|_| ColabApiError::Protocol)?;
    validate_base(&parsed)
}

fn is_loopback(host: Option<&str>) -> bool {
    matches!(host, Some("127.0.0.1") | Some("localhost") | Some("::1"))
}

fn classify_http(status: u16, text: &str) -> ColabApiError {
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        if let Some(error) = value.get("error") {
            if let Some(classified) = classify_error(error) {
                return classified;
            }
        }
    }
    match status {
        401 | 403 => ColabApiError::Auth,
        404 => ColabApiError::NotFound,
        408 | 504 => ColabApiError::Deadline,
        409 => ColabApiError::Conflict,
        429 => ColabApiError::RateLimited,
        500..=599 => ColabApiError::Server(status),
        _ => ColabApiError::Protocol,
    }
}

fn classify_error(error: &Value) -> Option<ColabApiError> {
    let code = error.get("code").and_then(Value::as_i64);
    let status = error
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    match code {
        Some(3) => Some(ColabApiError::Protocol),
        Some(4) => Some(ColabApiError::Deadline),
        Some(5) => Some(ColabApiError::NotFound),
        Some(6) => Some(ColabApiError::Conflict),
        Some(7) | Some(16) => Some(ColabApiError::Auth),
        Some(8) => Some(ColabApiError::RateLimited),
        Some(9) => Some(ColabApiError::Refused(reason_code(error))),
        Some(14) => Some(ColabApiError::Server(503)),
        Some(_) | None => {
            if status.contains("DEADLINE") {
                Some(ColabApiError::Deadline)
            } else if status.contains("FAILED_PRECONDITION") {
                Some(ColabApiError::Refused(reason_code(error)))
            } else if status.contains("RESOURCE_EXHAUSTED") {
                Some(ColabApiError::RateLimited)
            } else if status.contains("ALREADY_EXISTS") {
                Some(ColabApiError::Conflict)
            } else if status.contains("PERMISSION") || status.contains("UNAUTHENTICATED") {
                Some(ColabApiError::Auth)
            } else {
                None
            }
        }
    }
}

fn reason_code(error: &Value) -> &'static str {
    if let Some(details) = error.get("details").and_then(Value::as_array) {
        for detail in details {
            if let Some(reason) = detail
                .get("reason")
                .or_else(|| detail.get("metadata").and_then(|m| m.get("reason")))
                .and_then(Value::as_str)
            {
                return map_reason(reason);
            }
        }
    }
    error
        .get("message")
        .and_then(Value::as_str)
        .map(map_reason)
        .unwrap_or(codes::ALLOCATION_REFUSED)
}

fn map_reason(raw: &str) -> &'static str {
    let reason = raw.to_ascii_lowercase();
    if reason.contains("quota") {
        codes::QUOTA_USED_UP
    } else if reason.contains("too_many")
        || reason.contains("too many")
        || reason.contains("active_runtimes")
        || reason.contains("max_runtimes")
    {
        codes::TOO_MANY_RUNTIMES
    } else if reason.contains("capacity")
        || reason.contains("no_backend")
        || reason.contains("no backend")
    {
        codes::CAPACITY_UNAVAILABLE
    } else {
        codes::ALLOCATION_REFUSED
    }
}

/// Parses a Runtime and requires `name` to be `runtimes/<expected id>`, so a
/// response for another runtime (or one with no name) can never be adopted.
fn parse_runtime(value: &Value, expected_id: &str) -> Result<Option<RuntimeInfo>, ColabApiError> {
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .ok_or(ColabApiError::Protocol)?;
    let id = name
        .strip_prefix("runtimes/")
        .ok_or(ColabApiError::Protocol)?;
    if id != expected_id || !valid_runtime_id(id) {
        return Err(ColabApiError::Protocol);
    }
    let Some(info) = value.get("connectionInfo") else {
        return Ok(None);
    };
    let raw_url = info.get("url").and_then(Value::as_str).unwrap_or("");
    let token = info.get("token").and_then(Value::as_str).unwrap_or("");
    if raw_url.is_empty() || token.is_empty() {
        return Ok(None);
    }
    validate_connection_url(raw_url)?;
    let expires_at_ms = info
        .get("expireTime")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_ms)
        .unwrap_or_else(|| now_ms() + 55 * 60 * 1000);
    Ok(Some(RuntimeInfo {
        runtime_id: expected_id.to_string(),
        connection: RuntimeConnection {
            url: raw_url.to_string(),
            proxy_token: token.to_string(),
            expires_at_ms,
        },
    }))
}

fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let year: i64 = text.get(0..4)?.parse().ok()?;
    let month: u32 = text.get(5..7)?.parse().ok()?;
    let day: u32 = text.get(8..10)?.parse().ok()?;
    let hour: i64 = text.get(11..13)?.parse().ok()?;
    let minute: i64 = text.get(14..16)?.parse().ok()?;
    let second: i64 = text.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut offset_minutes = 0i64;
    let mut index = 19;
    let mut millis = 0i64;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        let fraction = &text[start..index];
        let take = fraction.len().min(3);
        if take > 0 {
            let value: i64 = fraction[..take].parse().unwrap_or(0);
            millis = match take {
                1 => value * 100,
                2 => value * 10,
                _ => value,
            };
        }
    }
    match bytes.get(index).copied() {
        Some(b'Z') | Some(b'z') => {}
        Some(sign @ (b'+' | b'-')) => {
            let hours: i64 = text.get(index + 1..index + 3)?.parse().ok()?;
            let minutes: i64 = text.get(index + 4..index + 6)?.parse().ok()?;
            offset_minutes = (hours * 60 + minutes) * if sign == b'-' { -1 } else { 1 };
        }
        _ => return None,
    }
    let days = days_from_civil(year, month, day);
    Some(
        ((days * 86_400 + hour * 3_600 + minute * 60 + second - offset_minutes * 60) * 1000
            + millis)
            .max(0),
    )
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = (if month > 2 { month - 3 } else { month + 9 }) as i64;
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

async fn sleep_cancelable(ms: u64, rx: &mut watch::Receiver<bool>) -> Result<(), CreateFailure> {
    if *rx.borrow() {
        return Err(CreateFailure::Cancelled);
    }
    tokio::select! {
        _ = rx.changed() => Err(CreateFailure::Cancelled),
        _ = tokio::time::sleep(Duration::from_millis(ms)) => Ok(()),
    }
}

/// Repeats the identical create call until the runtime exists, the allocation
/// window closes, or the user cancels. A GET of the same id is used between
/// attempts so a completed create is picked up without a new request.
async fn create_until_ready(
    api: &ColabApi,
    runtime_id: &str,
    request_id: &str,
    allocation_started_ms: i64,
    window: Duration,
    policy: RetryPolicy,
    cancel: &mut watch::Receiver<bool>,
) -> Result<RuntimeInfo, CreateFailure> {
    let deadline = allocation_started_ms + window.as_millis() as i64;
    let mut backoff = policy.initial_ms;
    let mut conflict_attempts = 0u8;

    loop {
        if now_ms() >= deadline {
            return Err(CreateFailure::WindowElapsed);
        }
        if *cancel.borrow() {
            return Err(CreateFailure::Cancelled);
        }

        let outcome = tokio::select! {
            _ = cancel.changed() => return Err(CreateFailure::Cancelled),
            result = api.create(runtime_id, request_id) => result,
        };

        match outcome {
            Ok(CreateOutcome::Ready(info)) => return Ok(info),
            Ok(CreateOutcome::Pending) => {}
            Err(ColabApiError::Deadline) | Err(ColabApiError::Network) => {}
            Err(ColabApiError::RateLimited) => {
                sleep_cancelable(backoff, cancel).await?;
                backoff = (backoff * 2).min(policy.max_ms);
                continue;
            }
            Err(ColabApiError::Conflict) => {
                conflict_attempts += 1;
                if conflict_attempts > 4 {
                    // Repeated ALREADY_EXISTS without a runtime is a session
                    // conflict; stop retrying and show the safe reason.
                    return Err(CreateFailure::Finished(ColabApiError::Conflict));
                }
                let lookup = tokio::select! {
                    _ = cancel.changed() => return Err(CreateFailure::Cancelled),
                    result = api.get(runtime_id) => result,
                };
                match lookup {
                    Ok(RuntimeLookup::Present(info)) => return Ok(info),
                    Ok(_) => {}
                    Err(ColabApiError::Auth) => {
                        return Err(CreateFailure::Finished(ColabApiError::Auth))
                    }
                    Err(_) => {}
                }
                sleep_cancelable(backoff, cancel).await?;
                backoff = (backoff * 2).min(policy.max_ms);
                continue;
            }
            Err(ColabApiError::Refused(code)) => return Err(CreateFailure::Refused(code)),
            Err(other) => return Err(CreateFailure::Finished(other)),
        }

        sleep_cancelable(backoff, cancel).await?;
        backoff = (backoff * 2).min(policy.max_ms);

        let lookup = tokio::select! {
            _ = cancel.changed() => return Err(CreateFailure::Cancelled),
            result = api.get(runtime_id) => result,
        };
        match lookup {
            Ok(RuntimeLookup::Present(info)) => return Ok(info),
            Ok(RuntimeLookup::Absent) | Ok(RuntimeLookup::Incomplete) => {}
            Err(ColabApiError::Auth) => return Err(CreateFailure::Finished(ColabApiError::Auth)),
            Err(ColabApiError::Protocol) => {
                return Err(CreateFailure::Finished(ColabApiError::Protocol))
            }
            Err(_) => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Worker result parsing and validation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabActual {
    pub variant: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub steps: Option<u32>,
    pub cfg: Option<f32>,
    pub sampler_name: Option<String>,
    pub scheduler: Option<String>,
    pub seed: Option<i64>,
    pub enable_slg: Option<bool>,
}

impl Default for ColabActual {
    fn default() -> Self {
        Self {
            variant: None,
            width: None,
            height: None,
            steps: None,
            cfg: None,
            sampler_name: None,
            scheduler: None,
            seed: None,
            enable_slg: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct WorkerStatus {
    worker_version: Option<String>,
    comfy_ready: Option<bool>,
    bootstrapped: Option<bool>,
    bootstrap_failed: bool,
    download: Option<ColabDownload>,
    /// Worker model key (`sft`, `base`, ...) to whether the exact file is present.
    models: BTreeMap<String, bool>,
}

impl WorkerStatus {
    fn from_value(value: &Value) -> Self {
        let phase = string_field(value, &["phase"]);
        let bootstrapped = bool_field(
            value,
            &[
                "bootstrap_done",
                "bootstrapped",
                "bootstrap_complete",
                "bootstrap_done_flag",
            ],
        )
        .or_else(|| {
            if phase.as_deref() == Some("ready") {
                Some(true)
            } else {
                None
            }
        });
        let mut models = BTreeMap::new();
        if let Some(map) = value.get("models").and_then(Value::as_object) {
            for (key, entry) in map {
                if let Some(present) = entry.get("present").and_then(Value::as_bool) {
                    models.insert(key.clone(), present);
                }
            }
        }
        Self {
            worker_version: string_field(value, &["worker_version", "workerVersion", "version"]),
            comfy_ready: bool_field(
                value,
                &[
                    "comfy_running",
                    "comfy_ready",
                    "comfyReady",
                    "comfyui_ready",
                    "ready_for_generation",
                ],
            )
            .or_else(|| {
                value
                    .get("comfy")
                    .and_then(|c| bool_field(c, &["ready", "running", "comfy_ready"]))
            }),
            bootstrapped,
            bootstrap_failed: value
                .get("bootstrap_error")
                .map(|error| !error.is_null())
                .unwrap_or(false),
            download: value
                .get("download")
                .and_then(parse_download)
                .or_else(|| parse_top_level_download(value)),
            models,
        }
    }

    fn model_present(&self, variant: &str) -> Option<bool> {
        self.models.get(variant).copied()
    }
}

/// A generation may only use the variant already installed on this runtime.
/// Anything else would start a multi-GB download inside the generation budget.
fn variant_model_error(status: &WorkerStatus, variant: &str) -> Option<String> {
    match status.model_present(variant) {
        Some(true) => None,
        Some(false) => Some(format!(
            "The {variant} model is not present on this Colab runtime. Stop the runtime and start it again with {variant} selected."
        )),
        None => Some(
            "The Colab worker did not report model status. Stop the runtime and start it again."
                .to_string(),
        ),
    }
}

fn string_field(value: &Value, names: &[&str]) -> Option<String> {
    for name in names {
        if let Some(text) = value.get(*name).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn bool_field(value: &Value, names: &[&str]) -> Option<bool> {
    for name in names {
        if let Some(flag) = value.get(*name).and_then(Value::as_bool) {
            return Some(flag);
        }
    }
    None
}

fn parse_top_level_download(value: &Value) -> Option<ColabDownload> {
    let bytes_done = value
        .get("bytes_done")
        .or_else(|| value.get("bytesDone"))
        .and_then(Value::as_u64)?;
    let bytes_total = value
        .get("bytes_total")
        .or_else(|| value.get("bytesTotal"))
        .and_then(Value::as_u64)?;
    if bytes_total == 0 || bytes_done > bytes_total {
        return None;
    }
    let step = string_field(value, &["current_step", "phase", "step"])
        .unwrap_or_else(|| "downloading".to_string());
    Some(ColabDownload {
        bytes_done,
        bytes_total,
        step,
    })
}

fn parse_download(value: &Value) -> Option<ColabDownload> {
    let bytes_done = value
        .get("bytes_done")
        .or_else(|| value.get("bytesDone"))
        .and_then(Value::as_u64)?;
    let bytes_total = value
        .get("bytes_total")
        .or_else(|| value.get("bytesTotal"))
        .and_then(Value::as_u64)?;
    if bytes_total == 0 || bytes_done > bytes_total {
        return None;
    }
    let step = value
        .get("step")
        .and_then(Value::as_str)
        .unwrap_or("downloading")
        .to_string();
    Some(ColabDownload {
        bytes_done,
        bytes_total,
        step,
    })
}

fn parse_worker_json(output: &ExecOutput) -> Result<Value, &'static str> {
    if output.error.is_some() {
        return Err(codes::WORKER_ERROR);
    }
    for line in output.stdout.lines().rev() {
        let trimmed = line.trim();
        if trimmed.starts_with('{') {
            if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                return Ok(value);
            }
        }
    }
    if let Some(result) = output.result_json.as_deref() {
        if let Ok(value) = serde_json::from_str::<Value>(result.trim()) {
            return Ok(value);
        }
    }
    Err(codes::WORKER_UNREADABLE)
}

fn parse_actual(result: &Value) -> ColabActual {
    let actual = result.get("actual").unwrap_or(&Value::Null);
    let source = if actual.is_object() { actual } else { result };
    ColabActual {
        variant: string_field(source, &["variant"]),
        width: number_field(source, &["width"]).and_then(|v| u32::try_from(v).ok()),
        height: number_field(source, &["height"]).and_then(|v| u32::try_from(v).ok()),
        steps: number_field(source, &["steps"]).and_then(|v| u32::try_from(v).ok()),
        cfg: number_field(source, &["cfg"])
            .map(|v| v as f32)
            .filter(|v| v.is_finite()),
        sampler_name: string_field(source, &["sampler_name", "samplerName", "sampler"]),
        scheduler: string_field(source, &["scheduler"]),
        seed: number_field(source, &["seed"]),
        enable_slg: bool_field(source, &["enable_slg", "enableSlg"]),
    }
}

fn number_field(value: &Value, names: &[&str]) -> Option<i64> {
    for name in names {
        if let Some(number) = value.get(*name).and_then(Value::as_i64) {
            return Some(number);
        }
    }
    None
}

fn worker_reported_failure(result: &Value) -> bool {
    result.get("ok").and_then(Value::as_bool) == Some(false)
}

fn worker_output_paths(result: &Value) -> Result<Vec<String>, &'static str> {
    let mut paths = Vec::new();
    if let Some(items) = result.get("images").and_then(Value::as_array) {
        for item in items {
            if let Some(name) = item.as_str() {
                paths.push(safe_output_path(name, "").ok_or(codes::GENERATION_FAILED)?);
            } else if let Some(name) = item.get("filename").and_then(Value::as_str) {
                let subfolder = item.get("subfolder").and_then(Value::as_str).unwrap_or("");
                paths.push(safe_output_path(name, subfolder).ok_or(codes::GENERATION_FAILED)?);
            }
        }
    }
    if paths.is_empty() {
        if let Some(items) = result.get("files").and_then(Value::as_array) {
            for item in items {
                let Some(name) = item.as_str() else {
                    continue;
                };
                paths.push(safe_output_path(name, "").ok_or(codes::GENERATION_FAILED)?);
            }
        }
    }
    if paths.is_empty() {
        if let Some(name) = result.get("filename").and_then(Value::as_str) {
            paths.push(safe_output_path(name, "").ok_or(codes::GENERATION_FAILED)?);
        }
    }
    if paths.is_empty() || paths.len() > MAX_IMAGES {
        return Err(codes::GENERATION_FAILED);
    }
    Ok(paths)
}

fn safe_path_part(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 128
        && part != "."
        && part != ".."
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

/// Accepts the worker's `filename` plus its optional `subfolder`. Only plain
/// path segments are kept so a runtime response can never address another path.
fn safe_output_path(filename: &str, subfolder: &str) -> Option<String> {
    if filename.contains('/') || filename.contains('\\') || !safe_path_part(filename) {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in subfolder
        .split(['/', '\\'])
        .filter(|value| !value.is_empty())
    {
        if !safe_path_part(part) {
            return None;
        }
        parts.push(part);
    }
    parts.push(filename);
    Some(parts.join("/"))
}

fn is_png(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])
}

fn validate_request(request: &ColabGenerateRequest) -> Result<(), String> {
    if !valid_job_id(&request.request_id) {
        return Err(
            "requestId must be 1 to 64 letters, digits, hyphens or underscores.".to_string(),
        );
    }
    if request.variant != "sft" && request.variant != "base" {
        return Err("variant must be sft or base.".to_string());
    }
    let prompt_len = request.prompt.chars().count();
    if prompt_len == 0 || prompt_len > 4000 {
        return Err("prompt must be 1 to 4000 characters.".to_string());
    }
    if request.negative_prompt.chars().count() > 4000 {
        return Err("negativePrompt must be at most 4000 characters.".to_string());
    }
    for (name, value) in [("width", request.width), ("height", request.height)] {
        if !(512..=2048).contains(&value) || value % 16 != 0 {
            return Err(format!(
                "{name} must be an integer from 512 to 2048 in steps of 16."
            ));
        }
    }
    if !(10..=50).contains(&request.steps) {
        return Err("steps must be an integer from 10 to 50.".to_string());
    }
    if !request.cfg.is_finite() || !(0.0..=30.0).contains(&request.cfg) {
        return Err("cfg must be a finite number from 0 to 30.".to_string());
    }
    if !SAMPLERS.contains(&request.sampler_name.as_str()) {
        return Err("samplerName is not supported.".to_string());
    }
    if !SCHEDULERS.contains(&request.scheduler.as_str()) {
        return Err("scheduler is not supported.".to_string());
    }
    if !(0..=2_147_483_647).contains(&request.seed) {
        return Err("seed must be an integer from 0 to 2147483647.".to_string());
    }
    Ok(())
}

fn build_job(request: &ColabGenerateRequest) -> Value {
    json!({
        "variant": request.variant,
        "prompt": request.prompt,
        "negative_prompt": request.negative_prompt,
        "width": request.width,
        "height": request.height,
        "steps": request.steps,
        "cfg": request.cfg,
        "sampler_name": request.sampler_name,
        "scheduler": request.scheduler,
        "seed": request.seed,
        "enable_slg": request.enable_slg,
    })
}

/// The only code sent for a job. The job id was validated to alphanumerics,
/// hyphens and underscores, and the prompt only ever travels in the JSON file.
fn run_job_code(job_id: &str) -> String {
    format!("print(perchance_worker.run_job('{JOB_DIR}/{job_id}.json'))")
}

// ---------------------------------------------------------------------------
// Flow errors
// ---------------------------------------------------------------------------

#[derive(Debug)]
enum FlowError {
    Cancelled,
    Refused(&'static str),
    Api(ColabApiError),
    Kernel(KernelError),
    Detail(&'static str),
}

impl From<CreateFailure> for FlowError {
    fn from(value: CreateFailure) -> Self {
        match value {
            CreateFailure::WindowElapsed => FlowError::Detail(codes::ALLOCATION_WINDOW_ELAPSED),
            CreateFailure::Cancelled => FlowError::Cancelled,
            CreateFailure::Refused(code) => FlowError::Refused(code),
            CreateFailure::Finished(error) => FlowError::Api(error),
        }
    }
}

impl FlowError {
    fn code(&self) -> &'static str {
        match self {
            FlowError::Cancelled => codes::PROTOCOL,
            FlowError::Refused(code) => code,
            FlowError::Api(error) => error.code(),
            FlowError::Kernel(KernelError::Timeout(_)) => codes::KERNEL_TIMEOUT,
            FlowError::Kernel(KernelError::Auth(_)) => codes::AUTH,
            FlowError::Kernel(KernelError::Connection(_)) => codes::NETWORK,
            FlowError::Kernel(KernelError::Protocol(_)) => codes::PROTOCOL,
            FlowError::Kernel(KernelError::Remote(_)) => codes::KERNEL_ERROR,
            FlowError::Detail(code) => code,
        }
    }
}

impl From<ColabApiError> for FlowError {
    fn from(value: ColabApiError) -> Self {
        FlowError::Api(value)
    }
}

impl From<KernelError> for FlowError {
    fn from(value: KernelError) -> Self {
        FlowError::Kernel(value)
    }
}

async fn cancelable<T>(
    rx: &mut watch::Receiver<bool>,
    future: impl Future<Output = T>,
) -> Result<T, FlowError> {
    if *rx.borrow() {
        return Err(FlowError::Cancelled);
    }
    tokio::select! {
        _ = rx.changed() => Err(FlowError::Cancelled),
        value = future => Ok(value),
    }
}

async fn sleep_flow(ms: u64, rx: &mut watch::Receiver<bool>) -> Result<(), FlowError> {
    if *rx.borrow() {
        return Err(FlowError::Cancelled);
    }
    tokio::select! {
        _ = rx.changed() => Err(FlowError::Cancelled),
        _ = tokio::time::sleep(Duration::from_millis(ms)) => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// Shared process state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpKind {
    Start,
    Generate,
}

struct RuntimeSlot {
    connection: RuntimeConnection,
    kernel_id: Option<String>,
    session_id: String,
    worker_version: Option<String>,
}

struct Lifecycle {
    dir: PathBuf,
    journal: ColabJournal,
    machine: ColabMachine,
    slot: Option<RuntimeSlot>,
    /// Variant chosen for the next bootstrap of this runtime.
    bootstrap_variant: String,
    /// Last variant this runtime generated, used to pick a bootstrap variant.
    last_generate_variant: Option<String>,
}

impl Lifecycle {
    fn new(now: i64) -> Self {
        Self {
            dir: PathBuf::new(),
            journal: ColabJournal::fresh(String::new(), now),
            machine: ColabMachine::new(now),
            slot: None,
            bootstrap_variant: "sft".to_string(),
            last_generate_variant: None,
        }
    }

    fn persist(&self) -> Result<(), String> {
        if self.dir.as_os_str().is_empty() {
            return Err("Colab data folder is not loaded.".to_string());
        }
        write_journal(&self.dir, &self.journal)
    }

    fn ids(&self) -> Result<(String, String), FlowError> {
        match (
            self.journal.runtime_id.clone(),
            self.journal.request_id.clone(),
        ) {
            (Some(runtime), Some(request))
                if valid_runtime_id(&runtime) && valid_install_id(&request) =>
            {
                Ok((runtime, request))
            }
            _ => Err(FlowError::Detail(codes::PROTOCOL)),
        }
    }

    fn mint_request(&mut self, now: i64) -> Result<(), FlowError> {
        self.journal.request_id = Some(uuid::Uuid::new_v4().to_string());
        self.journal.runtime_id = Some(runtime_id_for(&self.journal.install_id));
        self.journal.phase = JournalPhase::Creating;
        self.journal.updated_at_ms = now;
        self.last_generate_variant = None;
        self.persist()
            .map_err(|_| FlowError::Detail(codes::PROTOCOL))
    }

    fn lose_runtime(&mut self, now: i64) {
        self.slot = None;
        self.last_generate_variant = None;
        self.journal.clear_runtime(now);
        let _ = self.persist();
        self.machine.runtime_id = None;
        self.machine.request_id = None;
        self.machine.worker_version = None;
        self.machine.download = None;
        self.machine.cleanup_pending = false;
    }
}

struct ColabShared {
    lifecycle: Mutex<Lifecycle>,
    active: AtomicBool,
    cancel: StdMutex<Option<watch::Sender<bool>>>,
    cancel_kind: StdMutex<Option<OpKind>>,
    cached: StdMutex<ColabRuntimeSnapshot>,
}

impl ColabShared {
    fn new() -> Self {
        let now = now_ms();
        let machine = ColabMachine::new(now);
        Self {
            lifecycle: Mutex::new(Lifecycle::new(now)),
            active: AtomicBool::new(false),
            cancel: StdMutex::new(None),
            cancel_kind: StdMutex::new(None),
            cached: StdMutex::new(machine.snapshot()),
        }
    }

    fn cached(&self) -> ColabRuntimeSnapshot {
        lock_std(&self.cached).clone()
    }

    fn store(&self, snapshot: &ColabRuntimeSnapshot) {
        *lock_std(&self.cached) = snapshot.clone();
    }

    fn register_cancel(&self, kind: OpKind) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        *lock_std(&self.cancel) = Some(tx);
        *lock_std(&self.cancel_kind) = Some(kind);
        rx
    }

    fn request_cancel(&self) -> bool {
        if let Some(tx) = lock_std(&self.cancel).as_ref() {
            let _ = tx.send(true);
            return true;
        }
        false
    }

    fn cancel_generation(&self) -> bool {
        if *lock_std(&self.cancel_kind) == Some(OpKind::Generate) {
            return self.request_cancel();
        }
        false
    }
}

static SHARED: OnceLock<ColabShared> = OnceLock::new();

fn shared() -> &'static ColabShared {
    SHARED.get_or_init(ColabShared::new)
}

fn lock_std<T>(mutex: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Keeps one lifecycle operation active. Dropping it clears the cancel sender
/// and releases the serialization flag.
struct ActiveOp {
    _kind: OpKind,
}

impl ActiveOp {
    fn begin(kind: OpKind) -> Option<Self> {
        if shared().active.swap(true, Ordering::SeqCst) {
            return None;
        }
        *lock_std(&shared().cancel_kind) = Some(kind);
        Some(Self { _kind: kind })
    }
}

impl Drop for ActiveOp {
    fn drop(&mut self) {
        let shared = shared();
        if let Ok(mut guard) = shared.cancel.lock() {
            *guard = None;
        }
        if let Ok(mut kind) = shared.cancel_kind.lock() {
            *kind = None;
        }
        shared.active.store(false, Ordering::SeqCst);
    }
}

fn publish(app: &AppHandle, machine: &ColabMachine) -> ColabRuntimeSnapshot {
    let snapshot = machine.snapshot();
    shared().store(&snapshot);
    let _ = app.emit(STATE_EVENT, snapshot.clone());
    snapshot
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|_| "Failed to resolve the app data folder.".to_string())
}

fn colab_base_url() -> Url {
    Url::parse(COLAB_API_BASE).expect("static Colab API URL")
}

fn build_api(token: &AccessToken) -> Result<ColabApi, String> {
    ColabApi::new(colab_base_url(), token.expose().to_string())
        .map_err(|_| code_message(codes::PROTOCOL))
}

fn safe_oauth_message(error: OAuthError) -> String {
    error.safe_message()
}

/// Loads the journal into the lifecycle. Returns an error string when the
/// record was corrupt, which always forces a recovery snapshot, never a start.
fn load_into_lifecycle(app: &AppHandle, life: &mut Lifecycle, now: i64) -> Result<bool, String> {
    let dir = data_dir(app)?;
    let load = load_journal(&dir, now);
    life.dir = dir;
    life.journal = load.journal;
    Ok(load.reset)
}

fn recovery_snapshot(life: &mut Lifecycle, code: &str, now: i64) -> ColabRuntimeSnapshot {
    life.machine.apply(ColabState::RecoveryRequired, now);
    life.machine.set_detail(code, &code_message(code));
    life.machine.cleanup_pending = true;
    life.machine.runtime_id = life.journal.runtime_id.clone();
    life.machine.request_id = life.journal.request_id.clone();
    life.machine.snapshot()
}

// ---------------------------------------------------------------------------
// Start flow
// ---------------------------------------------------------------------------

fn prepare_journal_for_start(life: &mut Lifecycle, now: i64) -> Result<(), String> {
    match life.journal.phase {
        JournalPhase::Idle => {
            life.journal.request_id = Some(uuid::Uuid::new_v4().to_string());
            life.journal.runtime_id = Some(runtime_id_for(&life.journal.install_id));
            life.journal.phase = JournalPhase::Creating;
        }
        JournalPhase::Creating => {
            if life.journal.request_id.is_none() || life.journal.runtime_id.is_none() {
                life.journal.request_id = Some(uuid::Uuid::new_v4().to_string());
                life.journal.runtime_id = Some(runtime_id_for(&life.journal.install_id));
            }
        }
        JournalPhase::Running => {}
        JournalPhase::Stopping | JournalPhase::RecoveryRequired => {
            return Err("A previous Colab runtime may still exist. Press Stop first.".to_string());
        }
    }
    if let Some(runtime_id) = life.journal.runtime_id.as_deref() {
        if !runtime_id_belongs_to(&life.journal.install_id, runtime_id) {
            return Err(
                "The saved Colab runtime record does not belong to this installation.".to_string(),
            );
        }
    }
    if let Some(request_id) = life.journal.request_id.as_deref() {
        if !valid_install_id(request_id) {
            return Err("The saved Colab request id is not a valid UUID.".to_string());
        }
    }
    life.journal.updated_at_ms = now;
    life.persist()?;
    Ok(())
}

async fn create_from_journal(
    app: &AppHandle,
    api: &ColabApi,
    life: &mut Lifecycle,
    allocation_started_ms: i64,
    rx: &mut watch::Receiver<bool>,
) -> Result<Option<RuntimeInfo>, FlowError> {
    let (runtime_id, request_id) = life.ids()?;
    match create_until_ready(
        api,
        &runtime_id,
        &request_id,
        allocation_started_ms,
        ALLOCATION_WINDOW,
        PRODUCTION_RETRY,
        rx,
    )
    .await
    {
        Ok(info) => Ok(Some(info)),
        Err(CreateFailure::WindowElapsed) => {
            let now = now_ms();
            life.machine.tick_allocation(allocation_started_ms, now);
            life.machine.cleanup_pending = false;
            life.machine.runtime_id = Some(runtime_id);
            life.machine.request_id = Some(request_id);
            publish(app, &life.machine);
            Ok(None)
        }
        Err(other) => Err(FlowError::from(other)),
    }
}

fn attach_runtime(life: &mut Lifecycle, info: RuntimeInfo, now: i64) -> Result<(), FlowError> {
    life.journal.phase = JournalPhase::Running;
    life.journal.runtime_id = Some(info.runtime_id.clone());
    life.journal.updated_at_ms = now;
    life.persist()
        .map_err(|_| FlowError::Detail(codes::PROTOCOL))?;
    life.slot = Some(RuntimeSlot {
        connection: info.connection,
        kernel_id: None,
        session_id: uuid::Uuid::new_v4().to_string(),
        worker_version: None,
    });
    life.machine.runtime_id = Some(info.runtime_id);
    life.machine.request_id = life.journal.request_id.clone();
    life.machine.worker_version = None;
    life.machine.download = None;
    Ok(())
}

async fn obtain_runtime(
    app: &AppHandle,
    api: &ColabApi,
    life: &mut Lifecycle,
    allocation_started_ms: i64,
    rx: &mut watch::Receiver<bool>,
) -> Result<Option<RuntimeInfo>, FlowError> {
    match life.journal.phase {
        JournalPhase::Creating => {
            create_from_journal(app, api, life, allocation_started_ms, rx).await
        }
        JournalPhase::Running => {
            let Some(runtime_id) = life.journal.runtime_id.clone() else {
                return Err(FlowError::Detail(codes::PROTOCOL));
            };
            if !verify_owned(&life.journal, &runtime_id) {
                return Err(FlowError::Detail(codes::OWNERSHIP_MISMATCH));
            }
            let lookup = cancelable(rx, api.get(&runtime_id)).await?;
            match lookup {
                Ok(RuntimeLookup::Present(info)) => Ok(Some(info)),
                Ok(RuntimeLookup::Absent) => {
                    // The runtime is gone. This is a new logical start, so new ids.
                    let now = now_ms();
                    life.mint_request(now)?;
                    create_from_journal(app, api, life, allocation_started_ms, rx).await
                }
                Ok(RuntimeLookup::Incomplete) => Err(FlowError::Detail(codes::RUNTIME_NOT_READY)),
                // Ambiguous: never replace a runtime that might still exist. The
                // journal keeps the exact id and the user can retry Start.
                Err(error) => Err(FlowError::Api(error)),
            }
        }
        _ => Err(FlowError::Detail(codes::PROTOCOL)),
    }
}

async fn refresh_slot(api: &ColabApi, life: &mut Lifecycle) -> Result<(), FlowError> {
    let runtime_id = life
        .journal
        .runtime_id
        .clone()
        .ok_or(FlowError::Detail(codes::PROTOCOL))?;
    if !verify_owned(&life.journal, &runtime_id) {
        return Err(FlowError::Detail(codes::OWNERSHIP_MISMATCH));
    }
    match api.get(&runtime_id).await {
        Ok(RuntimeLookup::Present(info)) => {
            if let Some(slot) = life.slot.as_mut() {
                slot.connection = info.connection;
            } else {
                return Err(FlowError::Detail(codes::PROTOCOL));
            }
            Ok(())
        }
        Ok(RuntimeLookup::Absent) => {
            life.lose_runtime(now_ms());
            Err(FlowError::Api(ColabApiError::NotFound))
        }
        Ok(RuntimeLookup::Incomplete) => Err(FlowError::Detail(codes::RUNTIME_NOT_READY)),
        Err(error) => Err(FlowError::Api(error)),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HealthDecision {
    Ready,
    Retry,
    GiveUp,
}

/// Every kernel health failure is retryable while the runtime boots, including
/// a proxy 5xx (`Remote`) and framing errors (`Protocol`). The attempt cap and
/// the HEALTH_TIMEOUT deadline bound the loop.
fn health_decision(
    result: &Result<(), KernelError>,
    attempts: u32,
    expired: bool,
) -> HealthDecision {
    match result {
        Ok(()) => HealthDecision::Ready,
        Err(_) if expired || attempts >= HEALTH_MAX_ATTEMPTS => HealthDecision::GiveUp,
        Err(_) => HealthDecision::Retry,
    }
}

async fn wait_healthy(
    app: &AppHandle,
    client: &reqwest::Client,
    connection: &RuntimeConnection,
    rx: &mut watch::Receiver<bool>,
) -> Result<(), FlowError> {
    let deadline = tokio::time::Instant::now() + HEALTH_TIMEOUT;
    let mut attempts = 0u32;
    let mut invalidated = false;
    loop {
        let outcome = cancelable(rx, colab_kernel::health(connection, client)).await?;
        attempts += 1;
        if !invalidated && matches!(outcome, Err(KernelError::Auth(_))) {
            // A runtime proxy 401 or 403 also drops the cached OAuth token, so a
            // later get_access_token refreshes instead of reusing a rejection.
            invalidate_rejected_token(app);
            invalidated = true;
        }
        match health_decision(&outcome, attempts, tokio::time::Instant::now() >= deadline) {
            HealthDecision::Ready => return Ok(()),
            HealthDecision::Retry => sleep_flow(5_000, rx).await?,
            HealthDecision::GiveUp => return Err(FlowError::Detail(codes::RUNTIME_UNREACHABLE)),
        }
    }
}

async fn ensure_kernel(
    api: &ColabApi,
    life: &mut Lifecycle,
    rx: &mut watch::Receiver<bool>,
) -> Result<(), FlowError> {
    let client = shared_client();
    let mut attempt = 0;
    loop {
        let connection = life
            .slot
            .as_ref()
            .map(|slot| slot.connection.clone())
            .ok_or(FlowError::Detail(codes::PROTOCOL))?;
        let mut kernel_id = life.slot.as_ref().and_then(|slot| slot.kernel_id.clone());
        let result = cancelable(
            rx,
            colab_kernel::ensure_kernel(&connection, &client, &mut kernel_id, KERNEL_TIMEOUT),
        )
        .await?;
        match result {
            Ok(()) => {
                if let Some(slot) = life.slot.as_mut() {
                    slot.kernel_id = kernel_id;
                }
                return Ok(());
            }
            Err(KernelError::Auth(_)) if attempt == 0 => {
                attempt += 1;
                refresh_slot(api, life).await?;
            }
            Err(error) => return Err(FlowError::Kernel(error)),
        }
    }
}

fn shared_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .unwrap_or_default()
}

async fn execute_checked(
    life: &Lifecycle,
    code: &str,
    timeout: Duration,
    rx: &mut watch::Receiver<bool>,
) -> Result<ExecOutput, FlowError> {
    let slot = life
        .slot
        .as_ref()
        .ok_or(FlowError::Detail(codes::PROTOCOL))?;
    let kernel_id = slot
        .kernel_id
        .clone()
        .ok_or(FlowError::Detail(codes::PROTOCOL))?;
    let connection = slot.connection.clone();
    let session_id = slot.session_id.clone();
    let client = shared_client();
    let output = cancelable(
        rx,
        colab_kernel::execute(&connection, &client, &kernel_id, &session_id, code, timeout),
    )
    .await?
    .map_err(FlowError::Kernel)?;
    if output.error.is_some() {
        return Err(FlowError::Detail(codes::WORKER_ERROR));
    }
    Ok(output)
}

async fn worker_status(
    life: &Lifecycle,
    rx: &mut watch::Receiver<bool>,
) -> Result<WorkerStatus, FlowError> {
    let output = execute_checked(life, WORKER_STATUS_CODE, STATUS_TIMEOUT, rx).await?;
    let value = parse_worker_json(&output).map_err(FlowError::Detail)?;
    Ok(WorkerStatus::from_value(&value))
}

async fn setup_worker(
    app: &AppHandle,
    api: &ColabApi,
    life: &mut Lifecycle,
    rx: &mut watch::Receiver<bool>,
) -> Result<(), FlowError> {
    ensure_kernel(api, life, rx).await?;
    execute_checked(life, WORKER_PREPARE_CODE, STATUS_TIMEOUT, rx).await?;

    let connection = life
        .slot
        .as_ref()
        .map(|slot| slot.connection.clone())
        .ok_or(FlowError::Detail(codes::PROTOCOL))?;
    let client = shared_client();
    cancelable(
        rx,
        colab_kernel::put_text_file(&connection, &client, WORKER_PATH, WORKER_SCRIPT),
    )
    .await?
    .map_err(FlowError::Kernel)?;

    execute_checked(life, WORKER_LOAD_CODE, EXEC_TIMEOUT, rx).await?;
    // bootstrap(variant) blocks until every download ends, so run it on a
    // daemon thread and poll status() for the worker's real byte counters.
    let bootstrap = bootstrap_code(&life.bootstrap_variant);
    execute_checked(life, &bootstrap, EXEC_TIMEOUT, rx).await?;

    let deadline = tokio::time::Instant::now() + BOOTSTRAP_TIMEOUT;
    let mut comfy_requested = false;
    let mut version: Option<String> = None;
    let mut last_download: Option<ColabDownload> = None;
    let mut auth_refreshes = 0u8;

    loop {
        if tokio::time::Instant::now() >= deadline {
            return Err(FlowError::Detail(codes::BOOTSTRAP_TIMEOUT));
        }

        let status = match worker_status(life, rx).await {
            Ok(status) => status,
            Err(FlowError::Kernel(KernelError::Auth(_))) => {
                // The ~1 hour proxy token can expire during a long bootstrap.
                auth_refreshes += 1;
                if auth_refreshes > 3 {
                    return Err(FlowError::Detail(codes::AUTH));
                }
                refresh_slot(api, life).await?;
                sleep_flow(1_000, rx).await?;
                continue;
            }
            Err(error) => return Err(error),
        };
        if status.bootstrap_failed {
            return Err(FlowError::Detail(codes::WORKER_ERROR));
        }

        let version_changed = status.worker_version.is_some() && status.worker_version != version;
        if let Some(found) = status.worker_version.clone() {
            version = Some(found.clone());
            life.machine.worker_version = Some(found);
            if let Some(slot) = life.slot.as_mut() {
                slot.worker_version = version.clone();
            }
        }
        let download_changed = status.download != last_download;
        if download_changed {
            last_download = status.download.clone();
            life.machine.download = status.download.clone();
        }
        if version_changed || download_changed {
            publish(app, &life.machine);
        }

        if status.bootstrapped != Some(true) {
            sleep_flow(3_000, rx).await?;
            continue;
        }

        if !comfy_requested {
            life.machine.apply(ColabState::ModelLoading, now_ms());
            life.machine.download = None;
            last_download = None;
            publish(app, &life.machine);
            execute_checked(life, WORKER_START_COMFY_CODE, EXEC_TIMEOUT, rx).await?;
            comfy_requested = true;
            continue;
        }

        if status.comfy_ready == Some(true) {
            if let Some(found) = version.clone() {
                life.machine.worker_version = Some(found.clone());
                if let Some(slot) = life.slot.as_mut() {
                    slot.worker_version = Some(found);
                }
                life.machine.download = None;
                life.machine.apply(ColabState::Ready, now_ms());
                publish(app, &life.machine);
                return Ok(());
            }
        }
        sleep_flow(3_000, rx).await?;
    }
}

fn definite_refusal_clears_pending_start(error: &FlowError) -> bool {
    // FAILED_PRECONDITION means no runtime was assigned, so the failed logical
    // start must not be replayed forever with the same request id. A network,
    // timeout or protocol failure stays `creating` because it may still complete.
    matches!(error, FlowError::Refused(_))
}

/// State and cleanup flag after a failed start/generate flow. A lost runtime is
/// stopped with no cleanup; every other failure is an error whose cleanup flag
/// follows the journal phase.
fn failure_state(code: &str, phase: JournalPhase) -> (ColabState, bool) {
    if code == codes::RUNTIME_LOST {
        (ColabState::Stopped, false)
    } else {
        (ColabState::Error, journal_cleanup_pending(phase))
    }
}

/// Called on a 401 or 403 from the Colab API or the runtime proxy so the next
/// `get_access_token` performs a refresh instead of reusing a rejected token.
fn invalidate_rejected_token(app: &AppHandle) {
    google_oauth::invalidate_access_token(app);
}

fn fail_flow(app: &AppHandle, life: &mut Lifecycle, error: FlowError) {
    if matches!(error, FlowError::Cancelled) {
        return;
    }
    let code = error.code();
    let now = now_ms();
    if code == codes::AUTH {
        invalidate_rejected_token(app);
    }
    if code == codes::RUNTIME_LOST || matches!(error, FlowError::Api(ColabApiError::NotFound)) {
        life.lose_runtime(now);
        life.machine.apply(ColabState::Stopped, now);
        life.machine
            .set_detail(codes::RUNTIME_LOST, &code_message(codes::RUNTIME_LOST));
        life.machine.cleanup_pending = false;
        publish(app, &life.machine);
        return;
    }
    if definite_refusal_clears_pending_start(&error) {
        life.journal.clear_runtime(now);
        life.slot = None;
        life.last_generate_variant = None;
        let _ = life.persist();
    }
    let (state, cleanup_pending) = failure_state(code, life.journal.phase);
    life.machine.apply(state, now);
    life.machine.set_detail(code, &code_message(code));
    life.machine.cleanup_pending = cleanup_pending;
    life.machine.runtime_id = life.journal.runtime_id.clone();
    life.machine.request_id = life.journal.request_id.clone();
    publish(app, &life.machine);
}

async fn start_flow(
    app: &AppHandle,
    api: &ColabApi,
    life: &mut Lifecycle,
    allocation_started_ms: i64,
    rx: &mut watch::Receiver<bool>,
) -> Result<(), FlowError> {
    let info = obtain_runtime(app, api, life, allocation_started_ms, rx).await?;
    let Some(info) = info else {
        return Ok(());
    };

    attach_runtime(life, info, now_ms())?;
    life.machine.apply(ColabState::RuntimeStarting, now_ms());
    life.machine.runtime_id = life.journal.runtime_id.clone();
    publish(app, &life.machine);

    // The access token from the Start click may be close to expiry after a
    // 10 minute allocation. Ask the OAuth module for a fresh one when possible.
    let refreshed = match google_oauth::get_access_token(app).await {
        Ok(token) => build_api(&token).ok(),
        Err(_) => None,
    };
    let api = refreshed.as_ref().unwrap_or(api);

    let connection = life
        .slot
        .as_ref()
        .map(|slot| slot.connection.clone())
        .ok_or(FlowError::Detail(codes::PROTOCOL))?;
    let client = shared_client();
    wait_healthy(app, &client, &connection, rx).await?;
    refresh_slot(api, life).await?;

    life.machine.apply(ColabState::MossSetup, now_ms());
    publish(app, &life.machine);
    setup_worker(app, api, life, rx).await?;
    Ok(())
}

async fn run_start_locked(
    app: AppHandle,
    token: AccessToken,
    account_email: Option<String>,
    allocation_started_ms: i64,
    mut rx: watch::Receiver<bool>,
    life: &mut Lifecycle,
) {
    let api = match build_api(&token) {
        Ok(api) => api,
        Err(_) => {
            fail_flow(&app, life, FlowError::Detail(codes::PROTOCOL));
            return;
        }
    };
    life.machine.account_email = account_email;
    life.machine.request_id = life.journal.request_id.clone();
    life.machine.runtime_id = life.journal.runtime_id.clone();
    publish(&app, &life.machine);

    match start_flow(&app, &api, life, allocation_started_ms, &mut rx).await {
        Ok(()) => {}
        Err(error) => fail_flow(&app, life, error),
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn colab_runtime_start(
    app: AppHandle,
    variant: Option<String>,
) -> Result<ColabRuntimeSnapshot, String> {
    let shared = shared();
    let Some(op) = ActiveOp::begin(OpKind::Start) else {
        return Err("A Colab task is already running. Wait for it to finish.".to_string());
    };
    let rx = shared.register_cancel(OpKind::Start);

    let token = match google_oauth::get_access_token(&app).await {
        Ok(token) => token,
        Err(error) => {
            let now = now_ms();
            let mut machine = ColabMachine::new(now);
            machine.apply(ColabState::SignedOut, now);
            machine.set_detail(codes::AUTH, &code_message(codes::AUTH));
            machine.account_email = google_oauth::status(&app).await.account_email;
            publish(&app, &machine);
            return Err(safe_oauth_message(error));
        }
    };
    let account_email = google_oauth::status(&app).await.account_email;
    let allocation_started_ms = now_ms();

    let mut life: MutexGuard<'static, Lifecycle> = shared.lifecycle.lock().await;
    let reset = match load_into_lifecycle(&app, &mut life, allocation_started_ms) {
        Ok(reset) => reset,
        Err(message) => {
            let now = now_ms();
            life.machine.apply(ColabState::Error, now);
            life.machine
                .set_detail(codes::PROTOCOL, &code_message(codes::PROTOCOL));
            publish(&app, &life.machine);
            return Err(message);
        }
    };
    if reset {
        recovery_snapshot(&mut life, codes::JOURNAL_RESET, now_ms());
        let _ = life.persist();
        publish(&app, &life.machine);
        return Err(code_message(codes::JOURNAL_RESET));
    }
    if let Err(message) = prepare_journal_for_start(&mut life, allocation_started_ms) {
        if life.journal.phase == JournalPhase::Stopping
            || life.journal.phase == JournalPhase::RecoveryRequired
        {
            recovery_snapshot(&mut life, codes::CLEANUP_PENDING, now_ms());
            publish(&app, &life.machine);
        }
        return Err(message);
    }

    life.machine.account_email = account_email.clone();
    life.machine.request_id = life.journal.request_id.clone();
    life.machine.runtime_id = life.journal.runtime_id.clone();
    life.machine.cleanup_pending = false;
    life.bootstrap_variant =
        choose_bootstrap_variant(variant.as_deref(), life.last_generate_variant.as_deref());
    let initial_state = if life.journal.phase == JournalPhase::Running {
        ColabState::RuntimeStarting
    } else {
        ColabState::WaitingForT4
    };
    life.machine
        .begin_start(initial_state, allocation_started_ms);
    let snapshot = publish(&app, &life.machine);

    let task_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut guard = life;
        run_start_locked(
            task_app,
            token,
            account_email,
            allocation_started_ms,
            rx,
            &mut guard,
        )
        .await;
        drop(guard);
        drop(op);
    });

    Ok(snapshot)
}

#[tauri::command]
pub async fn colab_runtime_stop(app: AppHandle) -> Result<ColabRuntimeSnapshot, String> {
    let shared = shared();
    shared.request_cancel();
    let mut life: MutexGuard<'static, Lifecycle> = shared.lifecycle.lock().await;
    let now = now_ms();
    let reset = match load_into_lifecycle(&app, &mut life, now) {
        Ok(reset) => reset,
        Err(message) => return Err(message),
    };
    if reset {
        let snapshot = recovery_snapshot(&mut life, codes::JOURNAL_RESET, now);
        publish(&app, &life.machine);
        return Ok(snapshot);
    }

    if life.journal.runtime_id.is_none() {
        life.machine.apply(ColabState::Stopped, now);
        life.machine.cleanup_pending = false;
        life.machine.runtime_id = None;
        life.machine.request_id = None;
        life.machine.download = None;
        life.machine.worker_version = None;
        return Ok(publish(&app, &life.machine));
    }

    let runtime_id = life.journal.runtime_id.clone().unwrap_or_default();
    if !verify_owned(&life.journal, &runtime_id) {
        let snapshot = recovery_snapshot(&mut life, codes::OWNERSHIP_MISMATCH, now);
        publish(&app, &life.machine);
        return Ok(snapshot);
    }

    let previous_phase = life.journal.phase;
    life.machine.apply(ColabState::Stopping, now);
    life.machine.runtime_id = Some(runtime_id.clone());
    publish(&app, &life.machine);

    let token = match google_oauth::get_access_token(&app).await {
        Ok(token) => token,
        Err(_) => {
            life.journal.phase = JournalPhase::RecoveryRequired;
            life.journal.updated_at_ms = now_ms();
            let _ = life.persist();
            let snapshot = recovery_snapshot(&mut life, codes::AUTH, now_ms());
            publish(&app, &life.machine);
            return Ok(snapshot);
        }
    };
    let api = match build_api(&token) {
        Ok(api) => api,
        Err(_) => {
            let snapshot = recovery_snapshot(&mut life, codes::PROTOCOL, now_ms());
            publish(&app, &life.machine);
            return Ok(snapshot);
        }
    };

    let outcome = delete_verified(&api, &runtime_id).await;
    let unverified_code = match outcome {
        DeleteOutcome::Unverified(code) => Some(code),
        _ => None,
    };
    match outcome {
        DeleteOutcome::Gone => {
            if previous_phase == JournalPhase::Creating {
                // The delete confirmed absence, but an Operation started by the
                // pending create cannot be cancelled. Keep the ids so Start
                // checks this exact runtime before creating anything.
                life.journal.phase = JournalPhase::Creating;
                life.journal.updated_at_ms = now_ms();
                let _ = life.persist();
                life.slot = None;
                life.last_generate_variant = None;
                life.machine.apply(ColabState::Stopped, now_ms());
                life.machine.set_detail(
                    codes::CREATE_PENDING,
                    "Stop confirmed the app-owned runtime is absent. A pending Colab create may still complete; Start checks this exact id first, and Stop stays available.",
                );
                life.machine.cleanup_pending = true;
                life.machine.runtime_id = life.journal.runtime_id.clone();
                life.machine.request_id = life.journal.request_id.clone();
            } else {
                let now = now_ms();
                life.journal.clear_runtime(now);
                let _ = life.persist();
                life.slot = None;
                life.last_generate_variant = None;
                life.machine.apply(ColabState::Stopped, now);
                life.machine.cleanup_pending = false;
                life.machine.runtime_id = None;
                life.machine.request_id = None;
                life.machine.download = None;
                life.machine.worker_version = None;
            }
        }
        DeleteOutcome::StillPresent | DeleteOutcome::Unverified(_) => {
            let code = unverified_code.unwrap_or(codes::CLEANUP_PENDING);
            if code == codes::AUTH {
                invalidate_rejected_token(&app);
            }
            life.journal.phase = JournalPhase::RecoveryRequired;
            life.journal.updated_at_ms = now_ms();
            let _ = life.persist();
            let now = now_ms();
            life.machine.apply(ColabState::RecoveryRequired, now);
            life.machine.set_detail(code, &code_message(code));
            life.machine.cleanup_pending = true;
            life.machine.runtime_id = life.journal.runtime_id.clone();
            life.machine.request_id = life.journal.request_id.clone();
        }
    }

    Ok(publish(&app, &life.machine))
}

/// Set by the frontend listener registration command. Until it is set, a close
/// is never intercepted, so a missing listener cannot make the window unclosable.
static CLOSE_LISTENER_READY: AtomicBool = AtomicBool::new(false);
/// When the same close attempt was first intercepted. Zero means none.
static CLOSE_INTERCEPTED_AT_MS: AtomicI64 = AtomicI64::new(0);

fn close_intercept_decision(
    listener_ready: bool,
    runtime_may_exist: bool,
    intercepted_at_ms: i64,
    now_ms: i64,
) -> (bool, i64) {
    if !listener_ready || !runtime_may_exist {
        return (false, 0);
    }
    if intercepted_at_ms > 0 {
        if now_ms.saturating_sub(intercepted_at_ms) > CLOSE_GRACE_MS {
            return (false, 0);
        }
        return (true, intercepted_at_ms);
    }
    (true, now_ms)
}

fn app_owns_possible_runtime(app: &AppHandle) -> bool {
    let Ok(dir) = data_dir(app) else {
        return false;
    };
    let Ok(text) = fs::read_to_string(journal_path(&dir)) else {
        return false;
    };
    let Ok(journal) = serde_json::from_str::<ColabJournal>(&text) else {
        return false;
    };
    journal_needs_close_warning(&journal)
}

/// Synchronous close hook support. It reads only the non-secret journal and
/// returns true when the frontend listener is ready and a runtime this
/// installation created may still exist. If the same close was intercepted more
/// than 60 seconds ago and no answer arrived, the close is allowed through so
/// the window can always be closed. A manually created runtime is never in this
/// journal, so it never blocks a close and is never touched.
pub fn should_intercept_close(app: &AppHandle) -> bool {
    let (intercept, next) = close_intercept_decision(
        CLOSE_LISTENER_READY.load(Ordering::SeqCst),
        app_owns_possible_runtime(app),
        CLOSE_INTERCEPTED_AT_MS.load(Ordering::SeqCst),
        now_ms(),
    );
    CLOSE_INTERCEPTED_AT_MS.store(next, Ordering::SeqCst);
    intercept
}

/// The frontend registers its `colab-close-requested` listener, then calls this.
/// Before this call the close hook never prevents a window close.
#[tauri::command]
pub async fn colab_close_listener_ready() {
    CLOSE_LISTENER_READY.store(true, Ordering::SeqCst);
    CLOSE_INTERCEPTED_AT_MS.store(0, Ordering::SeqCst);
}

/// Close the app. With `stop_runtime`, only the runtime recorded in this
/// installation's journal is deleted, through the same verified stop path as
/// `colab_runtime_stop`. A manually created runtime is never touched. The app
/// exits even when the bounded stop attempt fails or times out.
#[tauri::command]
pub async fn colab_runtime_close_app(app: AppHandle, stop_runtime: bool) {
    if stop_runtime {
        let _ = tokio::time::timeout(CLOSE_STOP_TIMEOUT, colab_runtime_stop(app.clone())).await;
    }
    app.exit(0);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LookupKind {
    Absent,
    Present,
    Incomplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JournalUpdate {
    Keep,
    MarkRunning,
    Clear,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ReconcileDecision {
    state: ColabState,
    journal: JournalUpdate,
    cleanup_pending: bool,
    detail: Option<&'static str>,
}

/// The complete reconcile table for an app-owned runtime id. It never returns
/// `stopped` when the runtime exists: a present runtime leaves the app `idle`
/// with a truthful detail, and a runtime without connection info is
/// `recovery_required`.
fn reconcile_decision(phase: JournalPhase, lookup: LookupKind) -> ReconcileDecision {
    use JournalPhase::{Creating, Idle, RecoveryRequired, Running, Stopping};
    use LookupKind::{Absent, Incomplete, Present};

    let mark_running_if_needed = |phase: JournalPhase| {
        if phase == Running {
            JournalUpdate::Keep
        } else {
            JournalUpdate::MarkRunning
        }
    };

    match (phase, lookup) {
        (Stopping | RecoveryRequired, Present | Incomplete) => ReconcileDecision {
            state: ColabState::RecoveryRequired,
            journal: JournalUpdate::Keep,
            cleanup_pending: true,
            detail: Some(codes::CLEANUP_PENDING),
        },
        (Creating, Present) => ReconcileDecision {
            state: ColabState::Idle,
            journal: JournalUpdate::MarkRunning,
            cleanup_pending: false,
            detail: Some(codes::OWNED_RUNTIME_FOUND),
        },
        (Running | Idle, Present) => ReconcileDecision {
            state: ColabState::Idle,
            journal: mark_running_if_needed(phase),
            cleanup_pending: false,
            detail: Some(codes::OWNED_RUNTIME_FOUND),
        },
        (Creating, Incomplete) => ReconcileDecision {
            state: ColabState::RecoveryRequired,
            journal: JournalUpdate::MarkRunning,
            cleanup_pending: false,
            detail: Some(codes::OWNED_RUNTIME_FOUND),
        },
        (Running | Idle, Incomplete) => ReconcileDecision {
            state: ColabState::RecoveryRequired,
            journal: mark_running_if_needed(phase),
            cleanup_pending: false,
            detail: Some(codes::OWNED_RUNTIME_FOUND),
        },
        (Creating, Absent) => ReconcileDecision {
            state: ColabState::Stopped,
            journal: JournalUpdate::Keep,
            cleanup_pending: true,
            detail: Some(codes::CREATE_PENDING),
        },
        (_, Absent) => ReconcileDecision {
            state: ColabState::Stopped,
            journal: JournalUpdate::Clear,
            cleanup_pending: false,
            detail: None,
        },
    }
}

fn owned_runtime_message(lookup: LookupKind) -> &'static str {
    match lookup {
        LookupKind::Incomplete => {
            "The app-owned Colab runtime exists but has not reported connection details. Start checks it again; Stop deletes it."
        }
        _ => {
            "The app-owned Colab runtime exists. Start reuses it after a health check; Stop deletes it."
        }
    }
}

fn create_pending_message() -> &'static str {
    "A previous Colab start has not been confirmed and the runtime is absent now. Start resumes the same request and checks this exact id first; Stop stays available."
}

async fn reconcile(app: &AppHandle, life: &mut Lifecycle) -> ColabRuntimeSnapshot {
    let now = now_ms();
    let reset = match load_into_lifecycle(app, life, now) {
        Ok(reset) => reset,
        Err(_) => {
            life.machine.apply(ColabState::Error, now);
            life.machine
                .set_detail(codes::PROTOCOL, &code_message(codes::PROTOCOL));
            return publish(app, &life.machine);
        }
    };
    if reset {
        return recovery_snapshot(life, codes::JOURNAL_RESET, now);
    }

    // A live slot means this process already attached to the owned runtime. Do
    // not downgrade a Ready/Error session to "owned runtime found" on a poll.
    if life.slot.is_some() && life.journal.phase == JournalPhase::Running {
        life.machine.account_email = google_oauth::status(app).await.account_email;
        return publish(app, &life.machine);
    }

    let status = google_oauth::status(app).await;
    life.machine.account_email = status.account_email.clone();
    let Some(runtime_id) = life.journal.runtime_id.clone() else {
        let state = if status.connected {
            ColabState::Idle
        } else {
            ColabState::SignedOut
        };
        life.machine.apply(state, now);
        life.machine.cleanup_pending = journal_cleanup_pending(life.journal.phase);
        life.machine.runtime_id = None;
        life.machine.request_id = None;
        return publish(app, &life.machine);
    };

    if !status.connected {
        life.machine.apply(ColabState::SignedOut, now);
        life.machine
            .set_detail(codes::AUTH, &code_message(codes::AUTH));
        life.machine.cleanup_pending = journal_cleanup_pending(life.journal.phase);
        life.machine.runtime_id = Some(runtime_id);
        life.machine.request_id = life.journal.request_id.clone();
        return publish(app, &life.machine);
    }

    if !verify_owned(&life.journal, &runtime_id) {
        return recovery_snapshot(life, codes::OWNERSHIP_MISMATCH, now);
    }

    let token = match google_oauth::get_access_token(app).await {
        Ok(token) => token,
        Err(error) => {
            life.machine.apply(
                if matches!(error, OAuthError::NotConnected) {
                    ColabState::SignedOut
                } else {
                    ColabState::Error
                },
                now,
            );
            life.machine
                .set_detail(codes::AUTH, &code_message(codes::AUTH));
            life.machine.cleanup_pending = journal_cleanup_pending(life.journal.phase);
            life.machine.runtime_id = Some(runtime_id);
            life.machine.request_id = life.journal.request_id.clone();
            return publish(app, &life.machine);
        }
    };
    let api = match build_api(&token) {
        Ok(api) => api,
        Err(_) => {
            life.machine.apply(ColabState::Error, now);
            life.machine
                .set_detail(codes::PROTOCOL, &code_message(codes::PROTOCOL));
            return publish(app, &life.machine);
        }
    };

    let lookup = match api.get(&runtime_id).await {
        Ok(RuntimeLookup::Present(_)) => LookupKind::Present,
        Ok(RuntimeLookup::Incomplete) => LookupKind::Incomplete,
        Ok(RuntimeLookup::Absent) => LookupKind::Absent,
        Err(error) => {
            let code = error.code();
            if matches!(error, ColabApiError::Auth) {
                invalidate_rejected_token(app);
                life.machine.apply(ColabState::SignedOut, now);
                life.machine
                    .set_detail(codes::AUTH, &code_message(codes::AUTH));
                life.machine.cleanup_pending = journal_cleanup_pending(life.journal.phase);
            } else {
                life.machine.apply(ColabState::RecoveryRequired, now);
                life.machine.set_detail(code, &code_message(code));
                life.machine.cleanup_pending = true;
            }
            life.machine.runtime_id = Some(runtime_id);
            life.machine.request_id = life.journal.request_id.clone();
            return publish(app, &life.machine);
        }
    };

    let decision = reconcile_decision(life.journal.phase, lookup);
    match decision.journal {
        JournalUpdate::MarkRunning => {
            life.journal.phase = JournalPhase::Running;
            life.journal.updated_at_ms = now;
            let _ = life.persist();
        }
        JournalUpdate::Clear => {
            life.journal.clear_runtime(now);
            let _ = life.persist();
        }
        JournalUpdate::Keep => {}
    }

    life.machine.apply(decision.state, now);
    if let Some(code) = decision.detail {
        let message = match code {
            codes::OWNED_RUNTIME_FOUND => owned_runtime_message(lookup).to_string(),
            codes::CREATE_PENDING => create_pending_message().to_string(),
            _ => code_message(code),
        };
        life.machine.set_detail(code, &message);
    }
    life.machine.cleanup_pending = decision.cleanup_pending;
    if decision.journal == JournalUpdate::Clear {
        life.machine.runtime_id = None;
        life.machine.request_id = None;
    } else {
        life.machine.runtime_id = Some(runtime_id);
        life.machine.request_id = life.journal.request_id.clone();
    }
    publish(app, &life.machine)
}

#[tauri::command]
pub async fn colab_runtime_get_state(app: AppHandle) -> ColabRuntimeSnapshot {
    let shared = shared();
    if shared.active.load(Ordering::SeqCst) {
        return shared.cached();
    }
    let Ok(mut life) = shared.lifecycle.try_lock() else {
        return shared.cached();
    };
    reconcile(&app, &mut life).await
}

// ---------------------------------------------------------------------------
// Generate
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn colab_runtime_cancel_generate() -> bool {
    shared().cancel_generation()
}

/// Ask the worker to interrupt and wait for the call to end (bounded). The
/// generation stays in `generating` until this returns, so a new Generate does
/// not queue behind the previous kernel execution.
async fn interrupt_worker(life: &Lifecycle) {
    let Some(slot) = life.slot.as_ref() else {
        return;
    };
    let Some(kernel_id) = slot.kernel_id.clone() else {
        return;
    };
    let connection = slot.connection.clone();
    let session_id = slot.session_id.clone();
    let client = shared_client();
    let _ = tokio::time::timeout(
        INTERRUPT_TIMEOUT,
        colab_kernel::execute(
            &connection,
            &client,
            &kernel_id,
            &session_id,
            WORKER_INTERRUPT_CODE,
            Duration::from_secs(30),
        ),
    )
    .await;
}

fn note_api_failure(app: &AppHandle, code: &str) {
    if code == codes::AUTH {
        invalidate_rejected_token(app);
    }
}

async fn generate_inner(
    app: &AppHandle,
    life: &mut Lifecycle,
    request: &ColabGenerateRequest,
    rx: &mut watch::Receiver<bool>,
) -> Result<ColabGenerateResponse, String> {
    let token = google_oauth::get_access_token(app)
        .await
        .map_err(safe_oauth_message)?;
    let api = build_api(&token)?;
    refresh_slot(&api, life).await.map_err(|error| {
        note_api_failure(app, error.code());
        code_message(error.code())
    })?;

    let slot = life
        .slot
        .as_ref()
        .ok_or_else(|| "The Colab runtime is not ready.".to_string())?;
    let connection = slot.connection.clone();
    let kernel_id = slot
        .kernel_id
        .clone()
        .ok_or_else(|| "The Colab kernel is not ready.".to_string())?;
    let session_id = slot.session_id.clone();
    let client = shared_client();

    // A runtime is bootstrapped with one variant. Never start a multi-GB model
    // download inside the generation budget: the user stops and starts again.
    let status = worker_status(life, rx).await.map_err(|error| {
        note_api_failure(app, error.code());
        code_message(error.code())
    })?;
    if let Some(message) = variant_model_error(&status, &request.variant) {
        return Err(message);
    }
    life.last_generate_variant = Some(request.variant.clone());

    let job_path = format!("{JOB_DIR}/{}.json", request.request_id);
    let job_body = build_job(request).to_string();
    cancelable(
        rx,
        colab_kernel::put_text_file(&connection, &client, &job_path, &job_body),
    )
    .await
    .map_err(|error| {
        note_api_failure(app, error.code());
        code_message(error.code())
    })?
    .map_err(|_| "The job file could not be written to the Colab runtime.".to_string())?;

    let started = std::time::Instant::now();
    let code = run_job_code(&request.request_id);
    let executed = tokio::select! {
        _ = rx.changed() => {
            interrupt_worker(life).await;
            return Err("Generation cancelled. The MOSS worker was asked to interrupt.".to_string());
        }
        result = colab_kernel::execute(
            &connection,
            &client,
            &kernel_id,
            &session_id,
            &code,
            GENERATION_TIMEOUT,
        ) => result,
    };
    let output = executed.map_err(|error| match error {
        KernelError::Timeout(_) => "The MOSS worker did not answer within 15 minutes.".to_string(),
        KernelError::Auth(_) => {
            invalidate_rejected_token(app);
            "The Colab runtime rejected the request. Press Generate again.".to_string()
        }
        _ => "The MOSS worker could not run the job.".to_string(),
    })?;
    if output.error.is_some() {
        return Err("The MOSS worker could not run the job.".to_string());
    }
    let result = parse_worker_json(&output).map_err(code_message)?;
    if worker_reported_failure(&result) {
        return Err(code_message(codes::GENERATION_FAILED));
    }
    let paths = worker_output_paths(&result).map_err(code_message)?;

    let mut images = Vec::with_capacity(paths.len());
    for name in paths {
        if *rx.borrow() {
            return Err("Generation cancelled.".to_string());
        }
        let path = format!("{OUTPUT_DIR}/{name}");
        let bytes = cancelable(
            rx,
            colab_kernel::get_file(&connection, &client, &path, IMAGE_CAP),
        )
        .await
        .map_err(|error| {
            note_api_failure(app, error.code());
            code_message(error.code())
        })?
        .map_err(|_| "The generated image could not be downloaded.".to_string())?;
        if !is_png(&bytes) {
            return Err("The MOSS worker returned a file that is not a PNG image.".to_string());
        }
        images.push(ColabImage {
            base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            mime_type: "image/png".to_string(),
        });
    }

    let actual = parse_actual(&result);
    let worker_version = life
        .slot
        .as_ref()
        .and_then(|slot| slot.worker_version.clone());

    Ok(ColabGenerateResponse {
        request_id: request.request_id.clone(),
        images,
        actual,
        elapsed_seconds: started.elapsed().as_secs().max(1),
        worker_version,
    })
}

#[tauri::command]
pub async fn colab_runtime_generate(
    app: AppHandle,
    request: ColabGenerateRequest,
) -> Result<ColabGenerateResponse, String> {
    validate_request(&request)?;
    let shared = shared();
    let Some(_op) = ActiveOp::begin(OpKind::Generate) else {
        let cached = shared.cached();
        if cached.state == ColabState::Generating {
            return Err("A generation is already running.".to_string());
        }
        return Err("A Colab task is already running. Wait for it to finish.".to_string());
    };
    let mut rx = shared.register_cancel(OpKind::Generate);
    let mut life = shared.lifecycle.lock().await;

    if life.machine.state != ColabState::Ready || life.slot.is_none() {
        return Err("The Colab runtime is not ready.".to_string());
    }

    life.machine.apply(ColabState::Generating, now_ms());
    life.machine.download = None;
    publish(&app, &life.machine);

    let outcome = generate_inner(&app, &mut life, &request, &mut rx).await;

    if life.slot.is_none() {
        life.machine.apply(ColabState::Stopped, now_ms());
        life.machine
            .set_detail(codes::RUNTIME_LOST, &code_message(codes::RUNTIME_LOST));
        life.machine.cleanup_pending = false;
        life.machine.download = None;
        publish(&app, &life.machine);
    } else if life.machine.state == ColabState::Generating {
        life.machine.apply(ColabState::Ready, now_ms());
        publish(&app, &life.machine);
    }
    outcome
}

// ---------------------------------------------------------------------------
// Request and response types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ColabGenerateRequest {
    pub request_id: String,
    pub prompt: String,
    #[serde(default)]
    pub negative_prompt: String,
    pub variant: String,
    pub width: u32,
    pub height: u32,
    pub steps: u32,
    pub cfg: f32,
    pub sampler_name: String,
    pub scheduler: String,
    pub seed: i64,
    #[serde(default)]
    pub enable_slg: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabImage {
    pub base64: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabGenerateResponse {
    pub request_id: String,
    pub images: Vec<ColabImage>,
    pub actual: ColabActual,
    pub elapsed_seconds: u64,
    pub worker_version: Option<String>,
}

/// Optional manage target for wiring that copies the moss pattern. The
/// lifecycle is process-wide, so a managed instance is never read.
#[allow(dead_code)]
#[derive(Default)]
pub struct ColabRuntimeState;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    // ---- helpers ---------------------------------------------------------

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|v| v.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!("perchance-colab-{label}-{stamp}"));
            fs::create_dir_all(&dir).expect("create temp dir");
            TempDir(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn base_request() -> ColabGenerateRequest {
        ColabGenerateRequest {
            request_id: "job-0a1b2c".to_string(),
            prompt: "a quiet harbour at dawn".to_string(),
            negative_prompt: "blurry".to_string(),
            variant: "sft".to_string(),
            width: 1024,
            height: 1024,
            steps: 30,
            cfg: 5.0,
            sampler_name: "er_sde".to_string(),
            scheduler: "simple".to_string(),
            seed: 0,
            enable_slg: false,
        }
    }

    fn assert_absent(haystack: &str, needles: &[&str]) {
        for needle in needles {
            assert!(
                !haystack.contains(needle),
                "unexpected leak of {needle} in {haystack}"
            );
        }
    }

    fn runtime_json(id: &str, token: &str) -> String {
        json!({
            "name": format!("runtimes/{id}"),
            "runtimeSpec": {
                "variant": "VARIANT_GPU",
                "accelerator": "T4",
                "shape": "SHAPE_STANDARD"
            },
            "connectionInfo": {
                "token": token,
                "expireTime": "2026-12-04T13:00:00Z",
                "url": "https://runtime.example.test"
            },
            "version": "2026.11"
        })
        .to_string()
    }

    fn operation_done(id: &str, token: &str) -> String {
        json!({
            "name": "operations/abc",
            "done": true,
            "response": serde_json::from_str::<Value>(&runtime_json(id, token)).unwrap()
        })
        .to_string()
    }

    fn header_end(buf: &[u8]) -> Option<usize> {
        buf.windows(4).position(|w| w == b"\r\n\r\n")
    }

    fn content_length(head: &str) -> Option<usize> {
        for line in head.lines() {
            let lower = line.to_ascii_lowercase();
            if let Some(rest) = lower.strip_prefix("content-length:") {
                return rest.trim().parse().ok();
            }
        }
        None
    }

    async fn read_request(socket: &mut TcpStream) -> String {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let read = socket.read(&mut chunk).await.unwrap_or(0);
            if read == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..read]);
            if let Some(end) = header_end(&buf) {
                let head = String::from_utf8_lossy(&buf[..end + 4]).to_string();
                let want = content_length(&head).unwrap_or(0);
                if buf.len() >= end + 4 + want {
                    break;
                }
            }
            if buf.len() > 1_000_000 {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    struct MockServer {
        addr: SocketAddr,
        requests: Arc<StdMutex<Vec<String>>>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl MockServer {
        async fn script(responses: Vec<(u16, String)>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let addr = listener.local_addr().expect("addr");
            let requests = Arc::new(StdMutex::new(Vec::new()));
            let recorded = Arc::clone(&requests);
            let handle = tokio::spawn(async move {
                for (status, body) in responses {
                    let Ok((mut socket, _)) = listener.accept().await else {
                        break;
                    };
                    let request = read_request(&mut socket).await;
                    lock_std(&recorded).push(request);
                    let reason = match status {
                        200 => "OK",
                        404 => "Not Found",
                        409 => "Conflict",
                        429 => "Too Many Requests",
                        500 => "Internal Server Error",
                        504 => "Gateway Timeout",
                        _ => "Status",
                    };
                    let response = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                }
            });
            Self {
                addr,
                requests,
                handle,
            }
        }

        fn base(&self) -> String {
            format!("http://{}", self.addr)
        }

        fn requests(&self) -> Vec<String> {
            lock_std(&self.requests).clone()
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    fn api(server: &MockServer) -> ColabApi {
        ColabApi::new(
            Url::parse(&server.base()).unwrap(),
            "fake-token".to_string(),
        )
        .expect("api")
    }

    fn query_param(request: &str, key: &str) -> Option<String> {
        let line = request.lines().next()?;
        let target = line.split_whitespace().nth(1)?;
        let query = target.split_once('?')?.1;
        for pair in query.split('&') {
            let (name, value) = pair.split_once('=')?;
            if name == key {
                return Some(value.to_string());
            }
        }
        None
    }

    fn error_info(code: i64, status: &str, reason: &str) -> String {
        json!({
            "error": {
                "code": code,
                "status": status,
                "message": "raw server text",
                "details": [{
                    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                    "reason": reason,
                    "domain": "googleapis.com"
                }]
            }
        })
        .to_string()
    }

    // ---- state machine ---------------------------------------------------

    #[test]
    fn allocation_window_is_ten_minutes_and_never_changes_the_state() {
        let started = 1_000_000;
        let mut machine = ColabMachine::new(started);
        machine.apply(ColabState::WaitingForT4, started);

        assert!(!machine.tick_allocation(started, started + 599_999));
        assert_eq!(machine.snapshot().state, ColabState::WaitingForT4);
        assert!(machine.snapshot().detail_code.is_none());

        assert!(machine.tick_allocation(started, started + 600_000));
        let snapshot = machine.snapshot();
        assert_eq!(snapshot.state, ColabState::WaitingForT4);
        assert_eq!(
            snapshot.detail_code.as_deref(),
            Some(codes::ALLOCATION_WINDOW_ELAPSED)
        );
        assert!(snapshot
            .detail_message
            .as_deref()
            .unwrap()
            .contains("10 minutes"));

        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["state"], "waiting_for_t4");
        assert!(value.get("phaseStartedAtMs").is_some());
        assert!(value.get("percent").is_none());
        assert!(value.get("progress").is_none());
    }

    #[test]
    fn snapshot_fields_are_camel_case_and_download_has_no_percentage() {
        let mut machine = ColabMachine::new(5);
        machine.apply(ColabState::MossSetup, 6);
        machine.download = Some(ColabDownload {
            bytes_done: 10,
            bytes_total: 100,
            step: "vae".to_string(),
        });
        let value = serde_json::to_value(machine.snapshot()).unwrap();
        assert_eq!(value["state"], "moss_setup");
        assert_eq!(value["download"]["bytesDone"], 10);
        assert_eq!(value["download"]["bytesTotal"], 100);
        assert_eq!(value["download"]["step"], "vae");
        assert_eq!(value["cleanupPending"], false);
    }

    #[test]
    fn a_new_start_resets_the_phase_clock_even_in_the_same_state() {
        let mut machine = ColabMachine::new(1_000);
        machine.apply(ColabState::WaitingForT4, 1_000);
        machine.set_detail(codes::ALLOCATION_WINDOW_ELAPSED, "old window");

        machine.begin_start(ColabState::WaitingForT4, 700_000);
        let snapshot = machine.snapshot();
        assert_eq!(snapshot.state, ColabState::WaitingForT4);
        assert_eq!(snapshot.phase_started_at_ms, 700_000);
        assert!(snapshot.detail_code.is_none());
        assert!(snapshot.detail_message.is_none());
    }

    #[test]
    fn health_retry_decisions_are_table_driven() {
        let failures = [
            KernelError::Auth("a".to_string()),
            KernelError::Connection("c".to_string()),
            KernelError::Timeout("t".to_string()),
            KernelError::Protocol("p".to_string()),
            KernelError::Remote("r".to_string()),
        ];
        for failure in failures {
            let result = Err(failure);
            assert_eq!(
                health_decision(&result, 1, false),
                HealthDecision::Retry,
                "early failures are retryable"
            );
            assert_eq!(
                health_decision(&result, HEALTH_MAX_ATTEMPTS, false),
                HealthDecision::GiveUp,
                "the attempt cap is hard"
            );
            assert_eq!(
                health_decision(&result, 1, true),
                HealthDecision::GiveUp,
                "the deadline is hard"
            );
        }
        assert_eq!(
            health_decision(&Ok(()), HEALTH_MAX_ATTEMPTS, true),
            HealthDecision::Ready
        );
    }

    #[test]
    fn failure_states_follow_the_journal_phase() {
        assert_eq!(
            failure_state(codes::RUNTIME_LOST, JournalPhase::Running),
            (ColabState::Stopped, false)
        );
        assert_eq!(
            failure_state(codes::NETWORK, JournalPhase::Running),
            (ColabState::Error, false)
        );
        assert_eq!(
            failure_state(codes::NETWORK, JournalPhase::Creating),
            (ColabState::Error, true)
        );
        assert_eq!(
            failure_state(codes::QUOTA_USED_UP, JournalPhase::RecoveryRequired),
            (ColabState::Error, true)
        );
    }

    #[test]
    fn reconcile_decisions_never_report_stopped_for_a_present_runtime() {
        use JournalPhase::{Creating, Idle, RecoveryRequired, Running, Stopping};
        use LookupKind::{Absent, Incomplete, Present};

        for lookup in [Present, Incomplete] {
            let decision = reconcile_decision(Creating, lookup);
            assert_ne!(decision.state, ColabState::Stopped);
            assert_eq!(decision.journal, JournalUpdate::MarkRunning);
            assert_eq!(decision.detail, Some(codes::OWNED_RUNTIME_FOUND));
            assert!(!decision.cleanup_pending);

            let decision = reconcile_decision(Running, lookup);
            assert_ne!(decision.state, ColabState::Stopped);
            assert_eq!(decision.journal, JournalUpdate::Keep);
            assert_eq!(decision.detail, Some(codes::OWNED_RUNTIME_FOUND));
            assert!(!decision.cleanup_pending);

            assert_eq!(
                reconcile_decision(Idle, lookup).journal,
                JournalUpdate::MarkRunning
            );

            for phase in [Stopping, RecoveryRequired] {
                let decision = reconcile_decision(phase, lookup);
                assert_eq!(decision.state, ColabState::RecoveryRequired);
                assert_eq!(decision.detail, Some(codes::CLEANUP_PENDING));
                assert!(decision.cleanup_pending);
            }
        }
        assert_eq!(reconcile_decision(Running, Present).state, ColabState::Idle);
        assert_eq!(
            reconcile_decision(Running, Incomplete).state,
            ColabState::RecoveryRequired
        );

        let pending = reconcile_decision(Creating, Absent);
        assert_eq!(pending.state, ColabState::Stopped);
        assert_eq!(pending.journal, JournalUpdate::Keep);
        assert_eq!(pending.detail, Some(codes::CREATE_PENDING));
        assert!(pending.cleanup_pending);

        for phase in [Running, Idle, Stopping, RecoveryRequired] {
            let decision = reconcile_decision(phase, Absent);
            assert_eq!(decision.state, ColabState::Stopped);
            assert_eq!(decision.journal, JournalUpdate::Clear);
            assert!(decision.detail.is_none());
            assert!(!decision.cleanup_pending);
        }
    }

    #[test]
    fn delete_classification_is_table_driven() {
        let cases = [
            (
                DeleteProbe::Accepted,
                Some(GetProbe::Absent),
                DeleteOutcome::Gone,
            ),
            (
                DeleteProbe::AlreadyAbsent,
                Some(GetProbe::Absent),
                DeleteOutcome::Gone,
            ),
            (
                DeleteProbe::Accepted,
                Some(GetProbe::Present),
                DeleteOutcome::StillPresent,
            ),
            (
                DeleteProbe::Accepted,
                Some(GetProbe::Failed(codes::NETWORK)),
                DeleteOutcome::Unverified(codes::NETWORK),
            ),
            (
                DeleteProbe::Failed(codes::AUTH),
                None,
                DeleteOutcome::Unverified(codes::AUTH),
            ),
            (
                DeleteProbe::Failed(codes::NETWORK),
                None,
                DeleteOutcome::Unverified(codes::NETWORK),
            ),
        ];
        for (delete, get, expected) in cases {
            assert_eq!(classify_delete(delete, get), expected);
        }
    }

    #[test]
    fn close_interception_needs_a_listener_a_runtime_and_a_grace_window() {
        let now = 1_000_000;
        assert_eq!(
            close_intercept_decision(false, true, 0, now),
            (false, 0),
            "no listener never blocks"
        );
        assert_eq!(
            close_intercept_decision(true, false, 0, now),
            (false, 0),
            "no owned runtime never blocks"
        );
        assert_eq!(
            close_intercept_decision(true, true, 0, now),
            (true, now),
            "the first attempt is intercepted"
        );
        assert_eq!(
            close_intercept_decision(true, true, now - 30_000, now),
            (true, now - 30_000),
            "a retry inside the grace keeps the original time"
        );
        assert_eq!(
            close_intercept_decision(true, true, now - CLOSE_GRACE_MS, now),
            (true, now - CLOSE_GRACE_MS),
            "exactly 60 seconds still waits"
        );
        assert_eq!(
            close_intercept_decision(true, true, now - CLOSE_GRACE_MS - 1, now),
            (false, 0),
            "after 60 seconds the window can close"
        );
    }

    // ---- journal and ownership ------------------------------------------

    #[test]
    fn journal_persists_a_stable_install_id_and_never_holds_secrets() {
        let dir = TempDir::new("journal");
        let first = load_journal(dir.path(), 10);
        assert!(!first.reset);
        assert!(valid_install_id(&first.journal.install_id));
        let id = first.journal.install_id.clone();

        let second = load_journal(dir.path(), 20);
        assert_eq!(second.journal.install_id, id);

        // Windows rename cannot replace an existing file; the second write must
        // still persist through the fallback path.
        let mut updated = second.journal.clone();
        updated.phase = JournalPhase::Creating;
        updated.runtime_id = Some(runtime_id_for(&id));
        updated.request_id = Some(uuid::Uuid::new_v4().to_string());
        write_journal(dir.path(), &updated).expect("second write");
        let third = load_journal(dir.path(), 30);
        assert_eq!(third.journal.install_id, id);
        assert_eq!(third.journal.phase, JournalPhase::Creating);
        assert_eq!(third.journal.runtime_id, updated.runtime_id);

        let raw = fs::read_to_string(journal_path(dir.path())).unwrap();
        assert!(!raw.contains("token"));
        assert!(!raw.contains("prompt"));
        assert!(raw.contains("installId"));
    }

    #[test]
    fn ownership_requires_the_runtime_prefix_of_the_journal_install_id() {
        let install = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let runtime = runtime_id_for(install);
        let mut journal = ColabJournal {
            install_id: install.to_string(),
            runtime_id: Some(runtime.clone()),
            request_id: Some(uuid::Uuid::new_v4().to_string()),
            phase: JournalPhase::Running,
            updated_at_ms: 0,
        };
        assert!(verify_owned(&journal, &runtime));

        // A runtime id whose prefix is not this journal's install id is never
        // adopted, attached, generated on or deleted.
        let foreign = "perchance-11111111-abcdef";
        journal.runtime_id = Some(foreign.to_string());
        assert!(!verify_owned(&journal, foreign));
        assert!(!verify_owned(&journal, "perchance-0f8fad5b-abcdef"));

        // The journal entry must name the exact id, never a sibling.
        journal.runtime_id = Some(runtime.clone());
        assert!(!verify_owned(&journal, "perchance-0f8fad5b-zzzzzz"));

        // A malformed install id is never trusted.
        journal.install_id = "not-a-uuid".to_string();
        assert!(!verify_owned(&journal, &runtime));
    }

    #[test]
    fn runtime_id_is_rfc1034_and_embeds_the_install_prefix() {
        let install = "0F8FAD5B-d9cb-469f-a165-70867728950e";
        let id = runtime_id_for(install);
        assert!(id.starts_with("perchance-0f8fad5b-"));
        assert!(id.len() <= 63);
        assert!(valid_runtime_id(&id));
        assert!(!valid_runtime_id("-perchance-0f8fad5b-abc"));
        assert!(!valid_runtime_id("Perchance-0f8fad5b-abc"));
        assert!(!valid_runtime_id("perchance-0f8fad5b-abc-"));
        assert!(!valid_runtime_id("perchance_0f8fad5b_abc"));
    }

    #[test]
    fn close_warning_only_for_an_owned_runtime_that_may_exist() {
        let install = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let runtime = runtime_id_for(install);
        let journal = |phase| ColabJournal {
            install_id: install.to_string(),
            runtime_id: Some(runtime.clone()),
            request_id: Some(uuid::Uuid::new_v4().to_string()),
            phase,
            updated_at_ms: 0,
        };

        for phase in [
            JournalPhase::Creating,
            JournalPhase::Running,
            JournalPhase::Stopping,
            JournalPhase::RecoveryRequired,
        ] {
            assert!(
                journal_needs_close_warning(&journal(phase)),
                "{phase:?} must prompt"
            );
        }
        assert!(!journal_needs_close_warning(&journal(JournalPhase::Idle)));

        let mut foreign = journal(JournalPhase::Running);
        foreign.runtime_id = Some("perchance-11111111-abcdef".to_string());
        assert!(!journal_needs_close_warning(&foreign));

        let mut empty = journal(JournalPhase::Running);
        empty.runtime_id = None;
        assert!(!journal_needs_close_warning(&empty));
    }

    // ---- request validation ---------------------------------------------

    #[test]
    fn accepts_a_valid_request_at_every_boundary() {
        let mut request = base_request();
        request.width = 512;
        request.height = 2048;
        request.steps = 10;
        request.cfg = 0.0;
        request.seed = 0;
        request.prompt = "x".repeat(4000);
        request.negative_prompt = "y".repeat(4000);
        assert!(validate_request(&request).is_ok());

        request.steps = 50;
        request.cfg = 30.0;
        request.seed = 2_147_483_647;
        request.prompt = "x".to_string();
        request.width = 2048;
        request.height = 512;
        request.sampler_name = "lcm".to_string();
        assert!(validate_request(&request).is_ok());
    }

    #[test]
    fn rejects_every_out_of_range_field() {
        let mut cases: Vec<Box<dyn Fn(&mut ColabGenerateRequest)>> = vec![
            Box::new(|r| r.request_id = String::new()),
            Box::new(|r| r.request_id = "../escape".to_string()),
            Box::new(|r| r.request_id = "a".repeat(65)),
            Box::new(|r| r.variant = "turbo".to_string()),
            Box::new(|r| r.prompt = String::new()),
            Box::new(|r| r.prompt = "x".repeat(4001)),
            Box::new(|r| r.negative_prompt = "x".repeat(4001)),
            Box::new(|r| r.width = 511),
            Box::new(|r| r.width = 2064),
            Box::new(|r| r.width = 1000),
            Box::new(|r| r.height = 511),
            Box::new(|r| r.height = 1000),
            Box::new(|r| r.steps = 9),
            Box::new(|r| r.steps = 51),
            Box::new(|r| r.cfg = -0.1),
            Box::new(|r| r.cfg = 30.1),
            Box::new(|r| r.cfg = f32::NAN),
            Box::new(|r| r.sampler_name = "heun".to_string()),
            Box::new(|r| r.scheduler = "turbo".to_string()),
            Box::new(|r| r.seed = -1),
            Box::new(|r| r.seed = 2_147_483_648),
        ];
        for mutate in cases.drain(..) {
            let mut request = base_request();
            mutate(&mut request);
            assert!(
                validate_request(&request).is_err(),
                "request should be rejected: {request:?}"
            );
        }
    }

    #[test]
    fn rejects_unknown_and_missing_json_fields() {
        let mut value = serde_json::to_value(base_request()).unwrap();
        value["extra"] = json!("nope");
        assert!(serde_json::from_value::<ColabGenerateRequest>(value).is_err());

        let mut missing = serde_json::to_value(base_request()).unwrap();
        missing.as_object_mut().unwrap().remove("prompt");
        assert!(serde_json::from_value::<ColabGenerateRequest>(missing).is_err());

        let value = json!({
            "requestId": "job-1",
            "prompt": "p",
            "negativePrompt": "",
            "variant": "sft",
            "width": 512,
            "height": 512,
            "steps": 10,
            "cfg": 1.0,
            "samplerName": "euler",
            "scheduler": "beta",
            "seed": 1,
            "enableSlg": true
        });
        let parsed: ColabGenerateRequest = serde_json::from_value(value).unwrap();
        assert!(parsed.enable_slg);
    }

    #[test]
    fn prompt_metacharacters_reach_the_job_file_unchanged() {
        let prompt = "'); import os; os.system('rm -rf /'); # $(rm -rf ~) `id` \\n \"quoted\"";
        let mut request = base_request();
        request.prompt = prompt.to_string();
        assert!(validate_request(&request).is_ok());

        let job = build_job(&request);
        assert_eq!(job["prompt"].as_str(), Some(prompt));
        assert_eq!(job["sampler_name"].as_str(), Some("er_sde"));
        assert_eq!(job["negative_prompt"].as_str(), Some("blurry"));
        assert!(job.get("job_id").is_none());

        let code = run_job_code(&request.request_id);
        assert!(!code.contains(prompt));
        assert!(!code.contains("rm -rf"));
        assert!(code.contains(&request.request_id));
        assert!(code.contains("print(perchance_worker.run_job("));
    }

    // ---- worker parsing --------------------------------------------------

    #[test]
    fn actual_seed_is_only_reported_when_the_worker_reported_it() {
        let without = json!({"filename": "x.png"});
        assert!(parse_actual(&without).seed.is_none());

        let with = json!({"filename": "x.png", "actual": {"seed": 42, "width": 1024}});
        let actual = parse_actual(&with);
        assert_eq!(actual.seed, Some(42));
        assert_eq!(actual.width, Some(1024));

        let top_level = json!({"seed": 7});
        assert_eq!(parse_actual(&top_level).seed, Some(7));
    }

    #[test]
    fn worker_status_maps_real_byte_progress_and_readiness() {
        let value = json!({
            "worker_version": "1.4.0",
            "phase": "downloading",
            "current_step": "download models",
            "bytes_done": 50,
            "bytes_total": 100,
            "comfy_running": true,
            "bootstrap_done": true,
            "bootstrap_error": null,
            "models": {"sft": {"present": true, "bytes": 100}, "base": {"present": false, "bytes": 0}}
        });
        let status = WorkerStatus::from_value(&value);
        assert_eq!(status.worker_version.as_deref(), Some("1.4.0"));
        assert_eq!(status.comfy_ready, Some(true));
        assert_eq!(status.bootstrapped, Some(true));
        assert!(!status.bootstrap_failed);
        assert_eq!(status.model_present("sft"), Some(true));
        assert_eq!(status.model_present("base"), Some(false));
        assert_eq!(status.model_present("missing"), None);
        let download = status.download.unwrap();
        assert_eq!(download.bytes_done, 50);
        assert_eq!(download.bytes_total, 100);
        assert_eq!(download.step, "download models");

        let failed = json!({
            "worker_version": "1.4.0",
            "phase": "downloading",
            "bootstrap_error": "RuntimeError"
        });
        let status = WorkerStatus::from_value(&failed);
        assert!(status.bootstrap_failed);
        assert!(status.download.is_none());

        let camel = json!({
            "version": "2",
            "comfy": {"ready": true},
            "download": {"bytesDone": 1, "bytesTotal": 2}
        });
        let status = WorkerStatus::from_value(&camel);
        assert_eq!(status.worker_version.as_deref(), Some("2"));
        assert_eq!(status.comfy_ready, Some(true));
        assert!(status.download.is_some());
    }

    #[test]
    fn bootstrap_variant_defaults_to_sft_and_prefers_the_last_generated_variant() {
        assert_eq!(normalize_variant(None), "sft");
        assert_eq!(normalize_variant(Some("")), "sft");
        assert_eq!(normalize_variant(Some("BASE")), "sft");
        assert_eq!(normalize_variant(Some("base")), "base");
        assert_eq!(normalize_variant(Some("sft")), "sft");

        assert_eq!(choose_bootstrap_variant(None, None), "sft");
        assert_eq!(choose_bootstrap_variant(Some("base"), None), "base");
        assert_eq!(choose_bootstrap_variant(Some("sft"), Some("base")), "base");
        assert_eq!(choose_bootstrap_variant(Some("base"), Some("bogus")), "sft");

        let base = bootstrap_code("base");
        assert!(base.contains("perchance_worker.bootstrap(\"base\")"));
        assert!(!base.contains("bootstrap(\"sft\")"));
        let sft = bootstrap_code("unknown");
        assert!(sft.contains("perchance_worker.bootstrap(\"sft\")"));
    }

    #[test]
    fn a_generation_variant_must_already_be_present() {
        let status = WorkerStatus::from_value(&json!({
            "worker_version": "1.0.0",
            "models": {"sft": {"present": true}, "base": {"present": false}}
        }));
        assert!(variant_model_error(&status, "sft").is_none());

        let error = variant_model_error(&status, "base").expect("base is missing");
        assert!(error.contains("base"));
        assert!(!error.contains("prompt"));

        let unknown = WorkerStatus::from_value(&json!({"worker_version": "1.0.0"}));
        assert!(variant_model_error(&unknown, "base").is_some());
    }

    #[test]
    fn actual_never_contains_the_prompt_or_negative_prompt() {
        let value = serde_json::to_value(ColabActual::default()).unwrap();
        let object = value.as_object().unwrap();
        assert_eq!(object.len(), 9);
        for key in [
            "variant",
            "width",
            "height",
            "steps",
            "cfg",
            "samplerName",
            "scheduler",
            "seed",
            "enableSlg",
        ] {
            assert!(object.contains_key(key), "missing {key}");
        }
        assert!(!object.contains_key("prompt"));
        assert!(!object.contains_key("negativePrompt"));
    }

    #[test]
    fn worker_failure_and_output_paths_are_parsed() {
        assert!(worker_reported_failure(&json!({"ok": false})));
        assert!(!worker_reported_failure(&json!({"ok": true})));
        assert!(!worker_reported_failure(&json!({})));

        let result = json!({
            "ok": true,
            "images": [
                {"filename": "perchance_moss_00001_.png", "subfolder": ""},
                {"filename": "second.png", "subfolder": "nested"}
            ],
            "actual": {"seed": 77}
        });
        let paths = worker_output_paths(&result).unwrap();
        assert_eq!(
            paths,
            vec![
                "perchance_moss_00001_.png".to_string(),
                "nested/second.png".to_string()
            ]
        );

        let traversal = json!({"images": [{"filename": "../../etc/passwd", "subfolder": ""}]});
        assert_eq!(
            worker_output_paths(&traversal),
            Err(codes::GENERATION_FAILED)
        );

        let too_many = json!({"images": [
            {"filename": "a.png"},
            {"filename": "b.png"},
            {"filename": "c.png"}
        ]});
        assert_eq!(
            worker_output_paths(&too_many),
            Err(codes::GENERATION_FAILED)
        );
    }

    #[test]
    fn runtime_parsing_requires_the_exact_name() {
        let id = "perchance-0f8fad5b-abc123";
        let connection = json!({
            "connectionInfo": {
                "token": "proxy-token",
                "url": "https://runtime.example.test"
            }
        });
        let good = json!({
            "name": format!("runtimes/{id}"),
            "connectionInfo": connection["connectionInfo"].clone()
        });
        assert!(parse_runtime(&good, id).unwrap().is_some());

        let missing = json!({
            "connectionInfo": connection["connectionInfo"].clone()
        });
        assert_eq!(
            parse_runtime(&missing, id).unwrap_err(),
            ColabApiError::Protocol
        );

        let other = json!({
            "name": "runtimes/perchance-0f8fad5b-other1",
            "connectionInfo": connection["connectionInfo"].clone()
        });
        assert_eq!(
            parse_runtime(&other, id).unwrap_err(),
            ColabApiError::Protocol
        );

        let bare = json!({
            "name": id,
            "connectionInfo": connection["connectionInfo"].clone()
        });
        assert_eq!(
            parse_runtime(&bare, id).unwrap_err(),
            ColabApiError::Protocol
        );
    }

    #[test]
    fn image_names_and_png_signature_are_enforced() {
        assert!(safe_output_path("moss_0001.png", "").is_some());
        assert!(safe_output_path("moss_0001.png", "nested").is_some());
        assert!(safe_output_path("/content/ComfyUI/output/moss_0001.png", "").is_none());
        assert!(safe_output_path("../secret.png", "").is_none());
        assert_eq!(
            safe_output_path("moss.png", "nested/sub").as_deref(),
            Some("nested/sub/moss.png")
        );
        assert!(safe_output_path("bad name.png", "").is_none());
        assert!(safe_output_path("..", "").is_none());
        assert!(safe_output_path("moss.png", "../escape").is_none());
        assert!(is_png(b"\x89PNG\r\n\x1a\nrest"));
        assert!(!is_png(b"not a png"));
    }

    // ---- REST client with a local mock -----------------------------------

    #[tokio::test]
    async fn create_operation_returns_the_runtime_and_uses_the_t4_spec() {
        let id = "perchance-0f8fad5b-abc123";
        let request_id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let server = MockServer::script(vec![(200, operation_done(id, "proxy-token"))]).await;
        let api = api(&server);

        let outcome = api.create(id, request_id).await.expect("create");
        let info = match outcome {
            CreateOutcome::Ready(info) => info,
            CreateOutcome::Pending => panic!("expected a ready runtime"),
        };
        assert_eq!(info.runtime_id, id);
        assert_eq!(info.connection.proxy_token, "proxy-token");
        assert_eq!(info.connection.url, "https://runtime.example.test");

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        let head = &requests[0];
        assert!(head.starts_with("POST /v1beta/runtimes?"));
        assert_eq!(query_param(head, "runtimeId").as_deref(), Some(id));
        assert_eq!(query_param(head, "requestId").as_deref(), Some(request_id));
        assert!(head.contains("\"variant\":\"VARIANT_GPU\""));
        assert!(head.contains("\"accelerator\":\"T4\""));
        assert!(head.contains("\"shape\":\"SHAPE_STANDARD\""));
    }

    #[tokio::test]
    async fn deadline_then_identical_retry_creates_once_and_lists_nothing() {
        let id = "perchance-0f8fad5b-abc123";
        let request_id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let server = MockServer::script(vec![
            (504, error_info(4, "DEADLINE_EXCEEDED", "deadline")),
            (404, error_info(5, "NOT_FOUND", "absent")),
            (200, operation_done(id, "proxy-token")),
        ])
        .await;
        let api = api(&server);
        let (_tx, mut rx) = watch::channel(false);

        let info = create_until_ready(
            &api,
            id,
            request_id,
            now_ms(),
            Duration::from_secs(30),
            RetryPolicy {
                initial_ms: 1,
                max_ms: 2,
            },
            &mut rx,
        )
        .await
        .expect("retry succeeds");

        assert_eq!(info.runtime_id, id);
        let requests = server.requests();
        assert_eq!(requests.len(), 3);
        assert!(requests[0].starts_with("POST /v1beta/runtimes?"));
        assert_eq!(
            query_param(&requests[0], "requestId"),
            query_param(&requests[2], "requestId")
        );
        assert_eq!(
            query_param(&requests[0], "runtimeId"),
            query_param(&requests[2], "runtimeId")
        );
        assert_eq!(
            query_param(&requests[2], "requestId").as_deref(),
            Some(request_id)
        );
        assert!(requests[1].starts_with(&format!("GET /v1beta/runtimes/{id} ")));

        for request in &requests {
            let line = request.lines().next().unwrap_or_default();
            assert!(
                !line.starts_with("GET /v1beta/runtimes "),
                "the list endpoint must never be used"
            );
        }
    }

    #[tokio::test]
    async fn failed_precondition_reason_becomes_a_safe_code() {
        let id = "perchance-0f8fad5b-abc123";
        let request_id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let server = MockServer::script(vec![(
            200,
            error_info(9, "FAILED_PRECONDITION", "NO_CAPACITY"),
        )])
        .await;
        let api = api(&server);
        let (_tx, mut rx) = watch::channel(false);

        let error = create_until_ready(
            &api,
            id,
            request_id,
            now_ms(),
            Duration::from_secs(30),
            RetryPolicy {
                initial_ms: 1,
                max_ms: 2,
            },
            &mut rx,
        )
        .await
        .expect_err("refused");
        assert_eq!(error, CreateFailure::Refused(codes::CAPACITY_UNAVAILABLE));
        assert_eq!(server.requests().len(), 1);
    }

    #[tokio::test]
    async fn too_many_runtimes_and_quota_reasons_map_to_distinct_codes() {
        assert_eq!(
            map_reason("TOO_MANY_ACTIVE_RUNTIMES"),
            codes::TOO_MANY_RUNTIMES
        );
        assert_eq!(
            map_reason("too many active runtimes"),
            codes::TOO_MANY_RUNTIMES
        );
        assert_eq!(map_reason("QUOTA_EXCEEDED"), codes::QUOTA_USED_UP);
        assert_eq!(map_reason("NO_CAPACITY"), codes::CAPACITY_UNAVAILABLE);
        assert_eq!(map_reason("SOMETHING_ELSE"), codes::ALLOCATION_REFUSED);

        let id = "perchance-0f8fad5b-abc123";
        let request_id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let server = MockServer::script(vec![(
            200,
            error_info(9, "FAILED_PRECONDITION", "TOO_MANY_ACTIVE_RUNTIMES"),
        )])
        .await;
        let api = api(&server);
        let (_tx, mut rx) = watch::channel(false);
        let error = create_until_ready(
            &api,
            id,
            request_id,
            now_ms(),
            Duration::from_secs(30),
            RetryPolicy {
                initial_ms: 1,
                max_ms: 2,
            },
            &mut rx,
        )
        .await
        .expect_err("refused");
        assert_eq!(error, CreateFailure::Refused(codes::TOO_MANY_RUNTIMES));
    }

    #[tokio::test]
    async fn repeated_already_exists_without_a_runtime_fails_safely() {
        let id = "perchance-0f8fad5b-abc123";
        let request_id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let conflict = error_info(6, "ALREADY_EXISTS", "already_exists");
        let absent = error_info(5, "NOT_FOUND", "absent");
        let mut responses = Vec::new();
        for _ in 0..4 {
            responses.push((409, conflict.clone()));
            responses.push((404, absent.clone()));
        }
        responses.push((409, conflict));
        let server = MockServer::script(responses).await;
        let api = api(&server);
        let (_tx, mut rx) = watch::channel(false);

        let error = create_until_ready(
            &api,
            id,
            request_id,
            now_ms(),
            Duration::from_secs(30),
            RetryPolicy {
                initial_ms: 1,
                max_ms: 2,
            },
            &mut rx,
        )
        .await
        .expect_err("session conflict");
        assert_eq!(error, CreateFailure::Finished(ColabApiError::Conflict));
        assert_eq!(server.requests().len(), 9);
    }

    #[tokio::test]
    async fn delete_is_only_confirmed_after_a_404() {
        let id = "perchance-0f8fad5b-abc123";
        let server = MockServer::script(vec![
            (200, "{}".to_string()),
            (404, error_info(5, "NOT_FOUND", "absent")),
        ])
        .await;
        assert_eq!(
            delete_verified(&api(&server), id).await,
            DeleteOutcome::Gone
        );
        let requests = server.requests();
        assert!(requests[0].starts_with(&format!("DELETE /v1beta/runtimes/{id} ")));
        assert!(requests[1].starts_with(&format!("GET /v1beta/runtimes/{id} ")));

        let id2 = "perchance-0f8fad5b-def456";
        let still = MockServer::script(vec![
            (200, "{}".to_string()),
            (200, runtime_json(id2, "proxy-token")),
        ])
        .await;
        assert_eq!(
            delete_verified(&api(&still), id2).await,
            DeleteOutcome::StillPresent
        );
    }

    #[tokio::test]
    async fn an_ambiguous_delete_stays_unverified() {
        let id = "perchance-0f8fad5b-abc123";
        let server = MockServer::script(vec![(
            500,
            error_info(13, "INTERNAL", "internal").to_string(),
        )])
        .await;
        assert_eq!(
            delete_verified(&api(&server), id).await,
            DeleteOutcome::Unverified(codes::NETWORK)
        );
    }

    #[tokio::test]
    async fn error_mapping_never_leaks_tokens_headers_or_prompts() {
        let token = "ya29.fake-token-value";
        let proxy = "fake-proxy-header-value";
        let authorization = format!("Authorization: Bearer {token}");
        let proxy_header = format!("X-Colab-Runtime-Proxy-Token: {proxy}");
        let prompt = "print('secret prompt') $(rm -rf)";
        let id = "perchance-0f8fad5b-abc123";
        let request_id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        let body = json!({
            "error": {
                "code": 9,
                "status": "FAILED_PRECONDITION",
                "message": format!("{authorization} {proxy_header} {prompt} echoed"),
                "details": [{
                    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                    "reason": "QUOTA_EXCEEDED",
                    "metadata": {
                        "debug": format!("{token} {proxy} {authorization} {proxy_header} {prompt}")
                    }
                }]
            }
        })
        .to_string();
        let server = MockServer::script(vec![(200, body)]).await;
        let api = api(&server);
        let (_tx, mut rx) = watch::channel(false);
        let error = create_until_ready(
            &api,
            id,
            request_id,
            now_ms(),
            Duration::from_secs(30),
            RetryPolicy {
                initial_ms: 1,
                max_ms: 2,
            },
            &mut rx,
        )
        .await
        .expect_err("refused");

        let rendered = format!("{error:?} {}", code_message(codes::QUOTA_USED_UP));
        assert_absent(
            &rendered,
            &[
                token,
                proxy,
                authorization.as_str(),
                proxy_header.as_str(),
                prompt,
                "echoed",
            ],
        );
    }

    // ---- privacy guards -------------------------------------------------

    #[test]
    fn runtime_connection_debug_never_exposes_proxy_tokens_or_urls() {
        let secret = "proxy-token-secret-value";
        let runtime = runtime_id_for("0f8fad5b-d9cb-469f-a165-70867728950e");
        let value = json!({
            "name": format!("runtimes/{runtime}"),
            "connectionInfo": {
                "token": secret,
                "url": format!("https://runtime.example.test/?token={secret}"),
                "expireTime": "2026-12-04T13:00:00Z"
            }
        });
        let info = parse_runtime(&value, &runtime).unwrap().expect("runtime");
        assert_absent(&format!("{info:?}"), &[secret]);
        assert_absent(&format!("{info:?}"), &["token="]);

        let bad = json!({
            "name": format!("runtimes/{runtime}"),
            "connectionInfo": {
                "token": secret,
                "url": format!("https://user:{secret}@runtime.example.test")
            }
        });
        let error = parse_runtime(&bad, &runtime).unwrap_err();
        assert_absent(&error.to_string(), &[secret]);
    }

    #[test]
    fn response_actual_ignores_unrelated_worker_fields() {
        let prompt = "a private prompt $(rm -rf) with metacharacters";
        let authorization = "Authorization: Bearer fake-ya29-token";
        let proxy = "fake-proxy-header-value";
        let worker = json!({
            "ok": true,
            "actual": {
                "seed": 42,
                "width": 1024,
                "height": 1024,
                "steps": 30,
                "cfg": 5.0,
                "sampler_name": "er_sde",
                "scheduler": "simple",
                "variant": "sft",
                "enable_slg": false,
                "prompt": prompt,
                "negative_prompt": prompt,
                "authorization": authorization,
                "proxy_token": proxy
            }
        });
        let response = ColabGenerateResponse {
            request_id: "job-0a1b2c".to_string(),
            images: vec![ColabImage {
                base64: "ZmFrZQ==".to_string(),
                mime_type: "image/png".to_string(),
            }],
            actual: parse_actual(&worker),
            elapsed_seconds: 1,
            worker_version: Some("1.0.0".to_string()),
        };
        let json = serde_json::to_string(&response).unwrap();
        assert_absent(&json, &[prompt, authorization, proxy]);
        assert!(json.contains("\"seed\":42"));
        assert_eq!(response.actual.seed, Some(42));
    }

    #[test]
    fn validation_errors_never_echo_the_prompt() {
        let prompt = "a private prompt $(rm -rf) with metacharacters";
        let mut request = base_request();
        request.prompt = prompt.to_string();
        request.sampler_name = "not-a-sampler".to_string();
        let error = validate_request(&request).unwrap_err();
        assert_absent(&error, &[prompt]);
        assert!(error.contains("samplerName"));

        // The job file stays the single intended channel for the prompt.
        request.sampler_name = "er_sde".to_string();
        assert!(validate_request(&request).is_ok());
        assert_eq!(build_job(&request)["prompt"].as_str(), Some(prompt));
    }

    #[tokio::test]
    async fn api_rejects_plain_http_to_a_remote_host() {
        assert!(ColabApi::new(Url::parse("http://example.com").unwrap(), "t".to_string()).is_err());
        assert!(ColabApi::new(
            Url::parse("https://colaboratory.googleapis.com").unwrap(),
            "t".to_string()
        )
        .is_ok());
        assert!(ColabApi::new(
            Url::parse("http://127.0.0.1:1234").unwrap(),
            "t".to_string()
        )
        .is_ok());
    }

    #[test]
    fn only_a_definite_refusal_clears_the_pending_start() {
        assert!(definite_refusal_clears_pending_start(&FlowError::Refused(
            codes::CAPACITY_UNAVAILABLE
        )));
        assert!(!definite_refusal_clears_pending_start(&FlowError::Api(
            ColabApiError::Network
        )));
        assert!(!definite_refusal_clears_pending_start(&FlowError::Api(
            ColabApiError::Auth
        )));
        assert!(!definite_refusal_clears_pending_start(&FlowError::Detail(
            codes::ALLOCATION_WINDOW_ELAPSED
        )));
    }

    #[test]
    fn rfc3339_expiry_is_parsed() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_ms("2026-12-04T12:00:00.500Z"),
            Some(1_796_385_600_500)
        );
        assert!(parse_rfc3339_ms("not a timestamp").is_none());
    }
}
