//! Transport for an app-owned Colab runtime.
//!
//! REST calls go through the runtime proxy with the short-lived proxy token in
//! the `X-Colab-Runtime-Proxy-Token` header. Code execution uses the kernel
//! WebSocket channel. Errors never carry the token, headers or outputs.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::time::{sleep, Instant};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request as WsRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{client_async, connect_async, MaybeTlsStream, WebSocketStream};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroize;

/// Header Google's runtime proxy expects on every request, HTTP and WebSocket.
pub const PROXY_HEADER: &str = "X-Colab-Runtime-Proxy-Token";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const FIRST_MESSAGE_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_INTERVAL: Duration = Duration::from_millis(250);

type Channel = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Runtime connection info from the Colab API. The token is zeroized on drop
/// and is deliberately excluded from `Debug` and `Serialize`.
pub struct RuntimeConnection {
    pub url: String,
    pub proxy_token: String,
    pub expires_at_ms: i64,
}

impl Clone for RuntimeConnection {
    fn clone(&self) -> Self {
        Self {
            url: self.url.clone(),
            proxy_token: self.proxy_token.clone(),
            expires_at_ms: self.expires_at_ms,
        }
    }
}

impl Drop for RuntimeConnection {
    fn drop(&mut self) {
        self.proxy_token.zeroize();
    }
}

/// A proxy URL this close to expiry must be refreshed before a long request.
const EXPIRY_WINDOW_MS: i64 = 120_000;

impl RuntimeConnection {
    /// True when the proxy URL expires within two minutes, so the caller must
    /// fetch a fresh connection before the next long request. An unset (0)
    /// expiry counts as near expiry.
    pub fn is_near_expiry(&self) -> bool {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as i64)
            .unwrap_or(0);
        self.expires_at_ms.saturating_sub(now_ms) <= EXPIRY_WINDOW_MS
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: String,
    pub stderr: String,
    pub result_json: Option<String>,
    pub error: Option<String>,
}

impl Default for ExecOutput {
    fn default() -> Self {
        Self {
            stdout: String::new(),
            stderr: String::new(),
            result_json: None,
            error: None,
        }
    }
}

/// Safe, short failure. Messages never contain the token, request headers or
/// cell code, and never include a URL that could carry one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KernelError {
    /// Stage name only: connect, handshake, first message, idle, kernel, health.
    Timeout(String),
    Auth(String),
    Connection(String),
    Protocol(String),
    Remote(String),
}

impl std::fmt::Display for KernelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KernelError::Timeout(stage) => write!(f, "colab runtime timed out during {stage}"),
            KernelError::Auth(msg) => write!(f, "colab runtime auth: {msg}"),
            KernelError::Connection(msg) => write!(f, "colab runtime connection: {msg}"),
            KernelError::Protocol(msg) => write!(f, "colab runtime protocol: {msg}"),
            KernelError::Remote(msg) => write!(f, "colab runtime error: {msg}"),
        }
    }
}

impl std::error::Error for KernelError {}

/// Cheap health probe with a short timeout. 404 means the token is missing or
/// expired, so it is reported as an auth failure.
pub async fn health(
    conn: &RuntimeConnection,
    client: &reqwest::Client,
) -> Result<(), KernelError> {
    let url = url_segments(conn, &["api", "status"])?;
    let resp = client
        .get(url)
        .header(PROXY_HEADER, proxy_header(conn)?)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| transport("health", e))?;
    check_status(resp.status().as_u16(), "health")
}

/// Make sure `kernel_id` names a live kernel, creating one when needed. A
/// newly created kernel may report `starting`; execution wakes it up. Polling
/// is bounded by `timeout`.
pub async fn ensure_kernel(
    conn: &RuntimeConnection,
    client: &reqwest::Client,
    kernel_id: &mut Option<String>,
    timeout: Duration,
) -> Result<(), KernelError> {
    let deadline = Instant::now() + timeout;

    if let Some(id) = kernel_id.clone() {
        if let Some(state) = kernel_state(conn, client, &id, deadline).await? {
            if state != "dead" {
                return wait_ready(conn, client, &id, deadline).await;
            }
        }
    }

    let id = create_kernel(conn, client, deadline).await?;
    *kernel_id = Some(id.clone());
    wait_ready(conn, client, &id, deadline).await
}

/// Execute `code` on the kernel and collect output until the matching idle
/// status. Stages are named so a stalled probe is diagnosable.
pub async fn execute(
    conn: &RuntimeConnection,
    _client: &reqwest::Client,
    kernel_id: &str,
    session_id: &str,
    code: &str,
    timeout: Duration,
) -> Result<ExecOutput, KernelError> {
    let deadline = Instant::now() + timeout;
    let url = channel_url(conn, kernel_id, session_id)?;

    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| KernelError::Protocol("kernel channel url".into()))?;
    request
        .headers_mut()
        .insert(PROXY_HEADER, proxy_header(conn)?);

    let mut ws = open_channel(request, url.scheme(), deadline).await?;

    let msg_id = Uuid::new_v4().to_string();
    let payload = json!({
        "header": {
            "msg_id": msg_id.clone(),
            "username": "user",
            "session": session_id,
            "date": iso8601_now(),
            "msg_type": "execute_request",
            "version": "5.3"
        },
        "parent_header": {},
        "metadata": {},
        "content": {
            "code": code,
            "silent": false,
            "store_history": false,
            "allow_stdin": false,
            "stop_on_error": true
        }
    });

    ws.send(Message::text(payload.to_string()))
        .await
        .map_err(|_| KernelError::Connection("kernel channel send".into()))?;

    let mut out = ExecOutput::default();
    let mut first = true;

    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(KernelError::Timeout(wait_stage(first).into()));
        }
        let wait = if first {
            remaining.min(FIRST_MESSAGE_TIMEOUT)
        } else {
            remaining
        };

        let message = match tokio::time::timeout(wait, ws.next()).await {
            Err(_) => return Err(KernelError::Timeout(wait_stage(first).into())),
            Ok(None) => return Err(KernelError::Connection("kernel channel closed".into())),
            Ok(Some(Err(_))) => {
                return Err(KernelError::Connection("kernel channel failed".into()))
            }
            Ok(Some(Ok(message))) => message,
        };
        first = false;

        let text = match message {
            Message::Text(text) => text.as_str().to_string(),
            Message::Binary(bytes) => match String::from_utf8(bytes.to_vec()) {
                Ok(text) => text,
                Err(_) => continue,
            },
            Message::Close(_) => {
                return Err(KernelError::Connection("kernel channel closed".into()))
            }
            _ => continue,
        };

        let value: Value = serde_json::from_str(&text)
            .map_err(|_| KernelError::Protocol("kernel message".into()))?;
        let msg_type = value["header"]["msg_type"].as_str().unwrap_or("");
        let parent = value["parent_header"]["msg_id"].as_str().unwrap_or("");
        let content = &value["content"];
        let state = content["execution_state"].as_str().unwrap_or("");

        // A restart or death can arrive on a fresh parent; the channel will
        // never report idle for this request.
        if msg_type == "status" {
            if state == "restarting" {
                return Err(KernelError::Remote("kernel restarted".into()));
            }
            if state == "dead" {
                return Err(KernelError::Remote("kernel is dead".into()));
            }
        }
        // Only this request's messages count. Kernel-level status with no parent
        // or another request's idle must not end this wait.
        if parent != msg_id.as_str() {
            continue;
        }

        match msg_type {
            "stream" => {
                let text = content["text"].as_str().unwrap_or("");
                if content["name"].as_str() == Some("stderr") {
                    out.stderr.push_str(text);
                } else {
                    out.stdout.push_str(text);
                }
            }
            "execute_result" => {
                if let Some(text) = content["data"]["text/plain"].as_str() {
                    out.result_json = Some(text.to_string());
                }
            }
            "error" => {
                if out.error.is_none() {
                    out.error = Some(error_text(content));
                }
            }
            "execute_reply" => {
                if content["status"].as_str() == Some("error") && out.error.is_none() {
                    out.error = Some(error_text(content));
                }
            }
            "status" => {
                if state == "idle" {
                    return Ok(out);
                }
            }
            _ => {}
        }
    }
}

/// Write a text file through the Jupyter contents API. The path has no leading
/// slash, for example `content/perchance/job.json`.
pub async fn put_text_file(
    conn: &RuntimeConnection,
    client: &reqwest::Client,
    path: &str,
    content: &str,
) -> Result<(), KernelError> {
    let parts = file_path_parts(path)?;
    let mut segments = vec!["api", "contents"];
    segments.extend(parts.iter().copied());
    let url = url_segments(conn, &segments)?;

    let body = json!({
        "content": content,
        "format": "text",
        "type": "file"
    })
    .to_string();

    let resp = client
        .put(url)
        .header(PROXY_HEADER, proxy_header(conn)?)
        .header("Content-Type", "application/json")
        .body(body)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| transport("contents write", e))?;
    check_status(resp.status().as_u16(), "contents write")
}

/// Read a file through the runtime files endpoint, aborting once the download
/// would exceed `max_bytes`.
pub async fn get_file(
    conn: &RuntimeConnection,
    client: &reqwest::Client,
    path: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, KernelError> {
    let parts = file_path_parts(path)?;
    let mut segments = vec!["files"];
    segments.extend(parts.iter().copied());
    let url = url_segments(conn, &segments)?;

    let resp = client
        .get(url)
        .header(PROXY_HEADER, proxy_header(conn)?)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| transport("file read", e))?;
    let status = resp.status().as_u16();
    // A missing file is not a rejected proxy token, so report it distinctly.
    if status == 404 {
        return Err(KernelError::Remote("file_missing".into()));
    }
    check_status(status, "file read")?;

    if let Some(length) = resp.content_length() {
        if length > max_bytes as u64 {
            return Err(KernelError::Protocol("file exceeds size cap".into()));
        }
    }

    let mut stream = resp.bytes_stream();
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| KernelError::Connection("file read interrupted".into()))?;
        if body.len() + chunk.len() > max_bytes {
            return Err(KernelError::Protocol("file exceeds size cap".into()));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn wait_stage(first: bool) -> &'static str {
    if first {
        "first message"
    } else {
        "idle"
    }
}

fn error_text(content: &Value) -> String {
    let ename = content["ename"].as_str().unwrap_or("error");
    let evalue = content["evalue"].as_str().unwrap_or("");
    clip(format!("{ename}: {evalue}"), 2000)
}

fn clip(mut text: String, max_chars: usize) -> String {
    if text.chars().count() > max_chars {
        text = text.chars().take(max_chars).collect();
    }
    text
}

fn transport(stage: &str, error: reqwest::Error) -> KernelError {
    if error.is_timeout() {
        return KernelError::Timeout(stage.to_string());
    }
    let reason = if error.is_connect() {
        "connect failed"
    } else {
        "request failed"
    };
    KernelError::Connection(format!("{stage}: {reason}"))
}

fn check_status(code: u16, what: &str) -> Result<(), KernelError> {
    if (200..300).contains(&code) {
        return Ok(());
    }
    Err(http_error(what, code))
}

fn http_error(what: &str, code: u16) -> KernelError {
    match code {
        401 | 403 | 404 => KernelError::Auth(format!("{what}: runtime rejected the proxy token")),
        500..=599 => KernelError::Remote(format!("{what}: runtime error {code}")),
        _ => KernelError::Connection(format!("{what}: http {code}")),
    }
}

fn proxy_header(conn: &RuntimeConnection) -> Result<HeaderValue, KernelError> {
    HeaderValue::from_str(&conn.proxy_token)
        .map_err(|_| KernelError::Auth("proxy token format".into()))
}

fn base_url(conn: &RuntimeConnection) -> Result<Url, KernelError> {
    Url::parse(&conn.url).map_err(|_| KernelError::Protocol("runtime url".into()))
}

fn url_segments(conn: &RuntimeConnection, segments: &[&str]) -> Result<Url, KernelError> {
    let mut url = base_url(conn)?;
    {
        let mut path = url
            .path_segments_mut()
            .map_err(|_| KernelError::Protocol("runtime url".into()))?;
        path.pop_if_empty();
        for segment in segments {
            path.push(segment);
        }
    }
    Ok(url)
}

fn file_path_parts(path: &str) -> Result<Vec<&str>, KernelError> {
    let trimmed = path.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(KernelError::Protocol("file path".into()));
    }
    let mut parts = Vec::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(KernelError::Protocol("file path".into()));
        }
        parts.push(part);
    }
    Ok(parts)
}

fn channel_url(
    conn: &RuntimeConnection,
    kernel_id: &str,
    session_id: &str,
) -> Result<Url, KernelError> {
    let mut url = base_url(conn)?;
    let scheme = match url.scheme() {
        "http" => "ws",
        "https" => "wss",
        _ => return Err(KernelError::Protocol("runtime url".into())),
    };
    url.set_scheme(scheme)
        .map_err(|_| KernelError::Protocol("runtime url".into()))?;
    {
        let mut path = url
            .path_segments_mut()
            .map_err(|_| KernelError::Protocol("runtime url".into()))?;
        path.pop_if_empty();
        path.push("api");
        path.push("kernels");
        path.push(kernel_id);
        path.push("channels");
    }
    url.query_pairs_mut().append_pair("session", session_id);
    Ok(url)
}

fn remaining_budget(deadline: Instant) -> Duration {
    deadline
        .saturating_duration_since(Instant::now())
        .min(CONNECT_TIMEOUT)
        .max(Duration::from_millis(1))
}

async fn open_channel(
    request: WsRequest,
    scheme: &str,
    deadline: Instant,
) -> Result<Channel, KernelError> {
    if scheme == "ws" {
        let uri = request.uri().clone();
        let host = uri
            .host()
            .ok_or_else(|| KernelError::Protocol("kernel channel url".into()))?
            .to_string();
        let port = uri.port_u16().unwrap_or(80);

        let tcp = tokio::time::timeout(remaining_budget(deadline), TcpStream::connect((host.as_str(), port)))
            .await
            .map_err(|_| KernelError::Timeout("connect".into()))?
            .map_err(|_| KernelError::Connection("kernel channel: connect failed".into()))?;

        let (ws, _) = tokio::time::timeout(
            remaining_budget(deadline),
            client_async(request, MaybeTlsStream::Plain(tcp)),
        )
        .await
        .map_err(|_| KernelError::Timeout("handshake".into()))?
        .map_err(ws_error)?;
        Ok(ws)
    } else {
        let (ws, _) = tokio::time::timeout(remaining_budget(deadline), connect_async(request))
            .await
            .map_err(|_| KernelError::Timeout("connect".into()))?
            .map_err(ws_error)?;
        Ok(ws)
    }
}

fn ws_error(error: WsError) -> KernelError {
    if let WsError::Http(response) = &error {
        return http_error("kernel channel", response.status().as_u16());
    }
    KernelError::Connection("kernel channel: connect failed".into())
}

async fn kernel_state(
    conn: &RuntimeConnection,
    client: &reqwest::Client,
    kernel_id: &str,
    deadline: Instant,
) -> Result<Option<String>, KernelError> {
    if deadline.saturating_duration_since(Instant::now()).is_zero() {
        return Err(KernelError::Timeout("kernel".into()));
    }
    let url = url_segments(conn, &["api", "kernels", kernel_id])?;
    let resp = client
        .get(url)
        .header(PROXY_HEADER, proxy_header(conn)?)
        .timeout(remaining_budget(deadline))
        .send()
        .await
        .map_err(|e| transport("kernel", e))?;

    match resp.status().as_u16() {
        200 => {
            let value: Value = resp
                .text()
                .await
                .map_err(|_| KernelError::Protocol("kernel: response body".into()))
                .and_then(|text| {
                    serde_json::from_str(&text)
                        .map_err(|_| KernelError::Protocol("kernel: response json".into()))
                })?;
            let state = value["execution_state"].as_str().unwrap_or("");
            if state.is_empty() {
                Err(KernelError::Protocol("kernel: state missing".into()))
            } else {
                Ok(Some(state.to_string()))
            }
        }
        404 => Ok(None),
        code => Err(http_error("kernel", code)),
    }
}

async fn create_kernel(
    conn: &RuntimeConnection,
    client: &reqwest::Client,
    deadline: Instant,
) -> Result<String, KernelError> {
    let url = url_segments(conn, &["api", "kernels"])?;
    let resp = client
        .post(url)
        .header(PROXY_HEADER, proxy_header(conn)?)
        .header("Content-Type", "application/json")
        .body(r#"{"name":"python3"}"#)
        .timeout(remaining_budget(deadline))
        .send()
        .await
        .map_err(|e| transport("kernel create", e))?;
    check_status(resp.status().as_u16(), "kernel create")?;

    let value: Value = resp
        .text()
        .await
        .map_err(|_| KernelError::Protocol("kernel create: response body".into()))
        .and_then(|text| {
            serde_json::from_str(&text)
                .map_err(|_| KernelError::Protocol("kernel create: response json".into()))
        })?;
    value["id"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| KernelError::Protocol("kernel create: id missing".into()))
}

async fn wait_ready(
    conn: &RuntimeConnection,
    client: &reqwest::Client,
    kernel_id: &str,
    deadline: Instant,
) -> Result<(), KernelError> {
    loop {
        if let Some(state) = kernel_state(conn, client, kernel_id, deadline).await? {
            if state == "idle" || state == "starting" {
                return Ok(());
            }
            if state == "dead" {
                return Err(KernelError::Remote("kernel is dead".into()));
            }
        }
        if Instant::now() >= deadline {
            return Err(KernelError::Timeout("kernel ready".into()));
        }
        sleep(POLL_INTERVAL).await;
    }
}

fn iso8601_now() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = seconds.div_euclid(86_400);
    let rest = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        (rest % 3600) / 60,
        rest % 60
    )
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_hdr_async;
    use tokio_tungstenite::tungstenite::handshake::server::{
        ErrorResponse, Request as ServerRequest, Response as ServerResponse,
    };
    use tokio_tungstenite::tungstenite::http::StatusCode;

    fn run<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(future)
    }

    fn connection(base: &str, token: &str) -> RuntimeConnection {
        RuntimeConnection {
            url: base.to_string(),
            proxy_token: token.to_string(),
            expires_at_ms: 0,
        }
    }

    // ---- REST mock ------------------------------------------------------

    struct Rule {
        method: &'static str,
        path: &'static str,
        status: u16,
        body: String,
    }

    struct MockHttp {
        base: String,
        log: Arc<Mutex<Vec<(String, String)>>>,
    }

    async fn read_http(socket: &mut tokio::net::TcpStream) -> std::io::Result<(String, Vec<u8>)> {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                break position;
            }
            let read = socket.read(&mut chunk).await?;
            if read == 0 {
                return Ok((String::new(), Vec::new()));
            }
            buffer.extend_from_slice(&chunk[..read]);
        };

        let head = String::from_utf8_lossy(&buffer[..head_end]).to_string();
        let length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.trim().eq_ignore_ascii_case("content-length") {
                    value.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);

        let mut body = buffer[head_end + 4..].to_vec();
        while body.len() < length {
            let read = socket.read(&mut chunk).await?;
            if read == 0 {
                break;
            }
            body.extend_from_slice(&chunk[..read]);
        }
        body.truncate(length);
        Ok((head, body))
    }

    async fn mock_http(rules: Vec<Rule>) -> MockHttp {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let log = Arc::new(Mutex::new(Vec::new()));
        let log_task = log.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let (head, body) = match read_http(&mut socket).await {
                    Ok(parts) => parts,
                    Err(_) => continue,
                };
                if head.is_empty() {
                    continue;
                }
                let request_line = head.lines().next().unwrap_or("").to_string();
                let mut parts = request_line.split(' ');
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");
                log_task
                    .lock()
                    .expect("log")
                    .push((head.clone(), String::from_utf8_lossy(&body).to_string()));

                let rule = rules
                    .iter()
                    .find(|rule| rule.method == method && rule.path == path);
                let (status, body) = match rule {
                    Some(rule) => (rule.status, rule.body.clone()),
                    None => (404, String::from("{}")),
                };
                let response = format!(
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        MockHttp { base, log }
    }

    // ---- kernel channel mock --------------------------------------------

    struct MockWs {
        base: String,
        seen_token: Arc<AtomicBool>,
        request: Arc<Mutex<Option<Value>>>,
    }

    async fn mock_ws(token: &str, replies: Option<Vec<Value>>) -> MockWs {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let seen_token = Arc::new(AtomicBool::new(false));
        let request = Arc::new(Mutex::new(None));
        let seen_task = seen_token.clone();
        let request_task = request.clone();
        let expected = token.to_string();

        tokio::spawn(async move {
            let Ok((socket, _)) = listener.accept().await else {
                return;
            };
            let handshake = accept_hdr_async(
                socket,
                move |req: &ServerRequest, response: ServerResponse| {
                    let got = req
                        .headers()
                        .get(PROXY_HEADER)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or("");
                    if got != expected {
                        let mut error = ErrorResponse::new(Some("proxy token".into()));
                        *error.status_mut() = StatusCode::UNAUTHORIZED;
                        return Err(error);
                    }
                    seen_task.store(true, Ordering::SeqCst);
                    Ok(response)
                },
            )
            .await;
            let Ok(mut ws) = handshake else {
                return;
            };

            while let Some(Ok(message)) = ws.next().await {
                match message {
                    Message::Text(text) => {
                        let value: Value =
                            serde_json::from_str(text.as_str()).unwrap_or(Value::Null);
                        *request_task.lock().expect("request") = Some(value.clone());
                        match replies.as_ref() {
                            Some(replies) => {
                                for reply in replies {
                                    let mut reply = reply.clone();
                                    // A fixture may set its own parent to model a
                                    // foreign or kernel-level message.
                                    if reply.get("parent_header").is_none() {
                                        reply["parent_header"] = json!({
                                            "msg_id": value["header"]["msg_id"].clone()
                                        });
                                    }
                                    let _ = ws.send(Message::text(reply.to_string())).await;
                                }
                            }
                            None => sleep(Duration::from_secs(20)).await,
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });

        MockWs {
            base,
            seen_token,
            request,
        }
    }

    fn idle() -> Value {
        json!({
            "channel": "iopub",
            "header": { "msg_type": "status" },
            "content": { "execution_state": "idle" }
        })
    }

    #[test]
    fn execute_collects_stdout_and_result() {
        run(async {
            let mock = mock_ws(
                "secret-token",
                Some(vec![
                    json!({
                        "channel": "iopub",
                        "header": { "msg_type": "stream" },
                        "content": { "name": "stdout", "text": "hello\n" }
                    }),
                    json!({
                        "channel": "iopub",
                        "header": { "msg_type": "execute_result" },
                        "content": { "data": { "text/plain": "42" } }
                    }),
                    json!({
                        "channel": "shell",
                        "header": { "msg_type": "execute_reply" },
                        "content": { "status": "ok" }
                    }),
                    idle(),
                ]),
            )
            .await;

            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();
            let out = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "print(1)",
                Duration::from_secs(5),
            )
            .await
            .expect("execute");

            assert_eq!(out.stdout, "hello\n");
            assert_eq!(out.result_json.as_deref(), Some("42"));
            assert!(out.error.is_none());
            assert!(mock.seen_token.load(Ordering::SeqCst));

            let sent = mock.request.lock().expect("request").clone().expect("message");
            assert_eq!(sent["header"]["msg_type"], "execute_request");
            assert_eq!(sent["header"]["session"], "session-1");
            assert_eq!(sent["content"]["allow_stdin"], false);
            assert_eq!(sent["content"]["store_history"], false);
            assert_eq!(sent["content"]["silent"], false);
        });
    }

    #[test]
    fn execute_maps_error_reply() {
        run(async {
            let mock = mock_ws(
                "secret-token",
                Some(vec![
                    json!({
                        "channel": "iopub",
                        "header": { "msg_type": "stream" },
                        "content": { "name": "stderr", "text": "boom\n" }
                    }),
                    json!({
                        "channel": "iopub",
                        "header": { "msg_type": "error" },
                        "content": { "ename": "ValueError", "evalue": "bad input", "traceback": [] }
                    }),
                    idle(),
                ]),
            )
            .await;

            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();
            let out = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "raise ValueError('bad input')",
                Duration::from_secs(5),
            )
            .await
            .expect("execute");

            assert_eq!(out.stderr, "boom\n");
            assert_eq!(out.error.as_deref(), Some("ValueError: bad input"));
        });
    }

    #[test]
    fn execute_maps_kernel_restart() {
        run(async {
            let mock = mock_ws(
                "secret-token",
                Some(vec![
                    json!({
                        "channel": "iopub",
                        "header": { "msg_type": "status" },
                        "content": { "execution_state": "restarting" }
                    }),
                    idle(),
                ]),
            )
            .await;

            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();
            let error = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "1",
                Duration::from_secs(5),
            )
            .await
            .expect_err("restart");

            assert_eq!(error, KernelError::Remote("kernel restarted".into()));
        });
    }

    #[test]
    fn execute_ignores_foreign_and_unparented_idle() {
        run(async {
            let mock = mock_ws(
                "secret-token",
                Some(vec![
                    json!({
                        "channel": "iopub",
                        "parent_header": { "msg_id": "another-request" },
                        "header": { "msg_type": "status" },
                        "content": { "execution_state": "idle" }
                    }),
                    json!({
                        "channel": "iopub",
                        "parent_header": {},
                        "header": { "msg_type": "status" },
                        "content": { "execution_state": "idle" }
                    }),
                    json!({
                        "channel": "iopub",
                        "header": { "msg_type": "stream" },
                        "content": { "name": "stdout", "text": "late\n" }
                    }),
                    idle(),
                ]),
            )
            .await;

            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();
            let out = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "print('late')",
                Duration::from_secs(5),
            )
            .await
            .expect("execute");

            assert_eq!(
                out.stdout, "late\n",
                "the wait must continue until the correct idle"
            );
        });
    }

    #[test]
    fn execute_times_out_waiting_for_first_message() {
        run(async {
            let mock = mock_ws("secret-token", None).await;
            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();
            let started = std::time::Instant::now();

            let error = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "1",
                Duration::from_millis(700),
            )
            .await
            .expect_err("timeout");

            assert_eq!(error, KernelError::Timeout("first message".into()));
            assert!(started.elapsed() < Duration::from_secs(5));
        });
    }

    #[test]
    fn execute_times_out_during_handshake() {
        run(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("addr");
            tokio::spawn(async move {
                if let Ok((_socket, _)) = listener.accept().await {
                    sleep(Duration::from_secs(10)).await;
                }
            });

            let conn = connection(&format!("http://{address}"), "secret-token");
            let client = reqwest::Client::new();
            let error = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "1",
                Duration::from_millis(500),
            )
            .await
            .expect_err("timeout");

            assert_eq!(error, KernelError::Timeout("handshake".into()));
        });
    }

    #[test]
    fn refused_connection_maps_to_connection() {
        let error = ws_error(WsError::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "refused",
        )));
        assert_eq!(
            error,
            KernelError::Connection("kernel channel: connect failed".into())
        );
    }

    #[test]
    fn execute_maps_closed_connection() {
        run(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("addr");
            tokio::spawn(async move {
                if let Ok((socket, _)) = listener.accept().await {
                    drop(socket);
                }
            });

            let conn = connection(&format!("http://{address}"), "secret-token");
            let client = reqwest::Client::new();
            let error = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "1",
                Duration::from_secs(3),
            )
            .await
            .expect_err("closed");

            assert!(matches!(error, KernelError::Connection(_)), "{error:?}");
        });
    }

    #[test]
    fn kernel_channel_requires_proxy_header() {
        run(async {
            let mock = mock_ws("secret-token", Some(vec![idle()])).await;
            let conn = connection(&mock.base, "");
            let client = reqwest::Client::new();

            let error = execute(
                &conn,
                &client,
                "kernel-1",
                "session-1",
                "1",
                Duration::from_secs(2),
            )
            .await
            .expect_err("rejected");

            assert!(matches!(error, KernelError::Auth(_)));
            assert!(!mock.seen_token.load(Ordering::SeqCst));
        });
    }

    #[test]
    fn get_file_enforces_size_cap() {
        run(async {
            let mock = mock_http(vec![Rule {
                method: "GET",
                path: "/files/content/model.bin",
                status: 200,
                body: String::from("0123456789"),
            }])
            .await;
            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();

            let error = get_file(&conn, &client, "content/model.bin", 4)
                .await
                .expect_err("cap");
            assert_eq!(error, KernelError::Protocol("file exceeds size cap".into()));

            let body = get_file(&conn, &client, "content/model.bin", 10)
                .await
                .expect("read");
            assert_eq!(body, b"0123456789");

            let log = mock.log.lock().expect("log");
            assert!(log[0]
                .0
                .to_ascii_lowercase()
                .contains("x-colab-runtime-proxy-token: secret-token"));
        });
    }

    #[test]
    fn get_file_missing_is_not_an_auth_failure() {
        run(async {
            let mock = mock_http(vec![Rule {
                method: "GET",
                path: "/files/content/missing.png",
                status: 404,
                body: String::from("{}"),
            }])
            .await;
            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();

            let error = get_file(&conn, &client, "content/missing.png", 1024)
                .await
                .expect_err("missing file");
            assert_eq!(error, KernelError::Remote("file_missing".into()));
            assert!(!matches!(error, KernelError::Auth(_)));
        });
    }

    #[test]
    fn put_text_file_sends_expected_json() {
        run(async {
            let mock = mock_http(vec![Rule {
                method: "PUT",
                path: "/api/contents/content/perchance/job.json",
                status: 201,
                body: String::from(r#"{"type":"file"}"#),
            }])
            .await;
            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();

            put_text_file(&conn, &client, "/content/perchance/job.json", r#"{"a":1}"#)
                .await
                .expect("write");

            let log = mock.log.lock().expect("log");
            let (head, body) = &log[0];
            assert!(head.starts_with("PUT /api/contents/content/perchance/job.json HTTP/1.1"));
            assert!(head.to_ascii_lowercase().contains("x-colab-runtime-proxy-token: secret-token"));
            assert!(head.to_ascii_lowercase().contains("content-type: application/json"));
            let value: Value = serde_json::from_str(body).expect("json");
            assert_eq!(
                value,
                json!({ "content": r#"{"a":1}"#, "format": "text", "type": "file" })
            );
        });
    }

    #[test]
    fn health_ok_and_missing_token() {
        run(async {
            let ok = mock_http(vec![Rule {
                method: "GET",
                path: "/api/status",
                status: 200,
                body: String::from("{}"),
            }])
            .await;
            let client = reqwest::Client::new();
            assert!(health(&connection(&ok.base, "secret-token"), &client)
                .await
                .is_ok());

            let missing = mock_http(vec![Rule {
                method: "GET",
                path: "/api/status",
                status: 404,
                body: String::from("{}"),
            }])
            .await;
            let error = health(&connection(&missing.base, "stale"), &client)
                .await
                .expect_err("auth");
            assert!(matches!(error, KernelError::Auth(_)));
        });
    }

    #[test]
    fn ensure_kernel_recreates_missing_kernel() {
        run(async {
            let mock = mock_http(vec![
                Rule {
                    method: "GET",
                    path: "/api/kernels/gone",
                    status: 404,
                    body: String::from("{}"),
                },
                Rule {
                    method: "POST",
                    path: "/api/kernels",
                    status: 201,
                    body: String::from(r#"{"id":"kernel-2","execution_state":"starting"}"#),
                },
                Rule {
                    method: "GET",
                    path: "/api/kernels/kernel-2",
                    status: 200,
                    body: String::from(r#"{"id":"kernel-2","execution_state":"idle"}"#),
                },
            ])
            .await;
            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();
            let mut kernel = Some(String::from("gone"));

            ensure_kernel(&conn, &client, &mut kernel, Duration::from_secs(3))
                .await
                .expect("ensure");
            assert_eq!(kernel.as_deref(), Some("kernel-2"));

            let log = mock.log.lock().expect("log");
            assert!(log
                .iter()
                .any(|(head, _)| head.starts_with("POST /api/kernels HTTP/1.1")));
        });
    }

    #[test]
    fn ensure_kernel_reuses_idle_kernel() {
        run(async {
            let mock = mock_http(vec![Rule {
                method: "GET",
                path: "/api/kernels/kernel-1",
                status: 200,
                body: String::from(r#"{"id":"kernel-1","execution_state":"idle"}"#),
            }])
            .await;
            let conn = connection(&mock.base, "secret-token");
            let client = reqwest::Client::new();
            let mut kernel = Some(String::from("kernel-1"));

            ensure_kernel(&conn, &client, &mut kernel, Duration::from_secs(2))
                .await
                .expect("ensure");
            assert_eq!(kernel.as_deref(), Some("kernel-1"));

            let log = mock.log.lock().expect("log");
            assert!(log.iter().all(|(head, _)| !head.starts_with("POST ")));
        });
    }

    #[test]
    fn near_expiry_flags_the_final_two_minutes() {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_millis() as i64;
        let mut conn = connection("http://127.0.0.1:1", "token");
        conn.expires_at_ms = now_ms + 120_000;
        assert!(conn.is_near_expiry());
        conn.expires_at_ms = now_ms + 130_000;
        assert!(!conn.is_near_expiry());
        conn.expires_at_ms = now_ms - 1;
        assert!(conn.is_near_expiry());
        conn.expires_at_ms = 0;
        assert!(conn.is_near_expiry(), "an unknown expiry must force a refresh");
    }

    #[test]
    fn iso8601_shape() {
        let stamp = iso8601_now();
        assert_eq!(stamp.len(), 20);
        assert!(stamp.ends_with('Z'));
        assert_eq!(&stamp[4..5], "-");
        assert_eq!(&stamp[10..11], "T");
    }
}
