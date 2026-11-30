use crate::secrets::{
    clear_token, get_token_status, resolve_token, set_token, CredentialSpec, SecretToken, TokenStatus,
};
use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::watch;
use url::Url;

pub const DEFAULT_BASE_URL: &str = "https://zephyr0-moss-image-heretic-zerogpu.hf.space";
pub const CALL_PATH: &str = "gradio_api/call/generate";
pub const DOWNLOAD_CAP: usize = 16 * 1024 * 1024;
pub const SSE_LINE_CAP: usize = 1024 * 1024;

pub const HF_SPEC: CredentialSpec = CredentialSpec {
    service: "perchance-t2i-desktop.hf-moss",
    user: "hf_token",
    fallback_filename: "moss_credentials.json",
    json_field: "hf_token",
    env_vars: &[
        ("HF_TOKEN", "env_hf_token"),
        ("MOSS_HF_TOKEN", "env_moss_hf_token"),
    ],
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MossProgressEvent {
    pub request_id: String,
    pub phase: String,
    pub message: String,
    pub attempt: Option<u8>,
    pub max_attempts: Option<u8>,
    pub delay_seconds: Option<u64>,
    pub completed: Option<usize>,
    pub total: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MossGenerateRequest {
    pub request_id: String,
    pub base_url: Option<String>,
    pub api_path: Option<String>,
    pub data_override: Option<Vec<Value>>,
    pub prompt: String,
    pub negative: String,
    pub mode: String,
    pub width: u32,
    pub height: u32,
    pub steps: u32,
    pub guidance: f32,
    pub seed: i64,
    pub batch: u8,
    pub cold_start_timeout_seconds: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MossGeneratedItem {
    pub base64: String,
    pub mime_type: String,
    pub seed: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MossGenerateResponse {
    pub images: Vec<MossGeneratedItem>,
    pub elapsed_seconds: u64,
    pub cancelled: bool,
    pub reached_server: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MossPingResponse {
    pub ok: bool,
    pub status: u16,
    pub detail: String,
}

#[derive(Default)]
pub struct MossRuntimeState {
    active_cancel: Arc<Mutex<Option<watch::Sender<bool>>>>,
}

impl MossRuntimeState {
    fn register_cancel(&self) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        if let Ok(mut guard) = self.active_cancel.lock() {
            if let Some(prev) = guard.take() {
                let _ = prev.send(true);
            }
            *guard = Some(tx);
        }
        rx
    }

    fn clear_cancel(&self) {
        if let Ok(mut guard) = self.active_cancel.lock() {
            *guard = None;
        }
    }

    pub fn cancel_current(&self) -> bool {
        if let Ok(guard) = self.active_cancel.lock() {
            if let Some(tx) = guard.as_ref() {
                let _ = tx.send(true);
                return true;
            }
        }
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MossErrorKind {
    Auth,
    NotFound,
    Busy,
    Server,
    GradioError,
    Network,
    StreamEnded,
    Timeout,
    ForeignHost,
    BodyTooLarge,
    Malformed,
    Cancelled,
    Config,
}

#[derive(Debug, Clone)]
pub struct MossError {
    pub kind: MossErrorKind,
    pub status: Option<u16>,
    pub message: String,
}

impl MossError {
    pub fn new(kind: MossErrorKind, status: Option<u16>, message: impl Into<String>) -> Self {
        Self {
            kind,
            status,
            message: message.into(),
        }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self.kind, MossErrorKind::Busy)
            || (matches!(self.kind, MossErrorKind::Server)
                && self.status.map(|s| (500..600).contains(&s)).unwrap_or(false))
    }

    pub fn to_wire_string(&self) -> String {
        let tag = match self.kind {
            MossErrorKind::Auth => "AUTH",
            MossErrorKind::NotFound => "NOT_FOUND",
            MossErrorKind::Busy => "BUSY",
            MossErrorKind::Server => "SERVER",
            MossErrorKind::GradioError => "GRADIO",
            MossErrorKind::Network => "NETWORK",
            MossErrorKind::StreamEnded => "STREAM_ENDED",
            MossErrorKind::Timeout => "TIMEOUT",
            MossErrorKind::ForeignHost => "FOREIGN_HOST",
            MossErrorKind::BodyTooLarge => "BODY_TOO_LARGE",
            MossErrorKind::Malformed => "MALFORMED",
            MossErrorKind::Cancelled => "CANCELLED",
            MossErrorKind::Config => "CONFIG",
        };
        format!("[{tag}] {}", self.message)
    }
}

impl fmt::Display for MossError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_wire_string())
    }
}

#[tauri::command]
pub fn moss_token_status(app: AppHandle) -> TokenStatus {
    get_token_status(&app, &HF_SPEC)
}

#[tauri::command]
pub fn moss_set_token(app: AppHandle, token: String) -> Result<TokenStatus, String> {
    set_token(&app, &HF_SPEC, token)
}

#[tauri::command]
pub fn moss_clear_token(app: AppHandle) -> Result<TokenStatus, String> {
    Ok(clear_token(&app, &HF_SPEC))
}

#[tauri::command]
pub fn moss_cancel(state: State<MossRuntimeState>) -> bool {
    state.cancel_current()
}

pub fn normalize_base_url(raw: Option<&str>) -> Result<Url, MossError> {
    let text = raw.unwrap_or(DEFAULT_BASE_URL).trim().trim_end_matches('/');
    if text.is_empty() {
        return Err(MossError::new(
            MossErrorKind::Config,
            None,
            "Space base URL cannot be empty.",
        ));
    }
    let parsed = Url::parse(text).map_err(|e| {
        MossError::new(
            MossErrorKind::Config,
            None,
            format!("Invalid Space base URL: {e}"),
        )
    })?;
    if parsed.scheme() != "https" && parsed.host_str() != Some("127.0.0.1") && parsed.host_str() != Some("localhost") {
        return Err(MossError::new(
            MossErrorKind::Config,
            None,
            "Space base URL must use https:// (except localhost for tests).",
        ));
    }
    Ok(parsed)
}

pub fn check_same_origin(base: &Url, target: &Url) -> Result<(), MossError> {
    let same = target.scheme() == base.scheme()
        && target.host_str() == base.host_str()
        && target.port_or_known_default() == base.port_or_known_default();
    if !same {
        return Err(MossError::new(
            MossErrorKind::ForeignHost,
            None,
            format!(
                "Blocked request to foreign host '{}'; expected '{}'.",
                target.host_str().unwrap_or("(unknown)"),
                base.host_str().unwrap_or("(unknown)")
            ),
        ));
    }
    Ok(())
}

pub fn resolve_gallery_url(base: &Url, item: &Value) -> Result<Url, MossError> {
    let raw = item
        .get("image")
        .and_then(|img| img.get("url").or_else(|| img.get("path")))
        .or_else(|| item.get("url"))
        .or_else(|| item.get("path"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            MossError::new(
                MossErrorKind::Malformed,
                None,
                "Gallery item missing image url/path.",
            )
        })?;

    let target = if raw.starts_with("https://") || raw.starts_with("http://") {
        Url::parse(raw).map_err(|e| {
            MossError::new(
                MossErrorKind::Malformed,
                None,
                format!("Invalid gallery URL '{raw}': {e}"),
            )
        })?
    } else {
        let stripped = raw.trim_start_matches('/');
        let joined = if stripped.starts_with("gradio_api/file=") {
            format!("{}/{}", base.as_str().trim_end_matches('/'), stripped)
        } else {
            format!(
                "{}/gradio_api/file={}",
                base.as_str().trim_end_matches('/'),
                raw
            )
        };
        Url::parse(&joined).map_err(|e| {
            MossError::new(
                MossErrorKind::Malformed,
                None,
                format!("Invalid relative gallery path '{raw}': {e}"),
            )
        })?
    };

    check_same_origin(base, &target)?;
    Ok(target)
}

#[derive(Debug, Clone, PartialEq)]
pub enum SseEvent {
    Heartbeat,
    Status(String),
    Complete(Value),
    Error(String),
    Unknown(String),
    Malformed(String),
}

pub struct SseParser {
    buffer: Vec<u8>,
    event_name: Option<String>,
    data_lines: Vec<String>,
}

impl Default for SseParser {
    fn default() -> Self {
        Self::new()
    }
}

impl SseParser {
    pub fn new() -> Self {
        Self {
            buffer: Vec::new(),
            event_name: None,
            data_lines: Vec::new(),
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        let mut events = Vec::new();
        for &b in chunk {
            if b == b'\n' {
                if self.buffer.last() == Some(&b'\r') {
                    self.buffer.pop();
                }
                let line = String::from_utf8_lossy(&self.buffer).into_owned();
                self.buffer.clear();
                if let Some(ev) = self.process_line(&line) {
                    events.push(ev);
                }
            } else {
                if self.buffer.len() >= SSE_LINE_CAP {
                    self.buffer.clear();
                    self.event_name = None;
                    self.data_lines.clear();
                    events.push(SseEvent::Malformed(
                        "SSE line exceeded 1 MiB limit.".to_string(),
                    ));
                    continue;
                }
                self.buffer.push(b);
            }
        }
        events
    }

    fn process_line(&mut self, line: &str) -> Option<SseEvent> {
        if line.is_empty() {
            return self.dispatch();
        }
        if line.starts_with(':') {
            return Some(SseEvent::Heartbeat);
        }
        if let Some(rest) = line.strip_prefix("event:") {
            self.event_name = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("data:") {
            self.data_lines.push(rest.trim_start().to_string());
        }
        None
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        let event_name = self.event_name.take();
        if self.data_lines.is_empty() && event_name.is_none() {
            return None;
        }
        let data = self.data_lines.join("\n");
        self.data_lines.clear();

        match event_name.as_deref() {
            Some("heartbeat") => Some(SseEvent::Heartbeat),
            Some("error") => Some(SseEvent::Error(data)),
            Some("complete") => match serde_json::from_str::<Value>(&data) {
                Ok(val) => Some(SseEvent::Complete(val)),
                Err(_) => Some(SseEvent::Error(data)),
            },
            Some(_) => Some(SseEvent::Status(data)),
            None if data.is_empty() => None,
            None => Some(SseEvent::Unknown(data)),
        }
    }
}

pub fn parse_complete_payload(base: &Url, val: &Value) -> Result<Vec<(Url, i64)>, MossError> {
    let arr = val.as_array().ok_or_else(|| {
        MossError::new(
            MossErrorKind::Malformed,
            None,
            "Gradio complete payload is not a JSON array.",
        )
    })?;
    if arr.is_empty() {
        return Err(MossError::new(
            MossErrorKind::Malformed,
            None,
            "Gradio complete payload is empty.",
        ));
    }

    // Standard single-image Gradio output: [image_obj] or [image_obj, seed_number]
    if arr[0].is_object() {
        let url = resolve_gallery_url(base, &arr[0])?;
        let seed = arr.get(1).and_then(|v| v.as_i64()).unwrap_or(-1);
        return Ok(vec![(url, seed)]);
    }

    let gallery = arr[0].as_array().ok_or_else(|| {
        MossError::new(
            MossErrorKind::Malformed,
            None,
            "Gradio complete gallery field is not an array or image object.",
        )
    })?;

    if let Some(second) = arr.get(1) {
        if let Some(seeds) = second.as_array() {
            if gallery.len() != seeds.len() {
                return Err(MossError::new(
                    MossErrorKind::Malformed,
                    None,
                    format!(
                        "Server returned {} images for {} seeds.",
                        gallery.len(),
                        seeds.len()
                    ),
                ));
            }
            let mut out = Vec::with_capacity(gallery.len());
            for (item, seed_val) in gallery.iter().zip(seeds.iter()) {
                let url = resolve_gallery_url(base, item)?;
                let seed = seed_val.as_i64().unwrap_or(-1);
                out.push((url, seed));
            }
            return Ok(out);
        }

        if let Some(single_seed) = second.as_i64() {
            let mut out = Vec::with_capacity(gallery.len());
            for item in gallery {
                let url = resolve_gallery_url(base, item)?;
                out.push((url, single_seed));
            }
            return Ok(out);
        }
    }

    let mut out = Vec::with_capacity(gallery.len());
    for item in gallery {
        let url = resolve_gallery_url(base, item)?;
        out.push((url, -1));
    }
    Ok(out)
}

fn first_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .chars()
        .take(240)
        .collect()
}

fn classify_http_status(status: u16, body: &str, base_url: &str) -> MossError {
    let detail = first_line(body);
    match status {
        401 | 403 => MossError::new(
            MossErrorKind::Auth,
            Some(status),
            format!("Token rejected ({status}). Update your Hugging Face token in Settings."),
        ),
        404 => MossError::new(
            MossErrorKind::NotFound,
            Some(404),
            format!(
                "Not found (404) at {base_url}. A private Space answers 404 for a rejected token. Check your token, then the Space URL."
            ),
        ),
        429 => MossError::new(
            MossErrorKind::Busy,
            Some(429),
            "Space is busy (429).".to_string(),
        ),
        500..=599 => MossError::new(
            MossErrorKind::Server,
            Some(status),
            if detail.is_empty() {
                format!("Space error ({status}).")
            } else {
                format!("Space error ({status}): {detail}")
            },
        ),
        _ => MossError::new(
            MossErrorKind::Server,
            Some(status),
            if detail.is_empty() {
                format!("Unexpected HTTP status {status}.")
            } else {
                format!("HTTP {status}: {detail}")
            },
        ),
    }
}

pub struct MossClient {
    base: Url,
    token: Option<SecretToken>,
    http: reqwest::Client,
    retry_delays: [Duration; 2],
    cold_start_timeout: Duration,
}

impl MossClient {
    pub fn new(
        base: Url,
        token: Option<SecretToken>,
        cold_start_timeout: Duration,
        retry_delays: [Duration; 2],
    ) -> Result<Self, MossError> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| {
                MossError::new(
                    MossErrorKind::Config,
                    None,
                    format!("Failed to construct HTTP client: {e}"),
                )
            })?;

        Ok(Self {
            base,
            token,
            http,
            retry_delays,
            cold_start_timeout,
        })
    }

    fn apply_auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(tok) = self.token.as_ref() {
            if !tok.is_empty() {
                return builder.bearer_auth(tok.expose());
            }
        }
        builder
    }

    pub async fn ping(&self) -> Result<MossPingResponse, MossError> {
        let info_url = Url::parse(&format!(
            "{}/gradio_api/info",
            self.base.as_str().trim_end_matches('/')
        ))
        .map_err(|e| MossError::new(MossErrorKind::Config, None, e.to_string()))?;
        check_same_origin(&self.base, &info_url)?;

        let resp = self
            .apply_auth(self.http.get(info_url))
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|e| {
                MossError::new(
                    MossErrorKind::Network,
                    None,
                    format!("No route to {}: {e}", self.base.host_str().unwrap_or("")),
                )
            })?;

        let status = resp.status().as_u16();
        if status == 404 {
            let cfg_url = Url::parse(&format!(
                "{}/config",
                self.base.as_str().trim_end_matches('/')
            ))
            .map_err(|e| MossError::new(MossErrorKind::Config, None, e.to_string()))?;
            check_same_origin(&self.base, &cfg_url)?;
            let cfg_resp = self
                .apply_auth(self.http.get(cfg_url))
                .timeout(Duration::from_secs(20))
                .send()
                .await
                .map_err(|e| {
                    MossError::new(
                        MossErrorKind::Network,
                        None,
                        format!("No route to {}: {e}", self.base.host_str().unwrap_or("")),
                    )
                })?;
            let cfg_status = cfg_resp.status().as_u16();
            if cfg_resp.status().is_success() {
                return Ok(MossPingResponse {
                    ok: true,
                    status: cfg_status,
                    detail: "Space reachable (/config).".to_string(),
                });
            }
            let body = cfg_resp.text().await.unwrap_or_default();
            return Err(classify_http_status(cfg_status, &body, self.base.as_str()));
        }

        if resp.status().is_success() {
            return Ok(MossPingResponse {
                ok: true,
                status,
                detail: "Space reachable (/gradio_api/info).".to_string(),
            });
        }

        let body = resp.text().await.unwrap_or_default();
        Err(classify_http_status(status, &body, self.base.as_str()))
    }

    pub async fn generate<F>(
        &self,
        call_path: &str,
        payload: Value,
        mut cancel_rx: watch::Receiver<bool>,
        mut on_progress: F,
    ) -> Result<(Vec<(Vec<u8>, String, i64)>, bool), MossError>
    where
        F: FnMut(MossProgressEvent),
    {
        let normalized_call = call_path.trim().trim_start_matches('/');
        let post_url = Url::parse(&format!(
            "{}/{}",
            self.base.as_str().trim_end_matches('/'),
            normalized_call
        ))
        .map_err(|e| MossError::new(MossErrorKind::Config, None, e.to_string()))?;
        check_same_origin(&self.base, &post_url)?;

        let event_id = {
            let mut attempt: usize = 0;
            loop {
                if *cancel_rx.borrow() {
                    return Err(MossError::new(
                        MossErrorKind::Cancelled,
                        None,
                        "Cancelled by user.",
                    ));
                }

                on_progress(MossProgressEvent {
                    request_id: String::new(),
                    phase: "submitting".to_string(),
                    message: "Submitting job to HF MOSS Space...".to_string(),
                    attempt: None,
                    max_attempts: None,
                    delay_seconds: None,
                    completed: None,
                    total: None,
                });

                let req = self
                    .apply_auth(self.http.post(post_url.clone()))
                    .timeout(Duration::from_secs(45))
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .body(payload.to_string());

                let resp_res = tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => {
                        return Err(MossError::new(MossErrorKind::Cancelled, None, "Cancelled by user."));
                    }
                    r = req.send() => r,
                };

                let resp = match resp_res {
                    Ok(r) => r,
                    Err(e) => {
                        let kind = if e.is_timeout() {
                            MossErrorKind::Timeout
                        } else {
                            MossErrorKind::Network
                        };
                        return Err(MossError::new(
                            kind,
                            None,
                            format!("Connection to {} failed: {e}", self.base.host_str().unwrap_or("")),
                        ));
                    }
                };

                let status = resp.status();
                let status_u16 = status.as_u16();
                let body_text = tokio::select! {
                    biased;
                    _ = cancel_rx.changed() => {
                        return Err(MossError::new(MossErrorKind::Cancelled, None, "Cancelled by user."));
                    }
                    b = resp.text() => b.map_err(|e| MossError::new(MossErrorKind::Network, None, e.to_string()))?,
                };

                if status.is_success() {
                    let parsed: Value = serde_json::from_str(&body_text).map_err(|e| {
                        MossError::new(
                            MossErrorKind::Malformed,
                            Some(status_u16),
                            format!("Invalid JSON response from Space: {e}"),
                        )
                    })?;
                    let eid = parsed
                        .get("event_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            MossError::new(
                                MossErrorKind::Malformed,
                                Some(status_u16),
                                "Space response missing event_id.",
                            )
                        })?
                        .to_string();
                    break eid;
                }

                let err = classify_http_status(status_u16, &body_text, self.base.as_str());
                if err.is_retryable() && attempt < self.retry_delays.len() {
                    let delay = self.retry_delays[attempt];
                    attempt += 1;
                    on_progress(MossProgressEvent {
                        request_id: String::new(),
                        phase: "retrying".to_string(),
                        message: format!(
                            "Space returned {status_u16}. Retrying ({attempt}/{}) in {}s...",
                            self.retry_delays.len(),
                            delay.as_secs()
                        ),
                        attempt: Some(attempt as u8),
                        max_attempts: Some(self.retry_delays.len() as u8),
                        delay_seconds: Some(delay.as_secs()),
                        completed: None,
                        total: None,
                    });
                    tokio::select! {
                        biased;
                        _ = cancel_rx.changed() => {
                            return Err(MossError::new(MossErrorKind::Cancelled, None, "Cancelled by user."));
                        }
                        _ = tokio::time::sleep(delay) => {}
                    }
                    continue;
                }

                if status_u16 == 429 && attempt >= self.retry_delays.len() {
                    return Err(MossError::new(
                        MossErrorKind::Server,
                        Some(429),
                        "Space is busy (429) after 2 retries. Retry, or try again later.",
                    ));
                }
                return Err(err);
            }
        };

        let stream_url = Url::parse(&format!(
            "{}/{}/{}",
            self.base.as_str().trim_end_matches('/'),
            normalized_call,
            event_id
        ))
        .map_err(|e| MossError::new(MossErrorKind::Config, None, e.to_string()))?;
        check_same_origin(&self.base, &stream_url)?;

        let stream_resp = tokio::select! {
            biased;
            _ = cancel_rx.changed() => {
                return Err(MossError::new(MossErrorKind::Cancelled, None, "Cancelled by user."));
            }
            r = self.apply_auth(self.http.get(stream_url)).timeout(self.cold_start_timeout).send() => {
                r.map_err(|e| {
                    let kind = if e.is_timeout() { MossErrorKind::Timeout } else { MossErrorKind::Network };
                    MossError::new(kind, None, format!("Stream connect failed: {e}"))
                })?
            }
        };

        if !stream_resp.status().is_success() {
            let status_u16 = stream_resp.status().as_u16();
            let text = stream_resp.text().await.unwrap_or_default();
            return Err(classify_http_status(status_u16, &text, self.base.as_str()));
        }

        let mut byte_stream = stream_resp.bytes_stream();
        let mut parser = SseParser::new();
        let deadline = tokio::time::Instant::now() + self.cold_start_timeout;
        let waking_at = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut saw_first_byte = false;
        let mut emitted_waking = false;

        let complete_val = 'sse: loop {
            if *cancel_rx.borrow() {
                return Err(MossError::new(
                    MossErrorKind::Cancelled,
                    None,
                    "Cancelled by user.",
                ));
            }

            let wake_fut = tokio::time::sleep_until(waking_at);
            let timeout_fut = tokio::time::sleep_until(deadline);

            let chunk_opt = tokio::select! {
                biased;
                _ = cancel_rx.changed() => {
                    return Err(MossError::new(MossErrorKind::Cancelled, None, "Cancelled by user."));
                }
                _ = timeout_fut => {
                    return Err(MossError::new(
                        MossErrorKind::Timeout,
                        None,
                        format!("Cold start or generation timed out after {} s.", self.cold_start_timeout.as_secs()),
                    ));
                }
                _ = wake_fut, if !saw_first_byte && !emitted_waking => {
                    emitted_waking = true;
                    on_progress(MossProgressEvent {
                        request_id: String::new(),
                        phase: "waking".to_string(),
                        message: "Space is waking up (ZeroGPU cold start)...".to_string(),
                        attempt: None,
                        max_attempts: None,
                        delay_seconds: None,
                        completed: None,
                        total: None,
                    });
                    continue;
                }
                c = byte_stream.next() => c,
            };

            let chunk = match chunk_opt {
                Some(Ok(bytes)) => {
                    if !saw_first_byte {
                        saw_first_byte = true;
                        on_progress(MossProgressEvent {
                            request_id: String::new(),
                            phase: "generating".to_string(),
                            message: "Generating on HF MOSS Space...".to_string(),
                            attempt: None,
                            max_attempts: None,
                            delay_seconds: None,
                            completed: None,
                            total: None,
                        });
                    }
                    bytes
                }
                Some(Err(e)) => {
                    let kind = if e.is_timeout() {
                        MossErrorKind::Timeout
                    } else {
                        MossErrorKind::Network
                    };
                    return Err(MossError::new(kind, None, format!("Stream read failed: {e}")));
                }
                None => {
                    return Err(MossError::new(
                        MossErrorKind::StreamEnded,
                        None,
                        "The stream ended before the images arrived.",
                    ));
                }
            };

            for ev in parser.feed(&chunk) {
                match ev {
                    SseEvent::Heartbeat | SseEvent::Status(_) | SseEvent::Unknown(_) => {}
                    SseEvent::Malformed(msg) => {
                        return Err(MossError::new(MossErrorKind::Malformed, None, msg));
                    }
                    SseEvent::Error(msg) => {
                        return Err(MossError::new(
                            MossErrorKind::GradioError,
                            None,
                            if msg.trim().is_empty() {
                                "Gradio Space returned an error event.".to_string()
                            } else {
                                msg
                            },
                        ));
                    }
                    SseEvent::Complete(val) => {
                        break 'sse val;
                    }
                }
            }
        };

        let items = parse_complete_payload(&self.base, &complete_val)?;
        let total = items.len();
        let mut results = Vec::with_capacity(total);

        for (idx, (img_url, seed)) in items.into_iter().enumerate() {
            if *cancel_rx.borrow() {
                return Err(MossError::new(
                    MossErrorKind::Cancelled,
                    None,
                    "Cancelled by user.",
                ));
            }
            on_progress(MossProgressEvent {
                request_id: String::new(),
                phase: "downloading".to_string(),
                message: format!("Downloading image {} of {}...", idx + 1, total),
                attempt: None,
                max_attempts: None,
                delay_seconds: None,
                completed: Some(idx),
                total: Some(total),
            });
            let (bytes, mime) = self.fetch_image_bytes(img_url, &mut cancel_rx).await?;
            results.push((bytes, mime, seed));
        }

        Ok((results, true))
    }

    async fn fetch_image_bytes(
        &self,
        url: Url,
        cancel_rx: &mut watch::Receiver<bool>,
    ) -> Result<(Vec<u8>, String), MossError> {
        check_same_origin(&self.base, &url)?;
        let resp = tokio::select! {
            biased;
            _ = cancel_rx.changed() => {
                return Err(MossError::new(MossErrorKind::Cancelled, None, "Cancelled by user."));
            }
            r = self.apply_auth(self.http.get(url)).timeout(Duration::from_secs(60)).send() => {
                r.map_err(|e| MossError::new(MossErrorKind::Network, None, format!("Image download failed: {e}")))?
            }
        };

        if !resp.status().is_success() {
            let status_u16 = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            return Err(classify_http_status(status_u16, &body, self.base.as_str()));
        }

        if let Some(len) = resp.content_length() {
            if len > DOWNLOAD_CAP as u64 {
                return Err(MossError::new(
                    MossErrorKind::BodyTooLarge,
                    None,
                    format!("Image size ({len} bytes) exceeds 16 MiB cap."),
                ));
            }
        }

        let mime = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("image/webp")
            .split(';')
            .next()
            .unwrap_or("image/webp")
            .trim()
            .to_string();

        let mut buf = Vec::new();
        let mut stream = resp.bytes_stream();
        loop {
            let chunk_opt = tokio::select! {
                biased;
                _ = cancel_rx.changed() => {
                    return Err(MossError::new(MossErrorKind::Cancelled, None, "Cancelled by user."));
                }
                c = stream.next() => c,
            };
            match chunk_opt {
                Some(Ok(chunk)) => {
                    if buf.len().saturating_add(chunk.len()) > DOWNLOAD_CAP {
                        return Err(MossError::new(
                            MossErrorKind::BodyTooLarge,
                            None,
                            "Downloaded image exceeded 16 MiB cap.",
                        ));
                    }
                    buf.extend_from_slice(&chunk);
                }
                Some(Err(e)) => {
                    return Err(MossError::new(
                        MossErrorKind::Network,
                        None,
                        format!("Failed reading image bytes: {e}"),
                    ));
                }
                None => break,
            }
        }

        Ok((buf, mime))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GradioParamInfo {
    pub name: String,
    pub label: String,
    pub param_type: String,
    pub default_value: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GradioEndpointInfo {
    pub api_name: String,
    pub parameters: Vec<GradioParamInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MossSpaceInspectResponse {
    pub ok: bool,
    pub endpoints: Vec<GradioEndpointInfo>,
}

fn parse_gradio_info_endpoints(val: &Value) -> Vec<GradioEndpointInfo> {
    let mut out = Vec::new();
    let Some(named) = val.get("named_endpoints").and_then(|v| v.as_object()) else {
        return out;
    };
    for (name, ep) in named {
        let mut params = Vec::new();
        if let Some(arr) = ep.get("parameters").and_then(|v| v.as_array()) {
            for p in arr {
                let param_name = p
                    .get("parameter_name")
                    .or_else(|| p.get("label"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("arg")
                    .to_string();
                let label = p
                    .get("label")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&param_name)
                    .to_string();
                let param_type = p
                    .get("type")
                    .and_then(|t| t.get("type").or_else(|| Some(t)))
                    .and_then(|v| v.as_str())
                    .unwrap_or("any")
                    .to_string();
                let default_value = p
                    .get("parameter_default")
                    .cloned()
                    .unwrap_or(Value::Null);
                params.push(GradioParamInfo {
                    name: param_name,
                    label,
                    param_type,
                    default_value,
                });
            }
        }
        out.push(GradioEndpointInfo {
            api_name: name.clone(),
            parameters: params,
        });
    }
    out.sort_by(|a, b| a.api_name.cmp(&b.api_name));
    out
}

#[tauri::command]
pub async fn moss_inspect_space(
    app: AppHandle,
    base_url: Option<String>,
) -> Result<MossSpaceInspectResponse, String> {
    let base = normalize_base_url(base_url.as_deref()).map_err(|e| e.to_wire_string())?;
    let token = resolve_token(&app, &HF_SPEC).map(|(t, _)| t);
    let client = MossClient::new(
        base.clone(),
        token,
        Duration::from_secs(20),
        [Duration::from_secs(15), Duration::from_secs(45)],
    )
    .map_err(|e| e.to_wire_string())?;

    let info_url = Url::parse(&format!(
        "{}/gradio_api/info",
        base.as_str().trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    check_same_origin(&base, &info_url).map_err(|e| e.to_wire_string())?;

    let resp = client
        .apply_auth(client.http.get(info_url))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("Failed to inspect Space: {e}"))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(classify_http_status(status.as_u16(), &text, base.as_str()).to_wire_string());
    }
    let val: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Invalid /gradio_api/info JSON: {e}"))?;
    Ok(MossSpaceInspectResponse {
        ok: true,
        endpoints: parse_gradio_info_endpoints(&val),
    })
}

#[tauri::command]
pub async fn moss_ping(app: AppHandle, base_url: Option<String>) -> Result<MossPingResponse, String> {
    let base = normalize_base_url(base_url.as_deref()).map_err(|e| e.to_wire_string())?;
    let token = resolve_token(&app, &HF_SPEC).map(|(t, _)| t);
    let client = MossClient::new(
        base,
        token,
        Duration::from_secs(30),
        [Duration::from_secs(15), Duration::from_secs(45)],
    )
    .map_err(|e| e.to_wire_string())?;

    client.ping().await.map_err(|e| e.to_wire_string())
}

#[tauri::command]
pub async fn moss_generate(
    app: AppHandle,
    state: State<'_, MossRuntimeState>,
    request: MossGenerateRequest,
) -> Result<MossGenerateResponse, String> {
    let base = normalize_base_url(request.base_url.as_deref()).map_err(|e| e.to_wire_string())?;
    let token = resolve_token(&app, &HF_SPEC)
        .map(|(t, _)| t)
        .ok_or_else(|| {
            MossError::new(
                MossErrorKind::Auth,
                None,
                "Hugging Face token not configured. Add it in HF Spaces Settings.",
            )
            .to_wire_string()
        })?;

    let timeout_secs = request.cold_start_timeout_seconds.unwrap_or(180).clamp(30, 600);
    let client = MossClient::new(
        base,
        Some(token),
        Duration::from_secs(timeout_secs),
        [Duration::from_secs(15), Duration::from_secs(45)],
    )
    .map_err(|e| e.to_wire_string())?;

    let call_path = request
        .api_path
        .as_deref()
        .map(|s| {
            let trimmed = s.trim().trim_start_matches('/');
            if trimmed.starts_with("gradio_api/call/") {
                trimmed.to_string()
            } else {
                format!("gradio_api/call/{trimmed}")
            }
        })
        .unwrap_or_else(|| CALL_PATH.to_string());

    let payload = if let Some(data) = request.data_override {
        serde_json::json!({ "data": data })
    } else {
        serde_json::json!({
            "data": [
                request.prompt,
                request.negative,
                request.mode,
                request.width,
                request.height,
                request.steps,
                f64::from(request.guidance),
                request.seed,
                request.batch
            ]
        })
    };

    let cancel_rx = state.register_cancel();
    let started = Instant::now();
    let req_id = request.request_id.clone();
    let app_for_events = app.clone();

    let result = client
        .generate(&call_path, payload, cancel_rx, move |mut ev| {
            ev.request_id = req_id.clone();
            let _ = app_for_events.emit("moss-progress", ev);
        })
        .await;

    state.clear_cancel();
    let elapsed_seconds = started.elapsed().as_secs().max(1);

    match result {
        Ok((items, reached_server)) => {
            let images = items
                .into_iter()
                .map(|(bytes, mime_type, seed)| MossGeneratedItem {
                    base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                    mime_type,
                    seed,
                })
                .collect();
            Ok(MossGenerateResponse {
                images,
                elapsed_seconds,
                cancelled: false,
                reached_server,
            })
        }
        Err(err) if err.kind == MossErrorKind::Cancelled => Ok(MossGenerateResponse {
            images: vec![],
            elapsed_seconds,
            cancelled: true,
            reached_server: true,
        }),
        Err(err) => Err(err.to_wire_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn parses_single_image_and_gallery_complete_payloads() {
        let base = Url::parse("https://example.hf.space").unwrap();
        let single = serde_json::json!([
            { "url": "https://example.hf.space/gradio_api/file=/tmp/flux.webp" },
            777
        ]);
        let parsed = parse_complete_payload(&base, &single).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].1, 777);

        let info = serde_json::json!({
            "named_endpoints": {
                "/infer": {
                    "parameters": [
                        { "parameter_name": "prompt", "label": "Prompt", "type": { "type": "string" }, "parameter_default": "" },
                        { "parameter_name": "seed", "label": "Seed", "type": { "type": "integer" }, "parameter_default": 0 }
                    ]
                }
            }
        });
        let eps = parse_gradio_info_endpoints(&info);
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].api_name, "/infer");
        assert_eq!(eps[0].parameters.len(), 2);
    }

    #[test]
    fn sse_parser_handles_crlf_heartbeat_error_and_complete() {
        let mut p = SseParser::new();
        let events = p.feed(
            b": keepalive\r\nevent: heartbeat\r\ndata: {}\r\n\r\nevent: complete\r\ndata: [[{\"image\":{\"url\":\"https://example.hf.space/gradio_api/file=/tmp/a.webp\"}}],[42]]\r\n\r\n",
        );
        assert_eq!(events.len(), 3);
        assert_eq!(events[0], SseEvent::Heartbeat);
        assert_eq!(events[1], SseEvent::Heartbeat);
        assert!(matches!(events[2], SseEvent::Complete(_)));
    }

    #[test]
    fn sse_parser_rejects_oversized_line() {
        let mut p = SseParser::new();
        let big = vec![b'a'; SSE_LINE_CAP + 10];
        let events = p.feed(&big);
        assert!(events.iter().any(|e| matches!(e, SseEvent::Malformed(_))));
    }

    #[test]
    fn foreign_host_and_length_mismatch_are_rejected() {
        let base = Url::parse("https://zephyr0-moss-image-heretic-zerogpu.hf.space").unwrap();
        let bad = serde_json::json!([
            [{ "image": { "url": "https://evil.example.com/a.webp" } }],
            [123]
        ]);
        let err = parse_complete_payload(&base, &bad).unwrap_err();
        assert_eq!(err.kind, MossErrorKind::ForeignHost);

        let mismatch = serde_json::json!([
            [{ "path": "/tmp/a.webp" }],
            [123, 456]
        ]);
        let err2 = parse_complete_payload(&base, &mismatch).unwrap_err();
        assert_eq!(err2.kind, MossErrorKind::Malformed);
    }

    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> String {
        let mut buf = vec![0u8; 4096];
        let n = socket.read(&mut buf).await.unwrap_or(0);
        String::from_utf8_lossy(&buf[..n]).into_owned()
    }

    #[tokio::test]
    async fn mock_gradio_retries_429_streams_sse_and_downloads_with_auth() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_str = format!("http://{addr}");

        let server = tokio::spawn(async move {
            let mut post_count = 0;
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let req = read_http_request(&mut sock).await;
                assert!(
                    req.to_lowercase().contains("authorization: bearer hf_test_tok"),
                    "Missing bearer auth in request: {req}"
                );

                if req.starts_with("POST /gradio_api/call/generate ") {
                    post_count += 1;
                    if post_count == 1 {
                        let resp = "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbusy";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let body = r#"{"event_id":"ev123"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                } else if req.starts_with("GET /gradio_api/call/generate/ev123 ") {
                    let sse = "event: heartbeat\ndata: {}\n\nevent: complete\ndata: [[{\"path\":\"/tmp/out.webp\"}],[98765]]\n\n";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        sse.len(),
                        sse
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                } else if req.starts_with("GET /gradio_api/file=/tmp/out.webp ") {
                    let bytes = b"RIFFWEBPDATA";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/webp\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bytes.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.write_all(bytes).await;
                    break;
                }
            }
        });

        let client = MossClient::new(
            Url::parse(&base_str).unwrap(),
            Some(SecretToken::new("hf_test_tok".to_string())),
            Duration::from_secs(10),
            [Duration::from_millis(20), Duration::from_millis(20)],
        )
        .unwrap();

        let (_tx, rx) = watch::channel(false);
        let mut phases = Vec::new();
        let (items, reached) = client
            .generate(CALL_PATH, serde_json::json!({"data": []}), rx, |ev| phases.push(ev.phase))
            .await
            .unwrap();

        assert!(reached);
        assert!(phases.contains(&"retrying".to_string()));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].0, b"RIFFWEBPDATA");
        assert_eq!(items[0].1, "image/webp");
        assert_eq!(items[0].2, 98765);

        let _ = server.await;
    }

    #[tokio::test]
    async fn mock_gradio_rejects_redirect_and_supports_cancel() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_str = format!("http://{addr}");

        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let _ = read_http_request(&mut sock).await;
                let body = r#"{"event_id":"ev_cancel"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
            if let Ok((mut sock, _)) = listener.accept().await {
                let _ = read_http_request(&mut sock).await;
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n: wait\n").await;
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });

        let client = MossClient::new(
            Url::parse(&base_str).unwrap(),
            Some(SecretToken::new("hf_test_tok".to_string())),
            Duration::from_secs(10),
            [Duration::from_millis(10), Duration::from_millis(10)],
        )
        .unwrap();

        let (tx, rx) = watch::channel(false);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            let _ = tx.send(true);
        });

        let err = client
            .generate(CALL_PATH, serde_json::json!({"data": []}), rx, |_| {})
            .await
            .unwrap_err();
        assert_eq!(err.kind, MossErrorKind::Cancelled);
    }
}
