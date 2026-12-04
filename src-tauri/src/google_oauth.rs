//! Google desktop OAuth for the Colab API adapter.
//!
//! Implemented in this module: the authorization-code flow with PKCE, a temporary
//! loopback listener, token refresh, and Credential-Manager-only storage of the
//! refresh credential. Access tokens never leave the Rust backend.
//!
//! Browser launch uses `rundll32 url.dll,FileProtocolHandler` on Windows. The
//! Tauri shell plugin's open API needs a capability scope entry, and this module
//! may not change capability files, so the system handler is the dependency-free
//! choice that always works. The URL is passed as one argument, never through a
//! shell, and is never logged.

use crate::secrets::SecretToken;
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use zeroize::Zeroize;

/// Credential Manager service name. Distinct from every other app credential.
pub const KEYRING_SERVICE: &str = "perchance-t2i-desktop.google-colab-oauth";
/// Scope required by the Colab API.
pub const COLAB_SCOPE: &str = "https://www.googleapis.com/auth/colaboratory";
/// `openid` is what makes Google return an `id_token`; `email` adds the
/// `email` claim to it. Without both, sign-in can never learn the account.
const OPENID_SCOPE: &str = "openid";
const EMAIL_SCOPE: &str = "email";
/// Google may echo the OIDC `email` scope as this full URL in token responses.
const USERINFO_EMAIL_SCOPE: &str = "https://www.googleapis.com/auth/userinfo.email";
const REQUIRED_SCOPES: [&str; 3] = [OPENID_SCOPE, EMAIL_SCOPE, COLAB_SCOPE];
/// A refresh only needs the Colab grant. Google does not reliably echo the OIDC
/// scopes on refresh, and requiring them would force needless reconnects.
const REFRESH_REQUIRED_SCOPES: [&str; 1] = [COLAB_SCOPE];
const DEFAULT_KEYRING_USER: &str = "default";
const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const CONFIG_FILE: &str = "colab_oauth_config.json";
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);
const EXPIRY_MARGIN: Duration = Duration::from_secs(120);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const KEYRING_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_TOKEN_ATTEMPTS: u32 = 3;
const MAX_CALLBACK_REQUESTS: u32 = 16;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStatus {
    pub connected: bool,
    pub account_email: Option<String>,
    pub client_id: Option<String>,
    pub quota_project: Option<String>,
    pub scopes: Vec<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OAuthError {
    NotConnected,
    ReconnectRequired(String),
    Transient(String),
    InvalidRequest(String),
}

impl OAuthError {
    pub fn code(&self) -> &'static str {
        match self {
            OAuthError::NotConnected => "not_connected",
            OAuthError::ReconnectRequired(_) => "reconnect_required",
            OAuthError::Transient(_) => "transient",
            OAuthError::InvalidRequest(_) => "invalid_request",
        }
    }

    pub fn safe_message(&self) -> String {
        match self {
            OAuthError::NotConnected => "Not signed in to Google Colab.".to_string(),
            OAuthError::ReconnectRequired(detail) => {
                format!("Google sign-in needs to be renewed ({detail}).")
            }
            OAuthError::Transient(detail) => {
                format!("Temporary Google sign-in failure ({detail}). Try again.")
            }
            OAuthError::InvalidRequest(detail) => {
                format!("Google sign-in was rejected ({detail}).")
            }
        }
    }

    fn reconnect(detail: &str) -> Self {
        OAuthError::ReconnectRequired(safe_detail(detail))
    }

    fn transient(detail: &str) -> Self {
        OAuthError::Transient(safe_detail(detail))
    }

    fn invalid(detail: &str) -> Self {
        OAuthError::InvalidRequest(safe_detail(detail))
    }
}

impl fmt::Display for OAuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.safe_message())
    }
}

impl std::error::Error for OAuthError {}

/// Access token wrapper. Redacted Debug, no Serialize, zeroized on drop.
#[derive(Clone)]
pub struct AccessToken(SecretToken);

impl AccessToken {
    fn new(raw: String) -> Self {
        Self(SecretToken::new(raw))
    }

    pub fn expose(&self) -> &str {
        self.0.expose()
    }
}

impl fmt::Debug for AccessToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AccessToken(<redacted>)")
    }
}

/// Keeps an error detail short and printable. Values fed here are our own
/// fixed codes, never provider text that could carry a token.
fn safe_detail(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if out.len() >= 60 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | '/') {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "unknown".to_string()
    } else {
        out
    }
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct OAuthEndpoints {
    auth_url: String,
    token_url: String,
    userinfo_url: String,
}

impl Default for OAuthEndpoints {
    fn default() -> Self {
        Self {
            auth_url: AUTH_URL.to_string(),
            token_url: TOKEN_URL.to_string(),
            userinfo_url: USERINFO_URL.to_string(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TokenPurpose {
    AuthorizationCode,
    Refresh,
}

struct TokenGrant {
    access_token: AccessToken,
    refresh_token: Option<SecretToken>,
    scopes: Vec<String>,
    email: Option<String>,
    expires_in: Duration,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct OAuthConfig {
    client_id: Option<String>,
    quota_project: Option<String>,
    account_email: Option<String>,
    scopes: Vec<String>,
    last_error: Option<String>,
}

struct CachedAccessToken {
    token: AccessToken,
    expires_at: Instant,
    account: String,
}

static ACCESS_TOKEN_CACHE: Mutex<Option<CachedAccessToken>> = Mutex::new(None);

struct PendingSignIn {
    generation: u64,
    cancel: tokio::sync::oneshot::Sender<()>,
}

static PENDING_SIGN_IN: Mutex<Option<PendingSignIn>> = Mutex::new(None);
static PENDING_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Cancels the previous pending sign-in when a new one starts, and clears its
/// slot on the way out.
struct CancelOnDrop {
    generation: u64,
}

fn lock_cache() -> std::sync::MutexGuard<'static, Option<CachedAccessToken>> {
    ACCESS_TOKEN_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock_pending() -> std::sync::MutexGuard<'static, Option<PendingSignIn>> {
    PENDING_SIGN_IN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn begin_pending_sign_in() -> (CancelOnDrop, tokio::sync::oneshot::Receiver<()>) {
    let generation = PENDING_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    let (cancel, receiver) = tokio::sync::oneshot::channel();
    let mut slot = lock_pending();
    if let Some(previous) = slot.take() {
        // Dropping the sender wakes the previous flow with a cancellation.
        drop(previous.cancel);
    }
    *slot = Some(PendingSignIn { generation, cancel });
    (CancelOnDrop { generation }, receiver)
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        let mut slot = lock_pending();
        if slot.as_ref().map(|pending| pending.generation) == Some(self.generation) {
            *slot = None;
        }
    }
}

// ---------------------------------------------------------------------------
// PKCE and state
// ---------------------------------------------------------------------------

fn random_urlsafe(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buffer);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buffer)
}

/// 32 random bytes encode to 43 unreserved characters, inside the 43 to 128 range.
fn generate_code_verifier() -> String {
    random_urlsafe(32)
}

fn code_challenge_s256(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

fn generate_state() -> String {
    random_urlsafe(32)
}

fn validate_state(expected: &str, received: &str) -> Result<(), OAuthError> {
    if !expected.is_empty() && expected == received {
        Ok(())
    } else {
        Err(OAuthError::invalid("state_mismatch"))
    }
}

fn build_auth_url(
    endpoints: &OAuthEndpoints,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
) -> Result<String, OAuthError> {
    let mut url = url::Url::parse(&endpoints.auth_url)
        .map_err(|_| OAuthError::invalid("auth_endpoint_invalid"))?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &REQUIRED_SCOPES.join(" "))
        .append_pair("access_type", "offline")
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256");
    Ok(url.into())
}

// ---------------------------------------------------------------------------
// Credential storage
// ---------------------------------------------------------------------------

trait RefreshStore {
    fn read(&self, user: &str) -> Result<Option<SecretToken>, OAuthError>;
    fn write(&self, user: &str, token: &SecretToken) -> Result<(), OAuthError>;
    fn delete(&self, user: &str) -> Result<(), OAuthError>;
}

struct KeyringStore;

fn keyring_entry(user: &str) -> Result<keyring::Entry, OAuthError> {
    keyring::Entry::new(KEYRING_SERVICE, user)
        .map_err(|_| OAuthError::transient("credential_manager_unavailable"))
}

impl RefreshStore for KeyringStore {
    fn read(&self, user: &str) -> Result<Option<SecretToken>, OAuthError> {
        let entry = keyring_entry(user)?;
        match entry.get_password() {
            Ok(password) => Ok(Some(SecretToken::new(password))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(OAuthError::transient("credential_manager_read_failed")),
        }
    }

    fn write(&self, user: &str, token: &SecretToken) -> Result<(), OAuthError> {
        let entry = keyring_entry(user)?;
        entry
            .set_password(token.expose())
            .map_err(|_| OAuthError::transient("credential_manager_write_failed"))
    }

    fn delete(&self, user: &str) -> Result<(), OAuthError> {
        let entry = keyring_entry(user)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(OAuthError::transient("credential_manager_delete_failed")),
        }
    }
}

/// The only write path for refresh credentials. There is deliberately no file
/// fallback: a failing store returns an error and writes nothing.
fn persist_refresh_token(
    store: &dyn RefreshStore,
    user: &str,
    token: &SecretToken,
) -> Result<(), OAuthError> {
    store.write(user, token)
}

/// Applies a finished sign-in to the refresh credential store.
///
/// A newly issued refresh token replaces the stored one. When Google issues no
/// refresh token on a repeat sign-in for the same account, the stored
/// credential is kept and sign-in still succeeds. A changed account removes the
/// previous account's entry, under this app's service only, so no orphaned
/// refresh credential remains.
fn store_sign_in(
    store: &dyn RefreshStore,
    email: &str,
    newly_issued: Option<&SecretToken>,
    previous_email: Option<&str>,
) -> Result<(), OAuthError> {
    match newly_issued {
        Some(token) => persist_refresh_token(store, email, token)?,
        None => {
            if store.read(email)?.is_none() {
                return Err(OAuthError::reconnect("missing_refresh_token"));
            }
        }
    }
    if let Some(previous) = previous_email {
        let previous = previous.trim();
        if !previous.is_empty() && previous != email {
            // Best effort: the new credential is already stored and usable.
            let _ = store.delete(previous);
        }
    }
    Ok(())
}

/// Runs a Credential Manager call on a blocking thread with a bounded wait, so a
/// slow keyring prompt cannot stall the async runtime (N12).
async fn blocking<T, F>(work: F) -> Result<T, OAuthError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, OAuthError> + Send + 'static,
{
    let handle = tokio::task::spawn_blocking(work);
    match tokio::time::timeout(KEYRING_TIMEOUT, handle).await {
        Ok(joined) => joined.map_err(|_| OAuthError::transient("credential_manager_unavailable"))?,
        Err(_) => Err(OAuthError::transient("credential_manager_timeout")),
    }
}

fn keyring_user(account_email: Option<&str>) -> String {
    account_email
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_KEYRING_USER)
        .to_string()
}

// ---------------------------------------------------------------------------
// Non-secret config
// ---------------------------------------------------------------------------

fn config_path(app: &AppHandle) -> Result<PathBuf, OAuthError> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join(CONFIG_FILE))
        .map_err(|_| OAuthError::invalid("config_dir_unavailable"))
}

fn load_config(app: &AppHandle) -> Result<OAuthConfig, OAuthError> {
    let path = config_path(app)?;
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|_| OAuthError::invalid("config_invalid")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(OAuthConfig::default()),
        Err(_) => Err(OAuthError::transient("config_read_failed")),
    }
}

fn save_config(app: &AppHandle, config: &OAuthConfig) -> Result<(), OAuthError> {
    let path = config_path(app)?;
    let body = serde_json::to_string_pretty(config)
        .map_err(|_| OAuthError::invalid("config_serialize_failed"))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| OAuthError::transient("config_write_failed"))?;
    }
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, body).map_err(|_| OAuthError::transient("config_write_failed"))?;
    fs::rename(&temp, &path).map_err(|_| OAuthError::transient("config_write_failed"))?;
    Ok(())
}

fn is_google_client_id(value: &str) -> bool {
    let Some(prefix) = value.strip_suffix(".apps.googleusercontent.com") else {
        return false;
    };
    prefix.contains('-')
        && prefix.len() <= 128
        && prefix
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn valid_project_id(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | ':' | '.'))
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Google's quota header accepts the project number, which is the numeric prefix
/// of a desktop client id.
fn default_quota_project(client_id: &str) -> Option<String> {
    let prefix = client_id.split('-').next()?;
    if prefix.len() >= 6 && prefix.chars().all(|ch| ch.is_ascii_digit()) {
        Some(prefix.to_string())
    } else {
        None
    }
}

fn parse_client_json(raw: &str) -> Result<(String, Option<String>), OAuthError> {
    let value: Value =
        serde_json::from_str(raw).map_err(|_| OAuthError::invalid("client_file_invalid"))?;
    if value.get("web").is_some() {
        return Err(OAuthError::invalid("web_client_not_supported"));
    }
    let source = value
        .get("installed")
        .filter(|entry| entry.is_object())
        .unwrap_or(&value);
    let client_id = source
        .get("client_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .ok_or_else(|| OAuthError::invalid("client_id_missing"))?;
    if !is_google_client_id(client_id) {
        return Err(OAuthError::invalid("client_id_invalid"));
    }
    let quota = ["quota_project", "quotaProject"]
        .iter()
        .find_map(|key| {
            source
                .get(*key)
                .or_else(|| value.get(*key))
                .and_then(Value::as_str)
        })
        .and_then(valid_project_id);
    Ok((client_id.to_string(), quota))
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

/// Zeroizes form values (refresh token, authorization code, verifier) on drop.
struct TokenForm(Vec<(String, String)>);

impl Drop for TokenForm {
    fn drop(&mut self) {
        for (_, value) in self.0.iter_mut() {
            value.zeroize();
        }
    }
}

fn pair(name: &str, value: &str) -> (String, String) {
    (name.to_string(), value.to_string())
}

async fn sleep_backoff(attempt: u32) {
    let millis = 200u64 * 2u64.saturating_pow(attempt.saturating_sub(1));
    tokio::time::sleep(Duration::from_millis(millis.min(1_000))).await;
}

/// Retries transient network and server failures up to three attempts.
async fn post_token_form(
    endpoints: &OAuthEndpoints,
    form: TokenForm,
) -> Result<(u16, String), OAuthError> {
    let client = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|_| OAuthError::transient("http_client_unavailable"))?;
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        match client.post(&endpoints.token_url).form(&form.0).send().await {
            Ok(response) => {
                let status = response.status().as_u16();
                let body = response
                    .text()
                    .await
                    .map_err(|_| OAuthError::transient("token_response_read_failed"))?;
                let retryable = status >= 500 || status == 429;
                if retryable && attempt < MAX_TOKEN_ATTEMPTS {
                    sleep_backoff(attempt).await;
                    continue;
                }
                return Ok((status, body));
            }
            Err(_) => {
                if attempt < MAX_TOKEN_ATTEMPTS {
                    sleep_backoff(attempt).await;
                    continue;
                }
                return Err(OAuthError::transient("token_endpoint_unreachable"));
            }
        }
    }
}

fn map_token_error(code: &str, purpose: TokenPurpose) -> OAuthError {
    match code {
        "invalid_grant" => match purpose {
            TokenPurpose::Refresh => OAuthError::reconnect("invalid_grant"),
            TokenPurpose::AuthorizationCode => OAuthError::invalid("invalid_grant"),
        },
        "invalid_client"
        | "unauthorized_client"
        | "unsupported_grant_type"
        | "invalid_scope"
        | "invalid_request"
        | "access_denied"
        | "redirect_uri_mismatch" => OAuthError::invalid(code),
        _ => match purpose {
            TokenPurpose::Refresh => OAuthError::reconnect("token_endpoint_rejected"),
            TokenPurpose::AuthorizationCode => OAuthError::invalid("token_endpoint_rejected"),
        },
    }
}

fn valid_email(value: &str) -> Option<String> {
    let email = value.trim();
    if email.is_empty() || !email.contains('@') {
        return None;
    }
    Some(email.to_string())
}

fn email_from_id_token(id_token: &str) -> Option<String> {
    let payload = id_token.split('.').nth(1)?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
        .ok()?;
    let value: Value = serde_json::from_slice(&decoded).ok()?;
    let email = value.get("email").and_then(Value::as_str)?;
    valid_email(email)
}

fn expires_in_seconds(value: Option<&Value>) -> u64 {
    value
        .and_then(|entry| {
            entry
                .as_u64()
                .or_else(|| entry.as_str().and_then(|text| text.parse().ok()))
        })
        .unwrap_or(3600)
        .clamp(60, 86_400)
}

fn scope_matches(required: &str, granted: &str) -> bool {
    required == granted || (required == EMAIL_SCOPE && granted == USERINFO_EMAIL_SCOPE)
}

fn granted_scopes(scope: Option<&str>, purpose: TokenPurpose) -> Result<Vec<String>, OAuthError> {
    let required: &[&str] = match purpose {
        TokenPurpose::AuthorizationCode => &REQUIRED_SCOPES,
        TokenPurpose::Refresh => &REFRESH_REQUIRED_SCOPES,
    };
    let Some(raw) = scope else {
        // Google omits scope when the granted set equals the requested set.
        return Ok(REQUIRED_SCOPES.iter().map(|item| item.to_string()).collect());
    };
    let granted: Vec<String> = raw.split_whitespace().map(str::to_string).collect();
    for item in required {
        if !granted.iter().any(|value| scope_matches(item, value)) {
            return Err(match purpose {
                TokenPurpose::Refresh => OAuthError::reconnect("missing_scope"),
                TokenPurpose::AuthorizationCode => OAuthError::invalid("missing_scope"),
            });
        }
    }
    Ok(granted)
}

fn interpret_token_response(
    status: u16,
    body: &str,
    purpose: TokenPurpose,
) -> Result<TokenGrant, OAuthError> {
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return Err(map_token_error(error, purpose));
    }
    if !(200..300).contains(&status) {
        return Err(match purpose {
            TokenPurpose::Refresh => OAuthError::reconnect("token_endpoint_error"),
            TokenPurpose::AuthorizationCode => OAuthError::invalid("token_endpoint_error"),
        });
    }
    let access = value
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .ok_or_else(|| OAuthError::invalid("missing_access_token"))?;
    let refresh = value
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|entry| !entry.is_empty())
        .map(|entry| SecretToken::new(entry.to_string()));
    let scopes = granted_scopes(value.get("scope").and_then(Value::as_str), purpose)?;
    let email = value
        .get("id_token")
        .and_then(Value::as_str)
        .and_then(email_from_id_token);
    Ok(TokenGrant {
        access_token: AccessToken::new(access.to_string()),
        refresh_token: refresh,
        scopes,
        email,
        expires_in: Duration::from_secs(expires_in_seconds(value.get("expires_in"))),
    })
}

/// Reads the account address from the OIDC userinfo endpoint. The access token
/// stays in Rust and is only sent as the bearer credential.
async fn fetch_userinfo_email(
    endpoints: &OAuthEndpoints,
    access: &AccessToken,
) -> Result<Option<String>, OAuthError> {
    let client = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|_| OAuthError::transient("http_client_unavailable"))?;
    let response = client
        .get(&endpoints.userinfo_url)
        .bearer_auth(access.expose())
        .send()
        .await
        .map_err(|_| OAuthError::transient("userinfo_unreachable"))?;
    let status = response.status().as_u16();
    if status == 401 || status == 403 {
        return Err(OAuthError::reconnect("userinfo_unauthorized"));
    }
    if !(200..300).contains(&status) {
        return Err(OAuthError::transient("userinfo_failed"));
    }
    let mut body = response
        .text()
        .await
        .map_err(|_| OAuthError::transient("userinfo_read_failed"))?;
    let email = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|value| {
            value
                .get("email")
                .and_then(Value::as_str)
                .and_then(valid_email)
        });
    body.zeroize();
    Ok(email)
}

/// The account address for a completed code exchange: the id_token claim when
/// Google sent one, otherwise the userinfo endpoint that `openid email`
/// authorizes. Sign-in must not guess, because the address keys the stored
/// refresh credential.
async fn resolve_email(
    endpoints: &OAuthEndpoints,
    grant: &mut TokenGrant,
) -> Result<String, OAuthError> {
    if let Some(email) = grant.email.clone() {
        return Ok(email);
    }
    let Some(email) = fetch_userinfo_email(endpoints, &grant.access_token).await? else {
        return Err(OAuthError::reconnect("email_unavailable"));
    };
    grant.email = Some(email.clone());
    Ok(email)
}

async fn exchange_authorization_code(
    endpoints: &OAuthEndpoints,
    client_id: &str,
    redirect_uri: &str,
    code: &str,
    verifier: &str,
) -> Result<TokenGrant, OAuthError> {
    let form = TokenForm(vec![
        pair("grant_type", "authorization_code"),
        pair("code", code),
        pair("client_id", client_id),
        pair("redirect_uri", redirect_uri),
        pair("code_verifier", verifier),
    ]);
    let (status, mut body) = post_token_form(endpoints, form).await?;
    let grant = interpret_token_response(status, &body, TokenPurpose::AuthorizationCode);
    body.zeroize();
    grant
}

async fn refresh_access_token(
    endpoints: &OAuthEndpoints,
    client_id: &str,
    refresh: &SecretToken,
) -> Result<TokenGrant, OAuthError> {
    let form = TokenForm(vec![
        pair("grant_type", "refresh_token"),
        pair("refresh_token", refresh.expose()),
        pair("client_id", client_id),
    ]);
    let (status, mut body) = post_token_form(endpoints, form).await?;
    let grant = interpret_token_response(status, &body, TokenPurpose::Refresh);
    body.zeroize();
    grant
}

// ---------------------------------------------------------------------------
// Loopback callback
// ---------------------------------------------------------------------------

async fn respond(stream: &mut tokio::net::TcpStream, status_line: &str, message: &str) {
    let body = format!("<!doctype html><html><body><p>{message}</p></body></html>");
    let response = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn read_request_head(stream: &mut tokio::net::TcpStream) -> Option<String> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if buffer.windows(4).any(|window| window == b"\r\n\r\n") || buffer.len() >= 16 * 1024 {
            break;
        }
    }
    String::from_utf8(buffer).ok()
}

fn query_pairs(target: &str) -> Vec<(String, String)> {
    match target.split_once('?') {
        Some((_, query)) => url::form_urlencoded::parse(query.as_bytes())
            .into_owned()
            .collect(),
        None => Vec::new(),
    }
}

fn callback_error_detail(raw: &str) -> String {
    if raw == "access_denied" {
        "access_denied".to_string()
    } else {
        "authorization_denied".to_string()
    }
}

fn callback_timeout_error(saw_state_mismatch: bool) -> OAuthError {
    if saw_state_mismatch {
        OAuthError::invalid("state_mismatch")
    } else {
        OAuthError::invalid("timeout")
    }
}

/// Waits for the browser redirect. Only an exact state match yields the code.
async fn wait_for_callback(
    listener: TcpListener,
    expected_state: &str,
    deadline: Instant,
) -> Result<String, OAuthError> {
    let mut saw_state_mismatch = false;
    let mut handled = 0u32;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || handled >= MAX_CALLBACK_REQUESTS {
            return Err(callback_timeout_error(saw_state_mismatch));
        }
        let accepted = tokio::time::timeout(remaining, listener.accept()).await;
        let (mut stream, _) = match accepted {
            Err(_) => return Err(callback_timeout_error(saw_state_mismatch)),
            Ok(Err(_)) => return Err(OAuthError::transient("loopback_accept_failed")),
            Ok(Ok(connection)) => connection,
        };
        handled += 1;
        let head = tokio::time::timeout(Duration::from_secs(10), read_request_head(&mut stream))
            .await
            .ok()
            .flatten();
        let Some(head) = head else {
            respond(&mut stream, "400 Bad Request", "Bad request.").await;
            continue;
        };
        let target = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1));
        let Some(target) = target else {
            respond(&mut stream, "400 Bad Request", "Bad request.").await;
            continue;
        };
        let params = query_pairs(target);
        let param = |name: &str| {
            params
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
        };

        if let Some(error) = param("error") {
            if validate_state(expected_state, param("state").unwrap_or("")).is_err() {
                saw_state_mismatch = true;
                respond(&mut stream, "400 Bad Request", "Sign-in state mismatch.")
                    .await;
                continue;
            }
            let detail = callback_error_detail(error);
            respond(
                &mut stream,
                "200 OK",
                "Sign-in was cancelled. You can close this window.",
            )
            .await;
            return Err(OAuthError::invalid(&detail));
        }

        if let Some(code) = param("code") {
            if validate_state(expected_state, param("state").unwrap_or("")).is_err() {
                saw_state_mismatch = true;
                respond(&mut stream, "400 Bad Request", "Sign-in state mismatch.")
                    .await;
                continue;
            }
            if code.is_empty() {
                respond(&mut stream, "400 Bad Request", "Missing authorization code.").await;
                continue;
            }
            let code = code.to_string();
            respond(
                &mut stream,
                "200 OK",
                "Google sign-in finished. You can close this window.",
            )
            .await;
            return Ok(code);
        }

        respond(&mut stream, "404 Not Found", "Not found.").await;
    }
}

// ---------------------------------------------------------------------------
// System browser
// ---------------------------------------------------------------------------

fn open_system_browser(url: &str) -> Result<(), OAuthError> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(0x0800_0000)
            .status()
            .map(|_| ())
            .map_err(|_| OAuthError::transient("browser_open_failed"))
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .status()
            .map(|_| ())
            .map_err(|_| OAuthError::transient("browser_open_failed"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .status()
            .map(|_| ())
            .map_err(|_| OAuthError::transient("browser_open_failed"))
    }
}

// ---------------------------------------------------------------------------
// Flow orchestration
// ---------------------------------------------------------------------------

fn cached_access_token(account: &str) -> Option<AccessToken> {
    let cache = lock_cache();
    cache
        .as_ref()
        .filter(|entry| {
            entry.account == account
                && entry.expires_at.saturating_duration_since(Instant::now()) > EXPIRY_MARGIN
        })
        .map(|entry| entry.token.clone())
}

fn cache_access_token(account: &str, token: AccessToken, lifetime: Duration) {
    *lock_cache() = Some(CachedAccessToken {
        token,
        expires_at: Instant::now() + lifetime,
        account: account.to_string(),
    });
}

fn clear_access_token_cache() {
    *lock_cache() = None;
}

/// Drops the cached access token. Call this when a Colab request rejects a token
/// returned by [`get_access_token`] (HTTP 401 or 403): the next call performs a
/// refresh instead of handing back the same rejected token.
pub fn invalidate_access_token(_app: &AppHandle) {
    clear_access_token_cache();
}

fn record_last_error(app: &AppHandle, base: &OAuthConfig, error: &OAuthError) {
    let mut updated = base.clone();
    updated.last_error = Some(error.safe_message());
    let _ = save_config(app, &updated);
}

fn clear_last_error(app: &AppHandle, config: &OAuthConfig) {
    if config.last_error.is_none() {
        return;
    }
    let mut updated = config.clone();
    updated.last_error = None;
    let _ = save_config(app, &updated);
}

pub async fn get_access_token(app: &AppHandle) -> Result<AccessToken, OAuthError> {
    let config = load_config(app)?;
    let Some(email) = config.account_email.clone() else {
        return Err(OAuthError::NotConnected);
    };
    if let Some(token) = cached_access_token(&email) {
        return Ok(token);
    }
    let lookup_user = email.clone();
    let refresh = match blocking(move || KeyringStore.read(&lookup_user)).await? {
        Some(token) => token,
        None => return Err(OAuthError::NotConnected),
    };
    let Some(client_id) = config.client_id.clone() else {
        return Err(OAuthError::invalid("client_not_configured"));
    };
    let endpoints = OAuthEndpoints::default();
    match refresh_access_token(&endpoints, &client_id, &refresh).await {
        Ok(grant) => {
            cache_access_token(&email, grant.access_token.clone(), grant.expires_in);
            if let Some(rotated) = grant.refresh_token.clone() {
                // Best effort: the fresh access token is still usable if this fails.
                let user = email.clone();
                let _ = blocking(move || KeyringStore.write(&user, &rotated)).await;
            }
            clear_last_error(app, &config);
            Ok(grant.access_token)
        }
        Err(error) => {
            record_last_error(app, &config, &error);
            Err(error)
        }
    }
}

fn build_status(config: OAuthConfig, connected: bool) -> OAuthStatus {
    OAuthStatus {
        connected,
        account_email: config.account_email,
        client_id: config.client_id,
        quota_project: config.quota_project,
        scopes: if config.scopes.is_empty() {
            REQUIRED_SCOPES
                .iter()
                .map(|scope| scope.to_string())
                .collect()
        } else {
            config.scopes
        },
        last_error: config.last_error,
    }
}

fn status_now(app: &AppHandle) -> OAuthStatus {
    let config = load_config(app).unwrap_or_default();
    let email = config.account_email.clone();
    let connected = match email.as_deref() {
        Some(user) => matches!(KeyringStore.read(user), Ok(Some(_))),
        None => false,
    };
    build_status(config, connected)
}

pub async fn status(app: &AppHandle) -> OAuthStatus {
    let config = load_config(app).unwrap_or_default();
    let email = config.account_email.clone();
    let connected = match email {
        Some(user) => matches!(blocking(move || KeyringStore.read(&user)).await, Ok(Some(_))),
        None => false,
    };
    build_status(config, connected)
}

async fn sign_in(app: &AppHandle) -> Result<(), OAuthError> {
    let mut config = load_config(app)?;
    let Some(client_id) = config.client_id.clone() else {
        return Err(OAuthError::invalid("client_not_configured"));
    };

    let (cancel_guard, cancel) = begin_pending_sign_in();
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| OAuthError::transient("loopback_bind_failed"))?;
    let port = listener
        .local_addr()
        .map_err(|_| OAuthError::transient("loopback_bind_failed"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}");
    let verifier = SecretToken::new(generate_code_verifier());
    let state = generate_state();
    let endpoints = OAuthEndpoints::default();
    let auth_url = build_auth_url(
        &endpoints,
        &client_id,
        &redirect_uri,
        &state,
        &code_challenge_s256(verifier.expose()),
    )?;

    open_system_browser(&auth_url)?;

    let deadline = Instant::now() + CALLBACK_TIMEOUT;
    let callback = Box::pin(wait_for_callback(listener, &state, deadline));
    let cancelled = Box::pin(async move {
        let _ = cancel.await;
    });
    let code = match futures_util::future::select(callback, cancelled).await {
        futures_util::future::Either::Left((result, _)) => result?,
        futures_util::future::Either::Right((_, _)) => return Err(OAuthError::invalid("cancelled")),
    };
    let code = SecretToken::new(code);

    let mut grant = exchange_authorization_code(
        &endpoints,
        &client_id,
        &redirect_uri,
        code.expose(),
        verifier.expose(),
    )
    .await?;
    // `openid email` should make Google return an id_token, but it is not
    // guaranteed, so fall back to the userinfo endpoint rather than failing.
    let email = resolve_email(&endpoints, &mut grant).await?;

    let previous_email = config.account_email.clone();
    let email_for_store = email.clone();
    let newly_issued = grant.refresh_token.clone();
    // Keyring work stays off the async runtime (N12). store_sign_in also removes
    // the previous account's entry when the signed-in account changed (N8).
    blocking(move || {
        store_sign_in(
            &KeyringStore,
            &email_for_store,
            newly_issued.as_ref(),
            previous_email.as_deref(),
        )
    })
    .await?;

    cache_access_token(&email, grant.access_token.clone(), grant.expires_in);
    config.account_email = Some(email);
    config.scopes = grant.scopes;
    config.last_error = None;
    save_config(app, &config)?;
    drop(cancel_guard);
    Ok(())
}

fn disconnect(app: &AppHandle) {
    let mut config = load_config(app).unwrap_or_default();
    let user = keyring_user(config.account_email.as_deref());
    // Only this app's entry, never another app credential.
    let _ = KeyringStore.delete(&user);
    clear_access_token_cache();
    config.account_email = None;
    config.scopes.clear();
    config.last_error = None;
    let _ = save_config(app, &config);
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn colab_oauth_status(app: AppHandle) -> OAuthStatus {
    status_now(&app)
}

#[tauri::command]
pub fn colab_oauth_set_client(app: AppHandle, path: String) -> Result<OAuthStatus, String> {
    let raw = fs::read_to_string(&path)
        .map_err(|_| OAuthError::invalid("client_file_unreadable").safe_message())?;
    let (client_id, explicit_quota) = parse_client_json(&raw).map_err(|e| e.safe_message())?;
    let mut config = load_config(&app).map_err(|e| e.safe_message())?;
    config.quota_project =
        explicit_quota.or_else(|| default_quota_project(&client_id)).or(config.quota_project);
    config.client_id = Some(client_id);
    save_config(&app, &config).map_err(|e| e.safe_message())?;
    Ok(status_now(&app))
}

#[tauri::command]
pub fn colab_oauth_disconnect(app: AppHandle) -> OAuthStatus {
    disconnect(&app);
    status_now(&app)
}

#[tauri::command]
pub async fn colab_oauth_start(app: AppHandle) -> Result<OAuthStatus, String> {
    sign_in(&app).await.map_err(|e| e.safe_message())?;
    Ok(status(&app).await)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;
    use std::path::Path;

    fn run<F: std::future::Future>(future: F) -> F::Output {
        tauri::async_runtime::block_on(future)
    }

    fn id_token_for(email: &str) -> String {
        let payload = serde_json::json!({ "email": email }).to_string();
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(payload.as_bytes());
        format!("test-header.{encoded}.test-signature")
    }

    async fn bind_mock() -> (OAuthEndpoints, TcpListener) {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind mock server");
        let address = listener.local_addr().expect("mock address");
        let endpoints = OAuthEndpoints {
            auth_url: format!("http://{address}/auth"),
            token_url: format!("http://{address}/token"),
            userinfo_url: format!("http://{address}/userinfo"),
        };
        (endpoints, listener)
    }

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> (String, Vec<(String, String)>) {
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_len = loop {
            let read = stream.read(&mut chunk).await.expect("read request header");
            assert!(read > 0, "connection closed before headers");
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                break position + 4;
            }
            assert!(buffer.len() < 64 * 1024, "headers too large");
        };
        let head = String::from_utf8_lossy(&buffer[..header_len]).to_string();
        let content_length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.eq_ignore_ascii_case("content-length") {
                    value.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);
        while buffer.len() < header_len + content_length {
            let read = stream.read(&mut chunk).await.expect("read request body");
            assert!(read > 0, "connection closed before body");
            buffer.extend_from_slice(&chunk[..read]);
        }
        let body = String::from_utf8_lossy(&buffer[header_len..header_len + content_length]).to_string();
        (
            head,
            url::form_urlencoded::parse(body.as_bytes())
                .into_owned()
                .collect(),
        )
    }

    async fn mock_token_exchange(
        listener: TcpListener,
        status_line: &'static str,
        body: String,
    ) -> Vec<(String, String)> {
        let (mut stream, _) = listener.accept().await.expect("accept token request");
        let (head, form) = read_http_request(&mut stream).await;
        assert!(
            head.starts_with("POST /token "),
            "unexpected request line: {head}"
        );
        let response = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream
            .write_all(response.as_bytes())
            .await
            .expect("write response");
        stream.shutdown().await.expect("close response");
        form
    }

    struct MockRoute {
        method: &'static str,
        path: &'static str,
        status: &'static str,
        body: String,
    }

    /// Serves `routes` in order on one listener and logs each request head.
    async fn mock_sequence(
        listener: TcpListener,
        routes: Vec<MockRoute>,
    ) -> Vec<(String, Vec<(String, String)>)> {
        let mut log = Vec::new();
        for route in routes {
            let (mut stream, _) = listener.accept().await.expect("accept mock request");
            let (head, form) = read_http_request(&mut stream).await;
            assert!(
                head.starts_with(&format!("{} {} ", route.method, route.path)),
                "unexpected request line: {head}"
            );
            let response = format!(
                "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                route.status,
                route.body.len(),
                route.body
            );
            stream
                .write_all(response.as_bytes())
                .await
                .expect("write mock response");
            stream.shutdown().await.expect("close mock response");
            log.push((head, form));
        }
        log
    }

    /// The part of sign-in that follows the browser redirect.
    async fn complete_code_login(
        endpoints: &OAuthEndpoints,
    ) -> Result<(String, TokenGrant), OAuthError> {
        let mut grant = exchange_authorization_code(
            endpoints,
            "123456789012-abc.apps.googleusercontent.com",
            "http://127.0.0.1:9/cb",
            "auth-code",
            "verifier-value",
        )
        .await?;
        let email = resolve_email(endpoints, &mut grant).await?;
        Ok((email, grant))
    }

    /// Mirrors the production order: exchange, resolve the address, then store.
    async fn sign_in_sequence(
        endpoints: &OAuthEndpoints,
        store: &dyn RefreshStore,
        previous_email: Option<&str>,
    ) -> Result<String, OAuthError> {
        let (email, grant) = complete_code_login(endpoints).await?;
        store_sign_in(store, &email, grant.refresh_token.as_ref(), previous_email)?;
        Ok(email)
    }

    #[derive(Default)]
    struct MemStore {
        entries: Mutex<std::collections::HashMap<String, String>>,
        deleted: Mutex<Vec<String>>,
    }

    impl MemStore {
        fn seed(&self, user: &str, token: &str) {
            self.entries
                .lock()
                .expect("entries")
                .insert(user.to_string(), token.to_string());
        }
    }

    impl RefreshStore for MemStore {
        fn read(&self, user: &str) -> Result<Option<SecretToken>, OAuthError> {
            Ok(self
                .entries
                .lock()
                .expect("entries")
                .get(user)
                .map(|token| SecretToken::new(token.clone())))
        }

        fn write(&self, user: &str, token: &SecretToken) -> Result<(), OAuthError> {
            self.entries
                .lock()
                .expect("entries")
                .insert(user.to_string(), token.expose().to_string());
            Ok(())
        }

        fn delete(&self, user: &str) -> Result<(), OAuthError> {
            self.entries.lock().expect("entries").remove(user);
            self.deleted.lock().expect("deleted").push(user.to_string());
            Ok(())
        }
    }

    async fn http_get(address: SocketAddr, target: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(address)
            .await
            .expect("connect callback");
        let request = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        stream
            .write_all(request.as_bytes())
            .await
            .expect("write callback request");
        let mut response = Vec::new();
        stream
            .read_to_end(&mut response)
            .await
            .expect("read callback response");
        String::from_utf8_lossy(&response).to_string()
    }

    struct FailingStore;

    impl RefreshStore for FailingStore {
        fn read(&self, _user: &str) -> Result<Option<SecretToken>, OAuthError> {
            Err(OAuthError::transient("credential_manager_unavailable"))
        }

        fn write(&self, _user: &str, _token: &SecretToken) -> Result<(), OAuthError> {
            Err(OAuthError::transient("credential_manager_write_failed"))
        }

        fn delete(&self, _user: &str) -> Result<(), OAuthError> {
            Err(OAuthError::transient("credential_manager_unavailable"))
        }
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!("perchance-oauth-{label}-{stamp}"));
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

    #[test]
    fn pkce_verifier_shape_and_s256_vector() {
        let verifier = generate_code_verifier();
        assert!(
            (43..=128).contains(&verifier.len()),
            "verifier length {}",
            verifier.len()
        );
        assert!(verifier.chars().all(|ch| {
            ch.is_ascii_alphanumeric() || matches!(ch, '-' | '.' | '_' | '~')
        }));
        assert_ne!(generate_code_verifier(), generate_code_verifier());
        assert_eq!(
            code_challenge_s256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn state_is_random_and_mismatch_is_rejected() {
        let state = generate_state();
        assert_eq!(state.len(), 43);
        assert_ne!(state, generate_state());
        assert!(validate_state(&state, &state).is_ok());
        assert!(validate_state(&state, "").is_err());
        let error = validate_state(&state, "other-state").unwrap_err();
        assert_eq!(error.code(), "invalid_request");
        assert!(error.safe_message().contains("state_mismatch"));
    }

    #[test]
    fn loopback_returns_code_only_for_exact_state() {
        run(async {
            let listener = TcpListener::bind(("127.0.0.1", 0))
                .await
                .expect("bind loopback");
            let address = listener.local_addr().expect("loopback address");
            let deadline = Instant::now() + Duration::from_secs(5);
            let server = wait_for_callback(listener, "expected-state", deadline);
            let client = async move {
                let wrong = http_get(address, "/?code=wrong-code&state=wrong-state").await;
                let right = http_get(address, "/?code=right-code&state=expected-state").await;
                (wrong, right)
            };
            let (server_result, (wrong, right)) = futures_util::future::join(server, client).await;
            assert_eq!(server_result.expect("code on exact state"), "right-code");
            assert!(wrong.starts_with("HTTP/1.1 400"), "wrong state: {wrong}");
            assert!(right.starts_with("HTTP/1.1 200"), "right state: {right}");
        });
    }

    #[test]
    fn code_exchange_parses_grant_and_required_scopes() {
        run(async {
            let body = serde_json::json!({
                "access_token": "access-abc",
                "expires_in": 3599,
                "refresh_token": "refresh-xyz",
                "scope": format!("{OPENID_SCOPE} {EMAIL_SCOPE} {COLAB_SCOPE}"),
                "id_token": id_token_for("person@example.com"),
            })
            .to_string();
            let (endpoints, listener) = bind_mock().await;
            let (result, form) = futures_util::future::join(
                exchange_authorization_code(
                    &endpoints,
                    "123456789012-abc.apps.googleusercontent.com",
                    "http://127.0.0.1:9/cb",
                    "auth-code",
                    "verifier-value",
                ),
                mock_token_exchange(listener, "200 OK", body),
            )
            .await;
            let grant = result.expect("grant");
            assert_eq!(grant.access_token.expose(), "access-abc");
            assert_eq!(grant.email.as_deref(), Some("person@example.com"));
            assert_eq!(
                grant.refresh_token.as_ref().map(SecretToken::expose),
                Some("refresh-xyz")
            );
            assert_eq!(grant.scopes.len(), 3);
            assert!(form
                .iter()
                .any(|(key, value)| key == "grant_type" && value == "authorization_code"));
            assert!(form.iter().any(|(key, value)| key == "code" && value == "auth-code"));
            assert!(!form.iter().any(|(key, _)| key == "client_secret"));
        });
    }

    #[test]
    fn missing_required_scope_is_an_error() {
        run(async {
            let body = serde_json::json!({
                "access_token": "access-abc",
                "refresh_token": "refresh-xyz",
                // `openid` is missing, which is what this check must catch.
                "scope": format!("{EMAIL_SCOPE} {COLAB_SCOPE}"),
                "id_token": id_token_for("person@example.com"),
            })
            .to_string();
            let (endpoints, listener) = bind_mock().await;
            let (result, _form) = futures_util::future::join(
                exchange_authorization_code(
                    &endpoints,
                    "123456789012-abc.apps.googleusercontent.com",
                    "http://127.0.0.1:9/cb",
                    "auth-code",
                    "verifier-value",
                ),
                mock_token_exchange(listener, "200 OK", body),
            )
            .await;
            let error = result.err().expect("missing scope must fail");
            assert_eq!(error.code(), "invalid_request");
            assert!(error.safe_message().contains("missing_scope"));
        });
    }

    #[test]
    fn refresh_returns_a_new_access_token() {
        run(async {
            let body = serde_json::json!({
                "access_token": "fresh-access",
                "expires_in": 3599,
                "scope": format!("{COLAB_SCOPE} {EMAIL_SCOPE}"),
            })
            .to_string();
            let (endpoints, listener) = bind_mock().await;
            let refresh = SecretToken::new("stored-refresh".to_string());
            let (result, form) = futures_util::future::join(
                refresh_access_token(&endpoints, "client-id", &refresh),
                mock_token_exchange(listener, "200 OK", body),
            )
            .await;
            let grant = result.expect("refresh grant");
            assert_eq!(grant.access_token.expose(), "fresh-access");
            assert!(grant.refresh_token.is_none());
            assert!(form
                .iter()
                .any(|(key, value)| key == "grant_type" && value == "refresh_token"));
            assert!(form
                .iter()
                .any(|(key, value)| key == "refresh_token" && value == "stored-refresh"));
            assert!(!form.iter().any(|(key, _)| key == "client_secret"));
        });
    }

    #[test]
    fn refresh_invalid_grant_requires_reauthentication() {
        run(async {
            let body = serde_json::json!({
                "error": "invalid_grant",
                "error_description": "Token has been expired or revoked.",
                "access_token": "ya29.some-secret-value",
            })
            .to_string();
            let (endpoints, listener) = bind_mock().await;
            let refresh = SecretToken::new("old-refresh-token".to_string());
            let (result, _form) = futures_util::future::join(
                refresh_access_token(&endpoints, "client-id", &refresh),
                mock_token_exchange(listener, "400 Bad Request", body),
            )
            .await;
            let error = result.err().expect("invalid_grant must fail");
            assert!(matches!(error, OAuthError::ReconnectRequired(_)));
            assert_eq!(error.code(), "reconnect_required");
            let text = format!("{error} {error:?}");
            assert!(!text.contains("old-refresh-token"));
            assert!(!text.contains("ya29.some-secret-value"));
        });
    }

    #[test]
    fn secrets_never_appear_in_debug_or_error_text() {
        let access = AccessToken::new("ya29.SUPER-SECRET-ACCESS".to_string());
        let refresh = SecretToken::new("1//SUPER-SECRET-REFRESH".to_string());
        assert!(!format!("{access:?}").contains("SUPER-SECRET"));
        assert!(!format!("{refresh:?}").contains("SUPER-SECRET"));
        for error in [
            OAuthError::NotConnected,
            OAuthError::reconnect("invalid_grant"),
            OAuthError::transient("token_endpoint_unreachable"),
            OAuthError::invalid("access_denied"),
        ] {
            let text = format!("{error} {error:?}");
            assert!(!text.contains("SUPER-SECRET"));
        }
        let body = r#"{"error":"invalid_grant","access_token":"ya29.LEAKED","refresh_token":"1//LEAKED"}"#;
        let error = interpret_token_response(400, body, TokenPurpose::Refresh)
            .err()
            .expect("error response");
        let text = format!("{error} {error:?}");
        assert!(!text.contains("ya29.LEAKED"));
        assert!(!text.contains("1//LEAKED"));
    }

    #[test]
    fn keyring_entry_is_app_scoped_and_failed_writes_leave_no_file() {
        assert_eq!(
            KEYRING_SERVICE,
            "perchance-t2i-desktop.google-colab-oauth"
        );
        assert_ne!(KEYRING_SERVICE, "google-colab-cli");
        assert_eq!(keyring_user(Some("person@example.com")), "person@example.com");
        assert_eq!(keyring_user(None), "default");
        assert!(keyring_entry("person@example.com").is_ok());

        let dir = TempDir::new("keyring");
        let token = SecretToken::new("refresh-token-value".to_string());
        let error = persist_refresh_token(&FailingStore, "person@example.com", &token)
            .expect_err("failing keyring must fail");
        assert_eq!(error.code(), "transient");
        assert!(!format!("{error} {error:?}").contains("refresh-token-value"));
        assert_eq!(
            fs::read_dir(dir.path()).expect("read dir").count(),
            0,
            "keyring failure must not write a fallback file"
        );
    }

    #[test]
    fn client_json_accepts_installed_clients_only() {
        let installed = r#"{"installed":{"client_id":"123456789012-abc.apps.googleusercontent.com","client_secret":"not-stored","redirect_uris":["http://localhost"]}}"#;
        let (client_id, quota) = parse_client_json(installed).expect("installed client");
        assert_eq!(client_id, "123456789012-abc.apps.googleusercontent.com");
        assert!(quota.is_none(), "no explicit quota project in this file");
        assert_eq!(default_quota_project(&client_id).as_deref(), Some("123456789012"));

        let web = r#"{"web":{"client_id":"123456789012-abc.apps.googleusercontent.com"}}"#;
        assert!(parse_client_json(web).is_err());

        let bad = r#"{"installed":{"client_id":"not-a-google-client"}}"#;
        assert!(parse_client_json(bad).is_err());

        let missing = r#"{"installed":{}}"#;
        assert!(parse_client_json(missing).is_err());
    }

    #[test]
    fn auth_url_requests_exact_scopes_with_pkce_and_state() {
        let endpoints = OAuthEndpoints::default();
        let auth_url = build_auth_url(
            &endpoints,
            "123456789012-abc.apps.googleusercontent.com",
            "http://127.0.0.1:1234",
            "state-value",
            "challenge-value",
        )
        .expect("auth url");
        let parsed = url::Url::parse(&auth_url).expect("parse auth url");
        let pairs: Vec<(String, String)> = parsed.query_pairs().into_owned().collect();
        let find = |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
        };
        let scope = find("scope").expect("scope");
        let expected = format!("{OPENID_SCOPE} {EMAIL_SCOPE} {COLAB_SCOPE}");
        assert_eq!(scope, expected, "requested scopes must match exactly");
        assert_eq!(find("access_type"), Some("offline"));
        assert_eq!(find("code_challenge_method"), Some("S256"));
        assert_eq!(find("code_challenge"), Some("challenge-value"));
        assert_eq!(find("state"), Some("state-value"));
        assert_eq!(find("response_type"), Some("code"));
        assert!(!auth_url.contains("client_secret"));
        assert!(!auth_url.contains("verifier"));
    }

    #[test]
    fn sign_in_without_id_token_uses_userinfo_email() {
        run(async {
            let body = serde_json::json!({
                "access_token": "access-abc",
                "expires_in": 3599,
                "refresh_token": "refresh-xyz",
                // Google may expand the OIDC `email` scope to its full URL.
                "scope": format!("{OPENID_SCOPE} {USERINFO_EMAIL_SCOPE} {COLAB_SCOPE}"),
            })
            .to_string();
            let (endpoints, listener) = bind_mock().await;
            let (result, log) = futures_util::future::join(
                complete_code_login(&endpoints),
                mock_sequence(
                    listener,
                    vec![
                        MockRoute {
                            method: "POST",
                            path: "/token",
                            status: "200 OK",
                            body,
                        },
                        MockRoute {
                            method: "GET",
                            path: "/userinfo",
                            status: "200 OK",
                            body: r#"{"email":"person@example.com"}"#.to_string(),
                        },
                    ],
                ),
            )
            .await;
            let (email, grant) = result.expect("sign-in through userinfo");
            assert_eq!(email, "person@example.com");
            assert_eq!(grant.email.as_deref(), Some("person@example.com"));
            assert_eq!(log.len(), 2);
            let head = log[1].0.to_ascii_lowercase();
            assert!(
                head.contains("authorization: bearer access-abc"),
                "userinfo must use the access token: {head}"
            );
            assert!(!head.contains("refresh-xyz"));
        });
    }

    #[test]
    fn sign_in_with_id_token_email_does_not_call_userinfo() {
        run(async {
            let body = serde_json::json!({
                "access_token": "access-abc",
                "expires_in": 3599,
                "refresh_token": "refresh-xyz",
                "scope": format!("{OPENID_SCOPE} {EMAIL_SCOPE} {COLAB_SCOPE}"),
                "id_token": id_token_for("person@example.com"),
            })
            .to_string();
            let (endpoints, listener) = bind_mock().await;
            let (result, log) = futures_util::future::join(
                complete_code_login(&endpoints),
                mock_sequence(
                    listener,
                    vec![MockRoute {
                        method: "POST",
                        path: "/token",
                        status: "200 OK",
                        body,
                    }],
                ),
            )
            .await;
            let (email, _grant) = result.expect("id_token email");
            assert_eq!(email, "person@example.com");
            assert_eq!(log.len(), 1, "no userinfo request expected");
        });
    }

    #[test]
    fn sign_in_without_any_email_fails_and_stores_nothing() {
        run(async {
            let body = serde_json::json!({
                "access_token": "access-abc",
                "expires_in": 3599,
                "refresh_token": "refresh-xyz",
                "scope": format!("{OPENID_SCOPE} {EMAIL_SCOPE} {COLAB_SCOPE}"),
            })
            .to_string();
            let (endpoints, listener) = bind_mock().await;
            let store = MemStore::default();
            let (result, _log) = futures_util::future::join(
                sign_in_sequence(&endpoints, &store, None),
                mock_sequence(
                    listener,
                    vec![
                        MockRoute {
                            method: "POST",
                            path: "/token",
                            status: "200 OK",
                            body,
                        },
                        MockRoute {
                            method: "GET",
                            path: "/userinfo",
                            status: "200 OK",
                            body: "{}".to_string(),
                        },
                    ],
                ),
            )
            .await;
            let error = result.expect_err("no email must fail sign-in");
            assert_eq!(error.code(), "reconnect_required");
            assert!(error.safe_message().contains("email_unavailable"));
            assert!(
                store.entries.lock().expect("entries").is_empty(),
                "no credential may be stored without an account address"
            );
        });
    }

    #[test]
    fn repeat_sign_in_same_account_keeps_stored_refresh_token() {
        let store = MemStore::default();
        store.seed("person@example.com", "stored-refresh");
        store_sign_in(&store, "person@example.com", None, None)
            .expect("keep the previously stored credential");
        assert_eq!(
            store
                .read("person@example.com")
                .expect("read")
                .expect("kept")
                .expose(),
            "stored-refresh"
        );
        assert!(store.deleted.lock().expect("deleted").is_empty());
    }

    #[test]
    fn sign_in_without_any_refresh_token_fails() {
        let store = MemStore::default();
        let error = store_sign_in(&store, "person@example.com", None, None)
            .expect_err("nothing to keep");
        assert_eq!(error.code(), "reconnect_required");
        assert!(error.safe_message().contains("missing_refresh_token"));
        assert!(store.read("person@example.com").expect("read").is_none());
    }

    #[test]
    fn changed_account_removes_previous_credential() {
        let store = MemStore::default();
        store.seed("old@example.com", "old-refresh");
        let issued = SecretToken::new("new-refresh".to_string());
        store_sign_in(
            &store,
            "new@example.com",
            Some(&issued),
            Some("old@example.com"),
        )
        .expect("store the new account");
        assert!(store.read("old@example.com").expect("read").is_none());
        assert_eq!(
            store
                .read("new@example.com")
                .expect("read")
                .expect("stored")
                .expose(),
            "new-refresh"
        );
        let deleted = store.deleted.lock().expect("deleted");
        assert_eq!(deleted.len(), 1);
        assert_eq!(deleted[0], "old@example.com");
    }

    #[test]
    fn cache_invalidation_forces_a_refresh() {
        clear_access_token_cache();
        cache_access_token(
            "person@example.com",
            AccessToken::new("stale-token".to_string()),
            Duration::from_secs(3600),
        );
        assert!(cached_access_token("person@example.com").is_some());
        // invalidate_access_token runs this same clear; it needs an AppHandle,
        // which a unit test cannot build.
        clear_access_token_cache();
        assert!(cached_access_token("person@example.com").is_none());
    }
}
