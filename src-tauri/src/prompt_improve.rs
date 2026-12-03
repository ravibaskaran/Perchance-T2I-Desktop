use crate::freellm::{normalize_freellm_base_url, FREELLM_SPEC};
use crate::secrets::{resolve_token, SecretToken};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_http::reqwest;
use url::Url;

const IMPROVE_TIMEOUT_SECS: u64 = 30;
const IMPROVE_MAX_TOKENS: u32 = 512;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_MESSAGES: usize = 4;
const MAX_MESSAGE_CHARS: usize = 8000;
const MAX_SUGGESTION_CHARS: usize = 8000;
const MAX_TEXT_MODEL_CHARS: usize = 200;
const MAX_REQUEST_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptImproveRequest {
    pub base_url: Option<String>,
    pub text_model: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub request_id: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptImproveResponse {
    pub suggestion: String,
    pub model: String,
    pub request_id: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TextModel {
    pub id: String,
    pub owned_by: Option<String>,
    pub available: Option<bool>,
}

fn validate_messages(messages: &[ChatMessage]) -> Result<(), String> {
    if messages.is_empty() {
        return Err("Prompt improvement requires at least one chat message.".to_string());
    }
    if messages.len() > MAX_MESSAGES {
        return Err("Prompt improvement request has too many chat messages.".to_string());
    }
    for message in messages {
        if message.role != "system" && message.role != "user" {
            return Err("Unsupported chat message role for prompt improvement.".to_string());
        }
        if message.content.trim().is_empty() {
            return Err("Chat message content cannot be empty.".to_string());
        }
        if message.content.chars().count() > MAX_MESSAGE_CHARS {
            return Err("Chat message content is too long for prompt improvement.".to_string());
        }
    }
    Ok(())
}

fn normalize_text_model(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_TEXT_MODEL_CHARS {
        return None;
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn build_chat_payload(text_model: Option<&str>, messages: &[ChatMessage]) -> Value {
    let model = normalize_text_model(text_model).unwrap_or_else(|| "auto".to_string());
    let wire_messages: Vec<Value> = messages
        .iter()
        .map(|message| json!({ "role": message.role, "content": message.content }))
        .collect();
    json!({
        "model": model,
        "stream": false,
        "max_tokens": IMPROVE_MAX_TOKENS,
        "messages": wire_messages,
    })
}

fn serialize_chat_body(payload: &Value) -> Result<String, String> {
    let body = serde_json::to_string(payload)
        .map_err(|_| "Failed to serialize the prompt improvement request.".to_string())?;
    if body.len() > MAX_REQUEST_BYTES {
        return Err("Prompt improvement request is too large.".to_string());
    }
    Ok(body)
}

fn sanitize_status_error(status: u16) -> String {
    match status {
        400 => format!("FreeLLMAPI rejected the prompt improvement request (HTTP {status})."),
        401 => format!(
            "FreeLLMAPI did not accept the configured key for text (HTTP {status}). Update the FreeLLMAPI key in Manage Providers."
        ),
        403 => format!(
            "FreeLLMAPI refused this key for text (HTTP {status}). This key is not authorized for text completion; correct it in Manage Providers."
        ),
        429 => format!("FreeLLMAPI is rate limiting prompt improvement (HTTP {status}). Try again shortly."),
        502 => format!(
            "FreeLLMAPI could not reach a text model (HTTP {status}). Try again or pick another text model."
        ),
        _ => format!("FreeLLMAPI prompt improvement failed (HTTP {status})."),
    }
}

fn sanitize_transport_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "FreeLLMAPI did not respond in time. Try again.".to_string()
    } else {
        "Could not reach FreeLLMAPI. Check the network connection and the configured base URL.".to_string()
    }
}

fn parse_chat_completion(body: &str) -> Result<(String, String), String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| "FreeLLMAPI returned an invalid JSON response.".to_string())?;
    let raw = value
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|content| !content.is_empty())
        .ok_or_else(|| "FreeLLMAPI returned no suggestion text.".to_string())?;
    let suggestion: String = raw.chars().take(MAX_SUGGESTION_CHARS).collect();
    let model = value
        .get("model")
        .and_then(Value::as_str)
        .filter(|model| !model.trim().is_empty())
        .unwrap_or("auto")
        .to_string();
    Ok((suggestion, model))
}

fn parse_text_models(body: &str) -> Result<Vec<TextModel>, String> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| "FreeLLMAPI returned an invalid JSON model list.".to_string())?;
    let entries = value
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| "FreeLLMAPI model list is missing the data array.".to_string())?;
    let mut models = Vec::new();
    for entry in entries {
        let Some(id) = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        models.push(TextModel {
            id: id.to_string(),
            owned_by: entry
                .get("owned_by")
                .and_then(Value::as_str)
                .map(str::to_string),
            available: entry.get("available").and_then(Value::as_bool),
        });
    }
    Ok(models)
}

fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        // No redirects: a cross-host bounce must never carry the bearer token.
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(IMPROVE_TIMEOUT_SECS))
        .build()
        .map_err(|_| "Failed to build the HTTP client for prompt improvement.".to_string())
}

async fn read_capped_body(mut response: reqwest::Response) -> Result<String, String> {
    if response
        .content_length()
        .map(|length| length as usize > MAX_RESPONSE_BYTES)
        .unwrap_or(false)
    {
        return Err("FreeLLMAPI response was too large.".to_string());
    }
    // Trust boundary: cap the running total, so a chunked body without Content-Length cannot grow unbounded.
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Failed to read the FreeLLMAPI response.".to_string())?
    {
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("FreeLLMAPI response was too large.".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    String::from_utf8(body).map_err(|_| "FreeLLMAPI returned a non-text response.".to_string())
}

async fn improve_prompt_with_token(
    base: &Url,
    token: &SecretToken,
    request: PromptImproveRequest,
) -> Result<PromptImproveResponse, String> {
    validate_messages(&request.messages)?;

    let payload = build_chat_payload(request.text_model.as_deref(), &request.messages);
    let body = serialize_chat_body(&payload)?;
    let endpoint = format!(
        "{}/v1/chat/completions",
        base.as_str().trim_end_matches('/')
    );

    let response = build_client()?
        .post(&endpoint)
        .bearer_auth(token.expose())
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|error| sanitize_transport_error(&error))?;

    let status = response.status();
    if !status.is_success() {
        return Err(sanitize_status_error(status.as_u16()));
    }

    let text = read_capped_body(response).await?;
    let (suggestion, model) = parse_chat_completion(&text)?;
    Ok(PromptImproveResponse {
        suggestion,
        model,
        request_id: request.request_id,
    })
}

#[tauri::command]
pub async fn freellm_improve_prompt(
    app: AppHandle,
    request: PromptImproveRequest,
) -> Result<PromptImproveResponse, String> {
    // Trust boundary: validate the payload before resolving credentials or a base URL.
    validate_messages(&request.messages)?;
    let base = normalize_freellm_base_url(request.base_url.as_deref())?;
    let (token, _) = resolve_token(&app, &FREELLM_SPEC).ok_or_else(|| {
        "FreeLLMAPI key is not configured. Open Manage Providers -> FreeLLMAPI to add it.".to_string()
    })?;
    improve_prompt_with_token(&base, &token, request).await
}

#[tauri::command]
pub async fn freellm_list_text_models(
    app: AppHandle,
    base_url: Option<String>,
) -> Result<Vec<TextModel>, String> {
    let base = normalize_freellm_base_url(base_url.as_deref())?;
    let (token, _) = resolve_token(&app, &FREELLM_SPEC).ok_or_else(|| {
        "FreeLLMAPI key is not configured. Open Manage Providers -> FreeLLMAPI to add it.".to_string()
    })?;
    let endpoint = format!(
        "{}/v1/models?available=true",
        base.as_str().trim_end_matches('/')
    );

    let response = build_client()?
        .get(&endpoint)
        .bearer_auth(token.expose())
        .send()
        .await
        .map_err(|error| sanitize_transport_error(&error))?;

    let status = response.status();
    if !status.is_success() {
        return Err(sanitize_status_error(status.as_u16()));
    }

    let text = read_capped_body(response).await?;
    parse_text_models(&text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const FAKE_TOKEN: &str = "sk-test-marker-do-not-leak";

    fn two_messages() -> Vec<ChatMessage> {
        vec![
            ChatMessage {
                role: "system".to_string(),
                content: "Rewrite the positive prompt.".to_string(),
            },
            ChatMessage {
                role: "user".to_string(),
                content: "a lighthouse at dusk".to_string(),
            },
        ]
    }

    #[test]
    fn payload_contains_only_model_stream_max_tokens_and_messages() {
        let payload = build_chat_payload(None, &two_messages());
        let mut keys: Vec<&str> = payload
            .as_object()
            .expect("payload object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["max_tokens", "messages", "model", "stream"]);
        assert_eq!(payload["model"], "auto");
        assert_eq!(payload["stream"], false);
        assert_eq!(payload["max_tokens"], IMPROVE_MAX_TOKENS);

        let messages = payload["messages"].as_array().expect("messages array");
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["role"], "system");
        assert_eq!(messages[0]["content"], "Rewrite the positive prompt.");
        assert_eq!(messages[1]["role"], "user");
        assert_eq!(messages[1]["content"], "a lighthouse at dusk");
        let mut message_keys: Vec<&str> = messages[1]
            .as_object()
            .expect("message object")
            .keys()
            .map(String::as_str)
            .collect();
        message_keys.sort_unstable();
        assert_eq!(message_keys, vec!["content", "role"]);

        let named = build_chat_payload(Some("  Qwen3.8-Flash-Next "), &two_messages());
        assert_eq!(named["model"], "Qwen3.8-Flash-Next");
        let blank = build_chat_payload(Some("   "), &two_messages());
        assert_eq!(blank["model"], "auto");
        let oversized = "m".repeat(MAX_TEXT_MODEL_CHARS + 1);
        assert_eq!(build_chat_payload(Some(&oversized), &two_messages())["model"], "auto");
        assert_eq!(build_chat_payload(Some("bad\nmodel"), &two_messages())["model"], "auto");
        assert_eq!(build_chat_payload(Some("two words"), &two_messages())["model"], "auto");
        assert!(normalize_text_model(Some(" \t ")).is_none());
    }

    #[test]
    fn rejects_an_oversized_serialized_body() {
        let huge = json!({
            "model": "auto",
            "stream": false,
            "max_tokens": IMPROVE_MAX_TOKENS,
            "messages": [{ "role": "user", "content": "x".repeat(MAX_REQUEST_BYTES) }],
        });
        let error = serialize_chat_body(&huge).expect_err("oversized body must be rejected");
        assert!(error.contains("too large"), "unexpected: {error}");

        let normal = build_chat_payload(Some("auto"), &two_messages());
        let body = serialize_chat_body(&normal).expect("normal body");
        assert!(body.len() < MAX_REQUEST_BYTES);
        assert!(!body.contains(FAKE_TOKEN));
    }

    #[test]
    fn normalizes_base_url_with_the_existing_freellm_helper() {
        assert_eq!(
            normalize_freellm_base_url(None).expect("default").as_str(),
            "https://freellm.caliverse.com/"
        );
        assert_eq!(
            normalize_freellm_base_url(Some("https://freellm.caliverse.com/v1/"))
                .expect("strip v1")
                .as_str(),
            "https://freellm.caliverse.com/"
        );
        assert!(normalize_freellm_base_url(Some("http://127.0.0.1:2504")).is_ok());
        assert!(normalize_freellm_base_url(Some("http://example.com")).is_err());
    }

    #[test]
    fn rejects_unsupported_roles_empty_content_and_oversized_requests() {
        let mut messages = two_messages();
        messages[1].role = "assistant".to_string();
        assert!(validate_messages(&messages).is_err());

        let mut messages = two_messages();
        messages[1].content = "   ".to_string();
        assert!(validate_messages(&messages).is_err());

        let mut messages = two_messages();
        messages[1].content = "x".repeat(MAX_MESSAGE_CHARS + 1);
        assert!(validate_messages(&messages).is_err());

        let too_many: Vec<ChatMessage> = (0..MAX_MESSAGES + 1)
            .map(|_| ChatMessage {
                role: "user".to_string(),
                content: "ok".to_string(),
            })
            .collect();
        assert!(validate_messages(&too_many).is_err());

        assert!(validate_messages(&[]).is_err());
        assert!(validate_messages(&two_messages()).is_ok());
    }

    #[test]
    fn rejects_empty_or_malformed_completions() {
        for body in [
            "not json",
            "{}",
            r#"{"choices":[]}"#,
            r#"{"choices":[{"message":{}}]}"#,
            r#"{"choices":[{"message":{"content":"   "}}]}"#,
            r#"{"choices":[{"message":{"content":5}}]}"#,
        ] {
            assert!(parse_chat_completion(body).is_err(), "accepted: {body}");
        }

        let (suggestion, model) =
            parse_chat_completion(r#"{"model":"Qwen3.8-Flash-Next","choices":[{"message":{"content":"a red kite"}}]}"#)
                .expect("valid completion");
        assert_eq!(suggestion, "a red kite");
        assert_eq!(model, "Qwen3.8-Flash-Next");

        let (_, fallback_model) =
            parse_chat_completion(r#"{"choices":[{"message":{"content":"a red kite"}}]}"#).expect("valid");
        assert_eq!(fallback_model, "auto");
    }

    #[test]
    fn parses_only_nonsecret_text_model_fields() {
        let body = r#"{"object":"list","data":[
            {"id":"auto","owned_by":"freellmapi","available":true,"api_key":"sk-should-not-surface"},
            {"id":"  ","owned_by":"x"},
            {"id":"Qwen3.8-Flash-Next","owned_by":"alibaba","available":false}
        ]}"#;
        let models = parse_text_models(body).expect("models parse");
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "auto");
        assert_eq!(models[0].owned_by.as_deref(), Some("freellmapi"));
        assert_eq!(models[0].available, Some(true));
        assert_eq!(models[1].id, "Qwen3.8-Flash-Next");
        let serialized = serde_json::to_string(&models).expect("serialize");
        assert!(!serialized.contains("sk-should-not-surface"));
        assert!(!serialized.contains("api_key"));

        assert!(parse_text_models("nope").is_err());
        assert!(parse_text_models(r#"{"object":"list"}"#).is_err());
    }

    #[test]
    fn error_strings_never_contain_the_token() {
        for status in [400_u16, 401, 403, 429, 502, 500] {
            let message = sanitize_status_error(status);
            assert!(message.contains(&status.to_string()));
            assert!(!message.contains(FAKE_TOKEN));
        }
        assert!(!sanitize_status_error(401).contains("sk-"));
        let forbidden = sanitize_status_error(403);
        assert!(forbidden.contains("not authorized"), "unexpected: {forbidden}");
        assert!(forbidden.contains("Manage Providers"), "unexpected: {forbidden}");
    }

    #[tokio::test]
    async fn mock_server_rejects_bad_key_then_returns_a_sanitized_suggestion() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        tokio::spawn(async move {
            for attempt in 0..2 {
                let (mut socket, _) = listener.accept().await.expect("accept");
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let read = socket.read(&mut chunk).await.expect("read");
                    if read == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..read]);
                    if let Some(head_end) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&raw[..head_end]).to_ascii_lowercase();
                        let length = head
                            .lines()
                            .find_map(|line| line.strip_prefix("content-length:"))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if raw.len() >= head_end + 4 + length {
                            break;
                        }
                    }
                    assert!(raw.len() < 65_536, "request head or body never completed");
                }
                let request = String::from_utf8_lossy(&raw).to_string();
                assert!(request.starts_with("POST /v1/chat/completions"));
                assert!(request
                    .to_ascii_lowercase()
                    .contains(&format!("authorization: bearer {FAKE_TOKEN}")));

                let body_start = request.find("\r\n\r\n").map(|idx| idx + 4).unwrap_or(0);
                let body: Value = serde_json::from_str(&request[body_start..]).expect("json body");
                let mut keys: Vec<&str> = body
                    .as_object()
                    .expect("payload object")
                    .keys()
                    .map(String::as_str)
                    .collect();
                keys.sort_unstable();
                assert_eq!(keys, vec!["max_tokens", "messages", "model", "stream"]);

                let (status, body) = if attempt == 0 {
                    ("401 Unauthorized", r#"{"error":{"message":"bad key"}}"#.to_string())
                } else {
                    (
                        "200 OK",
                        r#"{"model":"Qwen3.8-Flash-Next","choices":[{"message":{"content":"  a red kite over the sea  "}}]}"#
                            .to_string(),
                    )
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket
                    .write_all(response.as_bytes())
                    .await
                    .expect("write");
            }
        });

        let base = Url::parse(&format!("http://{addr}")).expect("url");
        let token = SecretToken::new(FAKE_TOKEN.to_string());
        let request = PromptImproveRequest {
            base_url: None,
            text_model: Some("auto".to_string()),
            messages: two_messages(),
            request_id: 7,
        };

        let error = improve_prompt_with_token(&base, &token, request.clone())
            .await
            .expect_err("401 must fail");
        assert!(error.contains("401"), "unexpected: {error}");
        assert!(!error.contains(FAKE_TOKEN), "token leaked: {error}");

        let response = improve_prompt_with_token(&base, &token, request)
            .await
            .expect("second call succeeds");
        assert_eq!(response.suggestion, "a red kite over the sea");
        assert_eq!(response.model, "Qwen3.8-Flash-Next");
        assert_eq!(response.request_id, 7);
    }

    #[tokio::test]
    async fn caps_an_oversized_chunked_response_with_no_content_length() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut raw = Vec::new();
            let mut buffer = [0u8; 4096];
            while !raw.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = socket.read(&mut buffer).await.expect("read");
                if read == 0 {
                    break;
                }
                raw.extend_from_slice(&buffer[..read]);
            }
            let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            if socket.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            let piece = vec![b'x'; 64 * 1024];
            let mut frame = format!("{:x}\r\n", piece.len()).into_bytes();
            frame.extend_from_slice(&piece);
            frame.extend_from_slice(b"\r\n");
            for _ in 0..8 {
                // The client stops reading once the cap fires; a closed socket here is expected.
                if socket.write_all(&frame).await.is_err() {
                    return;
                }
            }
            let _ = socket.write_all(b"0\r\n\r\n").await;
        });

        let base = Url::parse(&format!("http://{addr}")).expect("url");
        let token = SecretToken::new(FAKE_TOKEN.to_string());
        let request = PromptImproveRequest {
            base_url: None,
            text_model: None,
            messages: two_messages(),
            request_id: 11,
        };

        let error = improve_prompt_with_token(&base, &token, request)
            .await
            .expect_err("an oversized chunked body must be rejected");
        assert_eq!(error, "FreeLLMAPI response was too large.");
        assert!(!error.contains(FAKE_TOKEN), "token leaked: {error}");
    }

    #[tokio::test]
    async fn does_not_follow_a_redirect_that_would_carry_the_bearer_token() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");

        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut raw = Vec::new();
            let mut buffer = [0u8; 4096];
            while !raw.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = socket.read(&mut buffer).await.expect("read");
                if read == 0 {
                    break;
                }
                raw.extend_from_slice(&buffer[..read]);
            }
            let response = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/v1/chat/completions\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = socket.write_all(response.as_bytes()).await;
        });

        let base = Url::parse(&format!("http://{addr}")).expect("url");
        let token = SecretToken::new(FAKE_TOKEN.to_string());
        let request = PromptImproveRequest {
            base_url: None,
            text_model: None,
            messages: two_messages(),
            request_id: 12,
        };

        let error = improve_prompt_with_token(&base, &token, request)
            .await
            .expect_err("a redirect must not be followed");
        assert!(error.contains("302"), "unexpected: {error}");
        assert!(!error.contains(FAKE_TOKEN), "token leaked: {error}");
    }
}
