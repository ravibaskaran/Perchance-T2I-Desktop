use crate::secrets::{
    clear_token, get_token_status, resolve_token, set_token, CredentialSpec, TokenStatus,
};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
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
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollinationsGenerateResponse {
    pub base64: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollinationsModelEntry {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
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
    let mut out = Vec::new();
    if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(id) = item.as_str() {
                out.push(PollinationsModelEntry {
                    id: id.to_string(),
                    name: id.to_string(),
                    description: None,
                });
            } else if let Some(obj) = item.as_object() {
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
                let desc = obj
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                out.push(PollinationsModelEntry {
                    name: id.clone(),
                    id,
                    description: desc,
                });
            }
        }
    }
    Ok(out)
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

    #[test]
    fn builds_pollinations_url_with_safe_false_and_negative_prompt() {
        let req = PollinationsGenerateRequest {
            prompt: "mountain sunset, 8k".to_string(),
            negative_prompt: Some("blurry, text".to_string()),
            model: "black-forest-labs/flux.2-klein-4b".to_string(),
            width: 1024,
            height: 768,
            seed: 42,
            safe: false,
            nologo: true,
            enhance: false,
        };
        let url = build_pollinations_url(POLLINATIONS_GEN_BASE, &req).unwrap();
        let s = url.as_str();
        assert!(s.starts_with("https://gen.pollinations.ai/image/mountain%20sunset,%208k?"));
        assert!(s.contains("model=black-forest-labs%2Fflux.2-klein-4b"));
        assert!(s.contains("negative_prompt=blurry%2C+text") || s.contains("negative_prompt=blurry%2C%20text"));
        assert!(s.contains("safe=false"));
        assert!(s.contains("nologo=true"));
        assert!(s.contains("seed=42"));
    }
}
