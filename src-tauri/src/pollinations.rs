use crate::secrets::{
    clear_token, get_token_status, resolve_token, set_token, CredentialSpec, TokenStatus,
};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::AppHandle;
use url::Url;

pub const POLLINATIONS_GEN_BASE: &str = "https://gen.pollinations.ai";
pub const POLLINATIONS_DOWNLOAD_CAP: usize = 16 * 1024 * 1024;

pub const POLLINATIONS_SPEC: CredentialSpec = CredentialSpec {
    service: "perchance-t2i-desktop.pollinations",
    user: "api_key",
    fallback_filename: "pollinations_credentials.json",
    json_field: "pollinations_api_key",
    env_vars: &[("POLLINATIONS_API_KEY", "env_pollinations_key")],
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollinationsGenerateRequest {
    pub prompt: String,
    pub negative_prompt: Option<String>,
    pub model: String,
    pub width: u32,
    pub height: u32,
    pub seed: i64,
    pub safe: bool,
    pub nologo: bool,
    pub enhance: bool,
    #[serde(default)]
    pub reference_images: Option<Vec<String>>,
    #[serde(default)]
    pub max_reference_images: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollinationsGenerateResponse {
    pub base64: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PollinationsModelEntry {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub supports_image_input: bool,
    pub max_reference_images: Option<u32>,
}

pub fn build_pollinations_url(base: &str, req: &PollinationsGenerateRequest) -> Result<Url, String> {
    let trimmed_base = base.trim().trim_end_matches('/');
    let mut url = Url::parse(&format!("{trimmed_base}/image/"))
        .map_err(|e| format!("Invalid Pollinations base URL: {e}"))?;

    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| "Pollinations base URL cannot be a base".to_string())?;
        segs.pop_if_empty();
        segs.push(req.prompt.trim());
    }

    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("model", req.model.trim());
        qp.append_pair("width", &req.width.to_string());
        qp.append_pair("height", &req.height.to_string());
        if req.seed >= 0 {
            qp.append_pair("seed", &req.seed.to_string());
        }
        if let Some(neg) = req.negative_prompt.as_deref() {
            let neg_trimmed = neg.trim();
            if !neg_trimmed.is_empty() {
                qp.append_pair("negative_prompt", neg_trimmed);
            }
        }
        qp.append_pair("safe", if req.safe { "true" } else { "false" });
        qp.append_pair("nologo", if req.nologo { "true" } else { "false" });
        if req.enhance {
            qp.append_pair("enhance", "true");
        }
    }

    Ok(url)
}

fn normalize_edits_image_ref(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err("Reference images cannot contain empty entries.".to_string());
    }
    let has_prefix = |prefix: &str| value.get(..prefix.len()).is_some_and(|p| p.eq_ignore_ascii_case(prefix));
    if has_prefix("data:") || has_prefix("http://") || has_prefix("https://") {
        return Ok(value.to_string());
    }
    // Raw base64 from read_local_file_base64 carries no data-URL header, so sniff the bytes.
    let mime = base64::engine::general_purpose::STANDARD
        .decode(value)
        .map(|decoded| sniff_image_mime(&decoded))
        .unwrap_or_else(|_| "image/png".to_string());
    Ok(format!("data:{mime};base64,{value}"))
}

/// Body for `POST /v1/images/edits` (Pollinations OpenAPI `CreateImageEditRequest`).
pub fn build_pollinations_edits_payload(
    req: &PollinationsGenerateRequest,
) -> Result<Value, String> {
    let prompt = req.prompt.trim();
    if prompt.is_empty() {
        return Err("Prompt cannot be empty.".to_string());
    }
    let refs = req.reference_images.as_deref().unwrap_or(&[]);
    if refs.is_empty() {
        return Err("Reference images are required for Pollinations image edits.".to_string());
    }
    let cap = req.max_reference_images.unwrap_or(1).max(1) as usize;
    if refs.len() > cap {
        return Err(format!(
            "Pollinations model accepts at most {cap} reference image(s); {} provided.",
            refs.len()
        ));
    }

    let images = refs
        .iter()
        .map(|raw| normalize_edits_image_ref(raw).map(|url| json!({ "image_url": url })))
        .collect::<Result<Vec<_>, String>>()?;

    let mut payload = json!({
        "prompt": prompt,
        "model": req.model.trim(),
        "size": format!("{}x{}", req.width, req.height),
        "n": 1,
        "response_format": "b64_json",
        "safe": req.safe,
        "image": images,
    });
    if req.seed >= 0 {
        payload["seed"] = json!(req.seed);
    }
    Ok(payload)
}

fn sniff_image_mime(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png".to_string()
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg".to_string()
    } else if bytes.len() > 11 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp".to_string()
    } else if bytes.starts_with(b"GIF8") {
        "image/gif".to_string()
    } else {
        "image/png".to_string()
    }
}

fn strip_base64_data_url(value: &str) -> &str {
    let trimmed = value.trim();
    if !trimmed
        .get(..5)
        .is_some_and(|p| p.eq_ignore_ascii_case("data:"))
    {
        return trimmed;
    }
    match trimmed.find(',') {
        Some(idx) if trimmed[..idx].to_ascii_lowercase().contains(";base64") => &trimmed[idx + 1..],
        _ => trimmed,
    }
}

enum EditsImage {
    Base64(String),
    Url(String),
}

/// Read `data[0]` of an OpenAI `CreateImageResponse`.
fn extract_edits_image(val: &Value) -> Option<EditsImage> {
    let first = val.get("data")?.as_array()?.first()?;
    if let Some(raw) = first.get("b64_json").and_then(|v| v.as_str()) {
        let clean = strip_base64_data_url(raw);
        if !clean.is_empty() {
            return Some(EditsImage::Base64(clean.to_string()));
        }
    }
    let url = first
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(EditsImage::Url(url.to_string()))
}

fn pollinations_error_message(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes).trim().to_string();
    let Ok(val) = serde_json::from_str::<Value>(&text) else {
        return text;
    };
    let message = val
        .get("error")
        .and_then(|e| e.get("message").and_then(|m| m.as_str()).or_else(|| e.as_str()))
        .map(str::trim);
    match message {
        Some(msg) if !msg.is_empty() => msg.to_string(),
        _ => text,
    }
}

#[tauri::command]
pub fn pollinations_token_status(app: AppHandle) -> TokenStatus {
    get_token_status(&app, &POLLINATIONS_SPEC)
}

#[tauri::command]
pub fn pollinations_set_token(app: AppHandle, token: String) -> Result<TokenStatus, String> {
    set_token(&app, &POLLINATIONS_SPEC, token)
}

#[tauri::command]
pub fn pollinations_clear_token(app: AppHandle) -> TokenStatus {
    clear_token(&app, &POLLINATIONS_SPEC)
}

fn json_array_contains_str(obj: &serde_json::Map<String, Value>, key: &str, needle: &str) -> bool {
    obj.get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .any(|item| item.as_str().map(|s| s.trim() == needle).unwrap_or(false))
        })
        .unwrap_or(false)
}

/// Parse `/image/models`: a bare string list or rich objects carrying edit capabilities.
pub fn parse_pollinations_models_json(val: &Value) -> Vec<PollinationsModelEntry> {
    let mut out = Vec::new();
    let Some(items) = val.as_array() else {
        return out;
    };
    for item in items {
        if let Some(id) = item.as_str() {
            out.push(PollinationsModelEntry {
                id: id.to_string(),
                name: id.to_string(),
                description: None,
                supports_image_input: false,
                max_reference_images: None,
            });
            continue;
        }
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("name")
            .or_else(|| obj.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if id.is_empty() {
            continue;
        }
        let description = obj
            .get("description")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let max_reference_raw = obj
            .get("max_reference_images")
            .and_then(|v| v.as_u64())
            .map(|n| n as u32);
        // Both the image modality and the edits endpoint must be advertised before we send refs.
        let supports_image_input = json_array_contains_str(obj, "input_modalities", "image")
            && json_array_contains_str(obj, "supported_endpoints", "/v1/images/edits")
            && max_reference_raw.unwrap_or(1) > 0;
        out.push(PollinationsModelEntry {
            name: id.clone(),
            id,
            description,
            supports_image_input,
            max_reference_images: if supports_image_input {
                Some(max_reference_raw.unwrap_or(1))
            } else {
                None
            },
        });
    }
    out
}

#[tauri::command]
pub async fn pollinations_list_models(app: AppHandle) -> Result<Vec<PollinationsModelEntry>, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {e}"))?;

    let mut req = client.get(format!("{POLLINATIONS_GEN_BASE}/image/models"));
    if let Some((tok, _)) = resolve_token(&app, &POLLINATIONS_SPEC) {
        req = req.bearer_auth(tok.expose());
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to fetch Pollinations models: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Pollinations models endpoint returned HTTP {status}: {text}"));
    }

    let raw_text = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read Pollinations model list: {e}"))?;
    let val: Value = serde_json::from_str(&raw_text)
        .map_err(|e| format!("Failed to parse Pollinations model list: {e}"))?;
    Ok(parse_pollinations_models_json(&val))
}

/// The URL comes from an API response, not from the user, so keep this fetcher on https and public hosts.
fn validate_edits_image_url(raw: &str) -> Result<Url, String> {
    let parsed =
        Url::parse(raw).map_err(|e| format!("Invalid Pollinations edit image URL: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("Pollinations edit image URL must use https.".to_string());
    }
    let host = parsed
        .host_str()
        .unwrap_or_default()
        .trim_start_matches('[')
        .trim_end_matches(']');
    if host.is_empty() || host.eq_ignore_ascii_case("localhost") {
        return Err("Pollinations edit image URL must target a public host.".to_string());
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
            return Err("Pollinations edit image URL must target a public host.".to_string());
        }
    }
    Ok(parsed)
}

async fn download_edits_image(
    client: &reqwest::Client,
    url: &str,
) -> Result<PollinationsGenerateResponse, String> {
    // No bearer auth here: the URL comes from the API response and may point at a CDN host.
    let target = validate_edits_image_url(url)?;
    let resp = client
        .get(target)
        .send()
        .await
        .map_err(|e| format!("Failed to download Pollinations edit image: {e}"))?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if let Some(len) = resp.content_length() {
        if len > POLLINATIONS_DOWNLOAD_CAP as u64 {
            return Err("Pollinations image response exceeded 16 MiB cap.".to_string());
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading Pollinations edit image: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "Pollinations image download returned HTTP {}",
            status.as_u16()
        ));
    }
    if bytes.is_empty() {
        return Err("Pollinations image download returned an empty body.".to_string());
    }
    if bytes.len() > POLLINATIONS_DOWNLOAD_CAP {
        return Err("Pollinations image response exceeded 16 MiB cap.".to_string());
    }

    let ct_lower = content_type.to_lowercase();
    let mime_type = if ct_lower.starts_with("image/") {
        content_type
            .split(';')
            .next()
            .unwrap_or("image/png")
            .trim()
            .to_string()
    } else {
        sniff_image_mime(&bytes)
    };

    Ok(PollinationsGenerateResponse {
        base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        mime_type,
    })
}

/// `POST /v1/images/edits` path: reference images in, one image out.
async fn pollinations_edits(
    client: &reqwest::Client,
    token: &str,
    request: &PollinationsGenerateRequest,
) -> Result<PollinationsGenerateResponse, String> {
    let payload = build_pollinations_edits_payload(request)?;

    let resp = client
        .post(format!("{POLLINATIONS_GEN_BASE}/v1/images/edits"))
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(payload.to_string())
        .send()
        .await
        .map_err(|e| format!("Pollinations image edit request failed: {e}"))?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if let Some(len) = resp.content_length() {
        if len > POLLINATIONS_DOWNLOAD_CAP as u64 {
            return Err("Pollinations image response exceeded 16 MiB cap.".to_string());
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading Pollinations edit response: {e}"))?;

    if !status.is_success() {
        let message = pollinations_error_message(&bytes);
        return Err(format!(
            "Pollinations edits returned HTTP {}{}",
            status.as_u16(),
            if message.is_empty() {
                String::new()
            } else {
                format!(": {message}")
            }
        ));
    }

    if bytes.len() > POLLINATIONS_DOWNLOAD_CAP {
        return Err("Pollinations image response exceeded 16 MiB cap.".to_string());
    }

    let ct_lower = content_type.to_lowercase();
    if ct_lower.starts_with("image/") {
        return Ok(PollinationsGenerateResponse {
            base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            mime_type: content_type
                .split(';')
                .next()
                .unwrap_or("image/png")
                .trim()
                .to_string(),
        });
    }

    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Failed to parse Pollinations edit response: {e}"))?;

    match extract_edits_image(&val) {
        Some(EditsImage::Base64(b64)) => {
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(b64.as_bytes())
                .map_err(|e| format!("Failed to decode Pollinations edit image: {e}"))?;
            Ok(PollinationsGenerateResponse {
                base64: base64::engine::general_purpose::STANDARD.encode(&decoded),
                mime_type: sniff_image_mime(&decoded),
            })
        }
        Some(EditsImage::Url(url)) => download_edits_image(client, &url).await,
        None => {
            let preview = String::from_utf8_lossy(&bytes);
            Err(format!(
                "Pollinations edit response did not contain an image ({content_type}): {}",
                preview.chars().take(240).collect::<String>()
            ))
        }
    }
}

#[tauri::command]
pub async fn pollinations_generate(
    app: AppHandle,
    request: PollinationsGenerateRequest,
) -> Result<PollinationsGenerateResponse, String> {
    if request.prompt.trim().is_empty() {
        return Err("Prompt cannot be empty.".to_string());
    }
    let token = resolve_token(&app, &POLLINATIONS_SPEC)
        .map(|(t, _)| t)
        .ok_or_else(|| {
            "Pollinations API key not configured. Add your key in Manage Models -> Pollinations Direct."
                .to_string()
        })?;

    let url = build_pollinations_url(POLLINATIONS_GEN_BASE, &request)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {e}"))?;

    if request
        .reference_images
        .as_ref()
        .map(|v| !v.is_empty())
        .unwrap_or(false)
    {
        return pollinations_edits(&client, token.expose(), &request).await;
    }

    let resp = client
        .get(url)
        .bearer_auth(token.expose())
        .send()
        .await
        .map_err(|e| format!("Pollinations request failed: {e}"))?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if let Some(len) = resp.content_length() {
        if len > POLLINATIONS_DOWNLOAD_CAP as u64 {
            return Err("Pollinations image response exceeded 16 MiB cap.".to_string());
        }
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading Pollinations response: {e}"))?;

    if !status.is_success() {
        let text = String::from_utf8_lossy(&bytes).trim().to_string();
        return Err(format!(
            "Pollinations returned HTTP {}{}",
            status.as_u16(),
            if text.is_empty() {
                String::new()
            } else {
                format!(": {text}")
            }
        ));
    }

    if bytes.len() > POLLINATIONS_DOWNLOAD_CAP {
        return Err("Pollinations image response exceeded 16 MiB cap.".to_string());
    }

    let ct_lower = content_type.to_lowercase();
    if !ct_lower.starts_with("image/") {
        let preview = String::from_utf8_lossy(&bytes);
        return Err(format!(
            "Pollinations returned non-image response ({content_type}): {}",
            preview.chars().take(240).collect::<String>()
        ));
    }

    let mime_type = content_type
        .split(';')
        .next()
        .unwrap_or("image/png")
        .trim()
        .to_string();

    Ok(PollinationsGenerateResponse {
        base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        mime_type,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_request() -> PollinationsGenerateRequest {
        PollinationsGenerateRequest {
            prompt: "mountain sunset, 8k".to_string(),
            negative_prompt: Some("blurry, text".to_string()),
            model: "black-forest-labs/flux.2-klein-4b".to_string(),
            width: 1024,
            height: 768,
            seed: 42,
            safe: false,
            nologo: true,
            enhance: false,
            reference_images: None,
            max_reference_images: None,
        }
    }

    #[test]
    fn builds_pollinations_url_with_safe_false_and_negative_prompt() {
        let req = base_request();
        let url = build_pollinations_url(POLLINATIONS_GEN_BASE, &req).unwrap();
        let s = url.as_str();
        assert!(s.starts_with("https://gen.pollinations.ai/image/mountain%20sunset,%208k?"));
        assert!(s.contains("model=black-forest-labs%2Fflux.2-klein-4b"));
        assert!(s.contains("negative_prompt=blurry%2C+text") || s.contains("negative_prompt=blurry%2C%20text"));
        assert!(s.contains("safe=false"));
        assert!(s.contains("nologo=true"));
        assert!(s.contains("seed=42"));
    }

    #[test]
    fn parses_model_capabilities_from_image_modality_and_edits_endpoint() {
        let payload = json!([
            "flux",
            {
                "name": "tongyi-mai/z-image-turbo",
                "input_modalities": ["text"],
                "supported_endpoints": ["/image/{prompt}"]
            },
            {
                "name": "black-forest-labs/flux.1-schnell",
                "input_modalities": ["text"],
                "supported_endpoints": ["/image/{prompt}"]
            },
            {
                "name": "recraft/recraft-v4.1-pro-vector",
                "input_modalities": ["image", "text"],
                "supported_endpoints": ["/v1/images/edits"],
                "max_reference_images": 0
            },
            {
                "name": "black-forest-labs/flux.2-klein-4b",
                "description": "Modern fast Flux 2",
                "input_modalities": ["text", "image"],
                "supported_endpoints": ["/image/{prompt}", "/v1/images/edits"],
                "max_reference_images": 10
            },
            {
                "name": "black-forest-labs/flux.1-kontext-pro",
                "input_modalities": ["image", "text"],
                "supported_endpoints": ["/v1/images/edits"]
            }
        ]);

        let parsed = parse_pollinations_models_json(&payload);
        let ids: Vec<&str> = parsed.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "flux",
                "tongyi-mai/z-image-turbo",
                "black-forest-labs/flux.1-schnell",
                "recraft/recraft-v4.1-pro-vector",
                "black-forest-labs/flux.2-klein-4b",
                "black-forest-labs/flux.1-kontext-pro",
            ]
        );

        let by_id = |id: &str| {
            parsed
                .iter()
                .find(|m| m.id == id)
                .unwrap_or_else(|| panic!("missing model {id}"))
                .clone()
        };

        assert!(!by_id("flux").supports_image_input);
        assert_eq!(by_id("flux").max_reference_images, None);
        assert!(!by_id("tongyi-mai/z-image-turbo").supports_image_input);
        assert!(!by_id("black-forest-labs/flux.1-schnell").supports_image_input);

        let zero_cap = by_id("recraft/recraft-v4.1-pro-vector");
        assert!(!zero_cap.supports_image_input);
        assert_eq!(zero_cap.max_reference_images, None);

        let klein = by_id("black-forest-labs/flux.2-klein-4b");
        assert!(klein.supports_image_input);
        assert_eq!(klein.max_reference_images, Some(10));
        assert_eq!(klein.description.as_deref(), Some("Modern fast Flux 2"));

        let kontext = by_id("black-forest-labs/flux.1-kontext-pro");
        assert!(kontext.supports_image_input);
        assert_eq!(kontext.max_reference_images, Some(1));
    }

    #[test]
    fn builds_edits_payload_with_wrapped_reference_images() {
        let mut req = base_request();
        req.prompt = "  keep the pose, change outfit  ".to_string();
        req.reference_images = Some(vec![
            "iVBORw0KGgo=".to_string(),
            "data:image/webp;base64,UklGRg==".to_string(),
        ]);
        req.max_reference_images = Some(2);

        let payload = build_pollinations_edits_payload(&req).expect("payload builds");
        assert_eq!(payload["prompt"], "keep the pose, change outfit");
        assert_eq!(payload["model"], "black-forest-labs/flux.2-klein-4b");
        assert_eq!(payload["size"], "1024x768");
        assert_eq!(payload["n"], 1);
        assert_eq!(payload["response_format"], "b64_json");
        assert_eq!(payload["safe"], false);
        assert_eq!(payload["seed"], 42);
        let images = payload["image"].as_array().expect("image array");
        assert_eq!(images.len(), 2);
        assert_eq!(
            images[0]["image_url"],
            "data:image/png;base64,iVBORw0KGgo="
        );
        assert_eq!(
            images[1]["image_url"],
            "data:image/webp;base64,UklGRg=="
        );
    }

    #[test]
    fn edits_image_url_guard_blocks_non_https_and_local_targets() {
        assert!(validate_edits_image_url("https://cdn.pollinations.ai/out.png").is_ok());
        assert!(validate_edits_image_url("https://93.184.216.34/out.png").is_ok());
        for bad in [
            "http://cdn.pollinations.ai/out.png",
            "file:///C:/out.png",
            "https://localhost/out.png",
            "https://LOCALHOST:8443/out.png",
            "https://127.0.0.1/out.png",
            "https://[::1]/out.png",
            "https://0.0.0.0/out.png",
            "https://224.0.0.1/out.png",
            "not a url",
        ] {
            assert!(
                validate_edits_image_url(bad).is_err(),
                "should reject {bad}"
            );
        }
    }

    #[test]
    fn raw_base64_reference_images_sniff_their_mime() {
        let mut req = base_request();
        req.reference_images = Some(vec!["/9j/".to_string()]);
        let payload = build_pollinations_edits_payload(&req).expect("payload builds");
        assert_eq!(
            payload["image"][0]["image_url"],
            "data:image/jpeg;base64,/9j/"
        );

        let mut undecodable = base_request();
        undecodable.reference_images = Some(vec!["not base64!!".to_string()]);
        let payload = build_pollinations_edits_payload(&undecodable).expect("payload builds");
        assert_eq!(
            payload["image"][0]["image_url"],
            "data:image/png;base64,not base64!!"
        );
    }

    #[test]
    fn edits_payload_omits_seed_when_negative() {
        let mut req = base_request();
        req.seed = -1;
        req.reference_images = Some(vec!["https://example.com/ref.png".to_string()]);
        let payload = build_pollinations_edits_payload(&req).expect("payload builds");
        assert!(payload.get("seed").is_none());
        assert_eq!(payload["image"][0]["image_url"], "https://example.com/ref.png");
    }

    #[test]
    fn edits_payload_enforces_reference_cap_and_required_fields() {
        let mut req = base_request();
        req.reference_images = Some(vec!["a".to_string(), "b".to_string()]);
        let err = build_pollinations_edits_payload(&req).expect_err("cap of 1 must reject two refs");
        assert!(err.contains("at most 1 reference image"), "unexpected: {err}");

        req.max_reference_images = Some(2);
        assert!(build_pollinations_edits_payload(&req).is_ok());

        req.prompt = "   ".to_string();
        assert!(build_pollinations_edits_payload(&req).is_err());

        req.prompt = "valid".to_string();
        req.reference_images = Some(vec![]);
        assert!(build_pollinations_edits_payload(&req).is_err());

        req.reference_images = Some(vec!["a".to_string(), "  ".to_string()]);
        assert!(build_pollinations_edits_payload(&req).is_err());
    }

    #[test]
    fn extracts_and_sniffs_edit_images() {
        let json_response = json!({
            "data": [{ "b64_json": "data:image/png;base64,iVBORw0KGgo=" }]
        });
        match extract_edits_image(&json_response) {
            Some(EditsImage::Base64(b64)) => assert_eq!(b64, "iVBORw0KGgo="),
            _ => panic!("expected base64 image"),
        }

        let url_response = json!({ "data": [{ "url": " https://cdn.example.com/out.png " }] });
        match extract_edits_image(&url_response) {
            Some(EditsImage::Url(url)) => assert_eq!(url, "https://cdn.example.com/out.png"),
            _ => panic!("expected url image"),
        }

        assert!(extract_edits_image(&json!({ "data": [] })).is_none());
        assert_eq!(sniff_image_mime(&[0x89, b'P', b'N', b'G', 0]), "image/png");
        assert_eq!(sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0]), "image/jpeg");
        assert_eq!(
            sniff_image_mime(b"RIFF\0\0\0\0WEBPVP8 "),
            "image/webp"
        );
    }

    #[test]
    fn reads_pollinations_error_message_from_json_or_text() {
        assert_eq!(
            pollinations_error_message(br#"{"error":{"message":"bad image"}}"#),
            "bad image"
        );
        assert_eq!(pollinations_error_message(b"plain failure"), "plain failure");
    }
}
