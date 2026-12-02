use serde::Serialize;
use serde_json::Value;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use zeroize::Zeroize;

/// Secret wrapper that redacts Debug output and zeroizes memory on drop.
#[derive(Clone)]
pub struct SecretToken(String);

impl SecretToken {
    pub fn new(raw: String) -> Self {
        Self(raw.trim().to_string())
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretToken(<redacted>)")
    }
}

impl Drop for SecretToken {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenStatus {
    pub configured: bool,
    pub source: String,
    pub keyring_available: bool,
}

pub struct CredentialSpec {
    pub service: &'static str,
    pub user: &'static str,
    pub fallback_filename: &'static str,
    pub json_field: &'static str,
    pub env_vars: &'static [(&'static str, &'static str)],
}

pub const CIVITAI_SPEC: CredentialSpec = CredentialSpec {
    service: "perchance-t2i-desktop.civitai",
    user: "api_key",
    fallback_filename: "civitai_credentials.json",
    json_field: "civitai_api_key",
    env_vars: &[("CIVITAI_API_TOKEN", "env_civitai_api_token")],
};

fn fallback_token_file(app: &AppHandle, spec: &CredentialSpec) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("Failed to resolve local data dir: {e}"))?;
    Ok(dir.join(spec.fallback_filename))
}

fn read_fallback_token(path: &Path, json_field: &str) -> Option<SecretToken> {
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let token = val.get(json_field)?.as_str()?.trim().to_string();
    if token.is_empty() {
        None
    } else {
        Some(SecretToken::new(token))
    }
}

fn write_fallback_token(path: &Path, json_field: &str, token: &SecretToken) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create credential dir: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::json!({ json_field: token.expose() }).to_string();
    fs::write(&tmp, body).map_err(|e| format!("Failed to write temp credential file: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("Failed to commit credential file: {e}"))?;
    Ok(())
}

fn remove_fallback_token(path: &Path) {
    if path.exists() {
        let _ = fs::remove_file(path);
    }
}

fn keyring_entry(spec: &CredentialSpec) -> Result<keyring::Entry, String> {
    keyring::Entry::new(spec.service, spec.user)
        .map_err(|e| format!("Credential Manager unavailable: {e}"))
}

pub fn resolve_token(app: &AppHandle, spec: &CredentialSpec) -> Option<(SecretToken, &'static str)> {
    if let Ok(entry) = keyring_entry(spec) {
        if let Ok(pw) = entry.get_password() {
            let tok = SecretToken::new(pw);
            if !tok.is_empty() {
                return Some((tok, "credential_manager"));
            }
        }
    }

    if let Ok(path) = fallback_token_file(app, spec) {
        if let Some(tok) = read_fallback_token(&path, spec.json_field) {
            return Some((tok, "config_file"));
        }
    }

    for &(env_key, source_name) in spec.env_vars {
        if let Ok(val) = std::env::var(env_key) {
            let tok = SecretToken::new(val);
            if !tok.is_empty() {
                return Some((tok, source_name));
            }
        }
    }

    None
}

pub fn get_token_status(app: &AppHandle, spec: &CredentialSpec) -> TokenStatus {
    let keyring_ok = keyring_entry(spec).is_ok();
    match resolve_token(app, spec) {
        Some((_, source)) => TokenStatus {
            configured: true,
            source: source.to_string(),
            keyring_available: keyring_ok,
        },
        None => TokenStatus {
            configured: false,
            source: "none".to_string(),
            keyring_available: keyring_ok,
        },
    }
}

pub fn set_token(app: &AppHandle, spec: &CredentialSpec, raw: String) -> Result<TokenStatus, String> {
    let secret = SecretToken::new(raw);
    if secret.is_empty() {
        return Err("Token cannot be empty.".to_string());
    }

    let fallback_path = fallback_token_file(app, spec)?;
    if let Ok(entry) = keyring_entry(spec) {
        if entry.set_password(secret.expose()).is_ok() {
            remove_fallback_token(&fallback_path);
            return Ok(TokenStatus {
                configured: true,
                source: "credential_manager".to_string(),
                keyring_available: true,
            });
        }
    }

    write_fallback_token(&fallback_path, spec.json_field, &secret)?;
    Ok(TokenStatus {
        configured: true,
        source: "config_file".to_string(),
        keyring_available: false,
    })
}

pub fn clear_token(app: &AppHandle, spec: &CredentialSpec) -> TokenStatus {
    if let Ok(entry) = keyring_entry(spec) {
        let _ = entry.delete_credential();
    }
    if let Ok(fallback_path) = fallback_token_file(app, spec) {
        remove_fallback_token(&fallback_path);
    }
    get_token_status(app, spec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_token_redacts_debug() {
        let tok = SecretToken::new("sk_super_secret_value".to_string());
        let dbg = format!("{tok:?}");
        assert!(!dbg.contains("sk_super_secret_value"));
        assert!(dbg.contains("<redacted>"));
    }
}
