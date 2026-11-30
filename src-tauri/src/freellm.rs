use crate::secrets::{
    clear_token, get_token_status, resolve_token, set_token, CredentialSpec, SecretToken, TokenStatus,
};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_http::reqwest;
use url::Url;

pub const DEFAULT_FREELLM_BASE_URL: &str = "https://freellm.caliverse.com";
const DOWNLOAD_CAP: usize = 16 * 1024 * 1024;

pub const FREELLM_SPEC: CredentialSpec = CredentialSpec {
    service: "perchance-t2i-desktop.freellm",
    user: "api_key",
    fallback_filename: "freellm_credentials.json",
    json_field: "api_key",
    env_vars: &[
        ("FREELLM_API_KEY", "env_freellm_api_key"),
        ("FREELLM_KEY", "env_freellm_key"),
    ],
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FreeLlmImageModel {
    pub id: i64,
    pub platform: String,
    pub model_id: String,
    pub display_name: String,
    pub enabled: bool,
    pub quota_label: Option<String>,
    pub key_count: i64,
    pub is_custom: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeLlmGenerateRequest {
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub prompt: String,
    pub n: Option<u8>,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeLlmGeneratedItem {
    pub base64: String,
    pub mime_type: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreeLlmGenerateResponse {
    pub images: Vec<FreeLlmGeneratedItem>,
    pub model: String,
    pub provider: String,
    pub routed_via: Option<String>,
}

pub fn normalize_freellm_base_url(raw: Option<&str>) -> Result<Url, String> {
    let candidate = raw.unwrap_or("").trim();
    let base_str = if candidate.is_empty() {
        DEFAULT_FREELLM_BASE_URL.to_string()
    } else {
        candidate
            .trim_end_matches('/')
            .strip_suffix("/v1")
            .unwrap_or(candidate.trim_end_matches('/'))
            .trim_end_matches('/')
            .to_string()
    };

    let url = Url::parse(&base_str).map_err(|e| format!("Invalid FreeLLMAPI base URL: {e}"))?;
    let host = url.host_str().unwrap_or("");
    let is_loopback = host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1";
    match url.scheme() {
        "https" => Ok(url),
        "http" if is_loopback => Ok(url),
        _ => Err("FreeLLMAPI base URL must use https:// (or http:// for localhost).".to_string()),
    }
}

pub fn parse_media_image_models(body: &Value) -> Vec<FreeLlmImageModel> {
    let Some(arr) = body.get("models").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let modality = item.get("modality").and_then(|v| v.as_str()).unwrap_or("");
        if !modality.eq_ignore_ascii_case("image") {
            continue;
        }
        let Some(model_id) = item.get("modelId").and_then(|v| v.as_str()) else {
            continue;
        };
        if model_id.trim().is_empty() {
            continue;
        }
        let id = item.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        let platform = item
            .get("platform")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let display_name = item
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(model_id)
            .to_string();
        let enabled = item.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
        let quota_label = item
            .get("quotaLabel")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let key_count = item.get("keyCount").and_then(|v| v.as_i64()).unwrap_or(0);
        let is_custom = item.get("isCustom").and_then(|v| v.as_bool()).unwrap_or(false);
        out.push(FreeLlmImageModel {
            id,
            platform,
            model_id: model_id.to_string(),
            display_name,
            enabled,
            quota_label,
            key_count,
            is_custom,
        });
    }
    out
}

fn sniff_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/jpeg"
    }
}

fn extract_cookie_header(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let mut pairs = Vec::new();
    for val in headers.get_all(reqwest::header::SET_COOKIE) {
        if let Ok(raw) = val.to_str() {
            if let Some(kv) = raw.split(';').next() {
                let trimmed = kv.trim();
                if !trimmed.is_empty() && trimmed.contains('=') {
                    pairs.push(trimmed.to_string());
                }
            }
        }
    }
    if pairs.is_empty() {
        None
    } else {
        Some(pairs.join("; "))
    }
}

#[tauri::command]
pub fn freellm_token_status(app: AppHandle) -> TokenStatus {
    get_token_status(&app, &FREELLM_SPEC)
}

#[tauri::command]
pub fn freellm_set_token(app: AppHandle, token: String) -> Result<TokenStatus, String> {
    set_token(&app, &FREELLM_SPEC, token)
}

#[tauri::command]
pub fn freellm_clear_token(app: AppHandle) -> Result<TokenStatus, String> {
    Ok(clear_token(&app, &FREELLM_SPEC))
}

#[tauri::command]
pub async fn freellm_sync_media_models(
    base_url: Option<String>,
    email: String,
    password: String,
) -> Result<Vec<FreeLlmImageModel>, String> {
    let base = normalize_freellm_base_url(base_url.as_deref())?;
    if email.trim().is_empty() || password.is_empty() {
        return Err("Dashboard email and password are required to query /api/media.".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    let login_url = format!("{}/api/auth/login", base.as_str().trim_end_matches('/'));
    let login_body_json = serde_json::to_string(&json!({
        "email": email.trim(),
        "password": password,
    }))
    .map_err(|e| format!("Failed serializing login body: {e}"))?;
    let login_resp = client
        .post(&login_url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(login_body_json)
        .send()
        .await
        .map_err(|e| format!("Failed to reach FreeLLMAPI login endpoint: {e}"))?;

    let login_status = login_resp.status();
    let cookie_header = extract_cookie_header(login_resp.headers());
    let login_body = login_resp.text().await.unwrap_or_default();
    if !login_status.is_success() {
        let err_msg = serde_json::from_str::<Value>(&login_body)
            .ok()
            .and_then(|v| v.get("error")?.get("message")?.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| login_body.chars().take(240).collect::<String>());
        return Err(format!(
            "Dashboard login failed (HTTP {}): {}",
            login_status.as_u16(),
            err_msg
        ));
    }

    // FreeLLMAPI's POST /api/auth/login returns `{ token, email }` in the JSON body
    // and validates dashboard endpoints via `Authorization: Bearer <token>` (or `Set-Cookie` fallback).
    let bearer_token = serde_json::from_str::<Value>(&login_body)
        .ok()
        .and_then(|v| v.get("token")?.as_str().map(|s| s.to_string()))
        .filter(|s| !s.is_empty());

    if bearer_token.is_none() && cookie_header.is_none() {
        return Err(format!(
            "Login response did not include a dashboard session token or cookie for {}/api/media.",
            base.as_str().trim_end_matches('/')
        ));
    }

    let media_url = format!("{}/api/media", base.as_str().trim_end_matches('/'));
    let mut media_req = client.get(&media_url);
    if let Some(ref tok) = bearer_token {
        media_req = media_req.bearer_auth(tok);
    } else if let Some(ref cookie) = cookie_header {
        media_req = media_req.header(reqwest::header::COOKIE, cookie);
    }

    let media_resp = media_req
        .send()
        .await
        .map_err(|e| format!("Failed to fetch /api/media: {e}"))?;

    let media_status = media_resp.status();
    let media_text = media_resp.text().await.unwrap_or_default();

    // Best-effort cleanup of temporary dashboard session token on server
    if let Some(ref tok) = bearer_token {
        let logout_url = format!("{}/api/auth/logout", base.as_str().trim_end_matches('/'));
        let _ = client.post(&logout_url).bearer_auth(tok).send().await;
    }

    if !media_status.is_success() {
        return Err(format!(
            "FreeLLMAPI /api/media failed (HTTP {}): {}",
            media_status.as_u16(),
            media_text.chars().take(240).collect::<String>()
        ));
    }

    let parsed: Value = serde_json::from_str(&media_text)
        .map_err(|e| format!("Invalid JSON from /api/media: {e}"))?;
    Ok(parse_media_image_models(&parsed))
}

#[tauri::command]
pub async fn freellm_generate(
    app: AppHandle,
    request: FreeLlmGenerateRequest,
) -> Result<FreeLlmGenerateResponse, String> {
    let (token, _) = resolve_token(&app, &FREELLM_SPEC)
        .ok_or_else(|| "FreeLLMAPI key is not configured. Open Manage Providers -> FreeLLMAPI to add it.".to_string())?;
    let base = normalize_freellm_base_url(request.base_url.as_deref())?;
    freellm_generate_with_token(&base, &token, request).await
}

pub async fn freellm_generate_with_token(
    base: &Url,
    token: &SecretToken,
    request: FreeLlmGenerateRequest,
) -> Result<FreeLlmGenerateResponse, String> {
    if request.prompt.trim().is_empty() {
        return Err("Prompt cannot be empty.".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    let n = request.n.unwrap_or(1).clamp(1, 4);
    let size = format!("{}x{}", request.width.max(256), request.height.max(256));
    let mut payload = json!({
        "prompt": request.prompt,
        "n": n,
        "size": size,
        "response_format": "b64_json",
    });
    if let Some(ref model) = request.model {
        let trimmed = model.trim();
        if !trimmed.is_empty() {
            payload["model"] = Value::String(trimmed.to_string());
        }
    }

    let endpoint = format!("{}/v1/images/generations", base.as_str().trim_end_matches('/'));
    let payload_json = serde_json::to_string(&payload)
        .map_err(|e| format!("Failed serializing generation body: {e}"))?;
    let resp = client
        .post(&endpoint)
        .bearer_auth(token.expose())
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(payload_json)
        .send()
        .await
        .map_err(|e| format!("FreeLLMAPI request failed: {e}"))?;

    let status = resp.status();
    let routed_via = resp
        .headers()
        .get("x-routed-via")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let text = resp.text().await.unwrap_or_default();

    if !status.is_success() {
        let parsed_err = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("error")?.get("message")?.as_str().map(|s| s.to_string()));
        return Err(format!(
            "FreeLLMAPI error (HTTP {}): {}",
            status.as_u16(),
            parsed_err.unwrap_or_else(|| text.chars().take(320).collect::<String>())
        ));
    }

    let json_val: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Invalid FreeLLMAPI JSON response: {e}"))?;

    let model = json_val
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or(request.model.as_deref().unwrap_or("auto"))
        .to_string();
    let provider = json_val
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("freellmapi")
        .to_string();

    let data_arr = json_val
        .get("data")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "FreeLLMAPI response missing `data` array.".to_string())?;

    let mut images = Vec::new();
    for entry in data_arr {
        if let Some(b64_raw) = entry.get("b64_json").and_then(|v| v.as_str()) {
            if !b64_raw.trim().is_empty() {
                let clean = b64_raw
                    .split_once("base64,")
                    .map(|(_, rest)| rest)
                    .unwrap_or(b64_raw)
                    .trim();
                let decoded = base64::engine::general_purpose::STANDARD
                    .decode(clean)
                    .map_err(|e| format!("Invalid base64 image from FreeLLMAPI: {e}"))?;
                let mime = sniff_mime(&decoded).to_string();
                images.push(FreeLlmGeneratedItem {
                    base64: clean.to_string(),
                    mime_type: mime,
                });
                continue;
            }
        }

        if let Some(img_url) = entry.get("url").and_then(|v| v.as_str()) {
            let parsed_url = Url::parse(img_url)
                .map_err(|e| format!("Invalid image URL from FreeLLMAPI: {e}"))?;
            if parsed_url.scheme() != "https" && parsed_url.scheme() != "http" {
                return Err("FreeLLMAPI returned an unsupported image URL scheme.".to_string());
            }
            let img_resp = client
                .get(parsed_url)
                .send()
                .await
                .map_err(|e| format!("Failed downloading FreeLLMAPI image URL: {e}"))?;
            if !img_resp.status().is_success() {
                return Err(format!(
                    "Failed downloading FreeLLMAPI image URL (HTTP {}).",
                    img_resp.status().as_u16()
                ));
            }
            let bytes = img_resp
                .bytes()
                .await
                .map_err(|e| format!("Failed reading FreeLLMAPI image bytes: {e}"))?;
            if bytes.len() > DOWNLOAD_CAP {
                return Err("FreeLLMAPI image exceeds 16 MiB cap.".to_string());
            }
            let mime = sniff_mime(&bytes).to_string();
            let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            images.push(FreeLlmGeneratedItem {
                base64: b64,
                mime_type: mime,
            });
        }
    }

    if images.is_empty() {
        return Err("FreeLLMAPI returned 0 image items.".to_string());
    }

    Ok(FreeLlmGenerateResponse {
        images,
        model,
        provider,
        routed_via,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn normalizes_freellm_base_url_and_strips_v1_suffix() {
        assert_eq!(
            normalize_freellm_base_url(None).unwrap().as_str(),
            "https://freellm.caliverse.com/"
        );
        assert_eq!(
            normalize_freellm_base_url(Some("https://freellm.caliverse.com/v1/"))
                .unwrap()
                .as_str(),
            "https://freellm.caliverse.com/"
        );
        assert!(normalize_freellm_base_url(Some("http://127.0.0.1:3001/v1")).is_ok());
        assert!(normalize_freellm_base_url(Some("http://example.com")).is_err());
    }

    #[test]
    fn filters_only_image_modality_from_media_response() {
        let payload = json!({
            "models": [
                {
                    "id": 1,
                    "platform": "cloudflare",
                    "modelId": "@cf/black-forest-labs/flux-1-schnell",
                    "displayName": "FLUX.1 Schnell",
                    "modality": "image",
                    "enabled": true,
                    "quotaLabel": "10k neurons",
                    "keyCount": 1,
                    "isCustom": false
                },
                {
                    "id": 2,
                    "platform": "huggingface",
                    "modelId": "wan-video",
                    "displayName": "Wan Video",
                    "modality": "video",
                    "enabled": true,
                    "quotaLabel": null,
                    "keyCount": 1,
                    "isCustom": false
                }
            ]
        });
        let filtered = parse_media_image_models(&payload);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].model_id, "@cf/black-forest-labs/flux-1-schnell");
        assert_eq!(filtered[0].platform, "cloudflare");
    }

    #[tokio::test]
    async fn mock_server_sync_and_image_generation_with_routed_header() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            for _ in 0..4 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();

                if req.starts_with("POST /api/auth/login") {
                    let body = r#"{"token":"dash_tok_123","email":"ravi@example.com"}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if req.starts_with("POST /api/auth/logout") {
                    let body = r#"{"success":true}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if req.starts_with("GET /api/media") {
                    assert!(req.to_ascii_lowercase().contains("authorization: bearer dash_tok_123"));
                    let body = r#"{"models":[{"id":7,"platform":"pollinations","modelId":"flux","displayName":"Flux","modality":"image","enabled":true,"quotaLabel":null,"keyCount":0,"isCustom":false}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else if req.starts_with("POST /v1/images/generations") {
                    assert!(req.to_ascii_lowercase().contains("authorization: bearer freellmapi-test-key"));
                    // 1x1 PNG
                    let body = r#"{"created":1,"model":"flux","provider":"pollinations","data":[{"b64_json":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nX-Routed-Via: pollinations/flux\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let base_str = format!("http://{addr}");
        let synced = freellm_sync_media_models(
            Some(base_str.clone()),
            "ravi@example.com".to_string(),
            "secret".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(synced.len(), 1);
        assert_eq!(synced[0].model_id, "flux");

        let base_url = Url::parse(&base_str).unwrap();
        let token = SecretToken::new("freellmapi-test-key".to_string());
        let gen = freellm_generate_with_token(
            &base_url,
            &token,
            FreeLlmGenerateRequest {
                base_url: Some(base_str),
                model: Some("auto".to_string()),
                prompt: "mountain sunrise".to_string(),
                n: Some(1),
                width: 1024,
                height: 1024,
            },
        )
        .await
        .unwrap();
        assert_eq!(gen.model, "flux");
        assert_eq!(gen.provider, "pollinations");
        assert_eq!(gen.routed_via.as_deref(), Some("pollinations/flux"));
        assert_eq!(gen.images.len(), 1);
        assert_eq!(gen.images[0].mime_type, "image/png");
    }
}
