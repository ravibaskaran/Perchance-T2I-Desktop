use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

mod freellm;
mod colab_api;
mod colab_kernel;
mod google_oauth;
mod moss;
mod png_meta;
mod pollinations;
mod prompt_improve;
mod secrets;

fn default_preserve_metadata() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpscaleRequest {
    id: String,
    input_base64: String,
    scale: u32,
    model: String,
    tile_size: Option<String>,
    gpu_id: Option<String>,
    threads: Option<String>,
    tta: bool,
    #[serde(default = "default_preserve_metadata")]
    preserve_metadata: bool,
}

#[derive(Debug, Serialize)]
struct UpscaleResponse {
    output_base64: String,
}

#[derive(Debug, Serialize, Clone)]
struct ProgressPayload {
    id: String,
    progress: u32,
    message: String,
}

fn extract_progress(line: &str) -> Option<u32> {
    if let Some(percent_pos) = line.find('%') {
        let bytes = line.as_bytes();
        let mut start = percent_pos;
        while start > 0 && (bytes[start - 1].is_ascii_digit() || bytes[start - 1] == b'.') {
            start -= 1;
        }
        if start < percent_pos {
            if let Ok(value) = line[start..percent_pos].parse::<f32>() {
                return Some(value.round().clamp(0.0, 100.0) as u32);
            }
        }
    }
    None
}

fn for_each_line<R: BufRead>(
    reader: R,
    mut handle_line: impl FnMut(String),
) -> std::io::Result<()> {
    for line in reader.lines() {
        handle_line(line?);
    }
    Ok(())
}

fn temp_file_path(prefix: &str, extension: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|v| v.as_millis())
        .unwrap_or(0);
    let filename = format!("{prefix}-{stamp}.{extension}");
    std::env::temp_dir().join(filename)
}

fn resolve_realesrgan_paths(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Failed to resolve resource dir: {e}"))?;
    let base_dir = resource_dir.join("realesrgan");
    let exe_path = base_dir.join("realesrgan.exe");
    let models_dir = base_dir.join("models");
    if exe_path.exists() {
        return Ok((strip_unc_prefix(&exe_path), strip_unc_prefix(&models_dir)));
    }

    let fallback_base = std::env::current_dir()
        .map_err(|e| format!("Failed to resolve current dir: {e}"))?
        .join("..")
        .join("public")
        .join("realesrgan");
    let fallback_exe = fallback_base.join("realesrgan.exe");
    let fallback_models = fallback_base.join("models");
    if fallback_exe.exists() {
        return Ok((
            strip_unc_prefix(&fallback_exe),
            strip_unc_prefix(&fallback_models),
        ));
    }

    Err(format!(
        "RealESRGAN executable not found at {exe_path:?} or {fallback_exe:?}"
    ))
}

fn strip_unc_prefix(path: &Path) -> PathBuf {
    let value = path.to_string_lossy();
    if let Some(stripped) = value.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

fn cleanup_temp_file(path: &Path) {
    if let Err(err) = fs::remove_file(path) {
        eprintln!("Failed to remove temp file {path:?}: {err}");
    }
}

#[tauri::command]
async fn run_realesrgan(
    app: AppHandle,
    request: UpscaleRequest,
) -> Result<UpscaleResponse, String> {
    if !cfg!(target_os = "windows") {
        return Err("RealESRGAN upscale is supported on Windows only".to_string());
    }

    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (exe_path, models_dir) = resolve_realesrgan_paths(&app_handle)?;
        let input_path = temp_file_path("realesrgan-input", "png");
        let output_path = temp_file_path("realesrgan-output", "png");

        let input_bytes = base64::engine::general_purpose::STANDARD
            .decode(request.input_base64.as_bytes())
            .map_err(|e| format!("Failed to decode base64 input: {e}"))?;
        let preserved_chunks = if request.preserve_metadata {
            png_meta::read_png_text_chunks(&input_bytes).unwrap_or_default()
        } else {
            Vec::new()
        };
        fs::write(&input_path, input_bytes)
            .map_err(|e| format!("Failed to write temp input file: {e}"))?;

        let input_path = strip_unc_prefix(&input_path);
        let output_path = strip_unc_prefix(&output_path);
        let models_dir = strip_unc_prefix(&models_dir);

        let mut command = Command::new(&exe_path);
        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000);
        command
            .arg("-i")
            .arg(&input_path)
            .arg("-o")
            .arg(&output_path)
            .arg("-s")
            .arg(request.scale.to_string())
            .arg("-n")
            .arg(&request.model)
            .arg("-m")
            .arg(models_dir)
            .arg("-f")
            .arg("png");

        if let Some(tile_size) = request.tile_size.as_ref() {
            if !tile_size.trim().is_empty() && tile_size != "0" {
                command.arg("-t").arg(tile_size);
            }
        }
        if let Some(gpu_id) = request.gpu_id {
            if gpu_id != "auto" && !gpu_id.is_empty() {
                command.arg("-g").arg(gpu_id);
            }
        }
        if let Some(threads) = request.threads.as_ref() {
            if !threads.trim().is_empty() {
                command.arg("-j").arg(threads);
            }
        }
        if request.tta {
            command.arg("-x");
        }

        command.stdout(Stdio::piped()).stderr(Stdio::piped());

        println!("[realesrgan] command: {:?}", command);

        let mut child = command
            .spawn()
            .map_err(|e| format!("Failed to launch RealESRGAN: {e}"))?;

        let request_id = request.id.clone();
        let request_id_err = request_id.clone();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let app_handle_stdout = app_handle.clone();
        let app_handle_stderr = app_handle.clone();

        let stdout_task = std::thread::spawn(move || {
            if let Some(stdout) = stdout {
                let reader = BufReader::new(stdout);
                for_each_line(reader, |line| {
                    println!("[realesrgan][stdout] {line}");
                    if let Some(progress) = extract_progress(&line) {
                        let _ = app_handle_stdout.emit(
                            "realesrgan-progress",
                            ProgressPayload {
                                id: request_id.clone(),
                                progress,
                                message: line.clone(),
                            },
                        );
                    }
                })?;
            }
            Ok::<_, std::io::Error>(())
        });

        let stderr_task = std::thread::spawn(move || {
            if let Some(stderr) = stderr {
                let reader = BufReader::new(stderr);
                for_each_line(reader, |line| {
                    eprintln!("[realesrgan][stderr] {line}");
                    if let Some(progress) = extract_progress(&line) {
                        let _ = app_handle_stderr.emit(
                            "realesrgan-progress",
                            ProgressPayload {
                                id: request_id_err.clone(),
                                progress,
                                message: line.clone(),
                            },
                        );
                    }
                })?;
            }
            Ok::<_, std::io::Error>(())
        });

        let status = child
            .wait()
            .map_err(|e| format!("Failed to wait for RealESRGAN: {e}"))?;

        let stdout_result = stdout_task
            .join()
            .map_err(|_| "RealESRGAN stdout reader thread panicked".to_string())
            .and_then(|result| {
                result.map_err(|error| format!("Failed to read RealESRGAN stdout: {error}"))
            });
        let stderr_result = stderr_task
            .join()
            .map_err(|_| "RealESRGAN stderr reader thread panicked".to_string())
            .and_then(|result| {
                result.map_err(|error| format!("Failed to read RealESRGAN stderr: {error}"))
            });

        if !status.success() {
            cleanup_temp_file(&input_path);
            cleanup_temp_file(&output_path);
            return Err(format!("RealESRGAN exited with status: {status}"));
        }

        if let Err(error) = stdout_result {
            cleanup_temp_file(&input_path);
            cleanup_temp_file(&output_path);
            return Err(error);
        }

        if let Err(error) = stderr_result {
            cleanup_temp_file(&input_path);
            cleanup_temp_file(&output_path);
            return Err(error);
        }

        let mut output_bytes =
            fs::read(&output_path).map_err(|e| format!("Failed to read output file: {e}"))?;
        cleanup_temp_file(&input_path);
        cleanup_temp_file(&output_path);

        if !preserved_chunks.is_empty() {
            if let Ok(with_meta) = png_meta::insert_png_text_chunks(&output_bytes, &preserved_chunks) {
                output_bytes = with_meta;
            }
        }

        let output_base64 = base64::engine::general_purpose::STANDARD.encode(output_bytes);
        Ok(UpscaleResponse { output_base64 })
    })
    .await
    .map_err(|e| format!("RealESRGAN task failed: {e}"))?
}

#[derive(Debug, Serialize)]
struct GpuInfo {
    id: u32,
    name: String,
}

#[tauri::command]
async fn get_realesrgan_gpus(app: AppHandle) -> Result<Vec<GpuInfo>, String> {
    if !cfg!(target_os = "windows") {
        return Ok(vec![]);
    }

    // Try to resolve paths - if this fails, we can't run the exe
    let (exe_path, _) = match resolve_realesrgan_paths(&app) {
        Ok(p) => p,
        Err(_) => return Ok(vec![]), // Return empty if tool not found instead of erroring
    };

    // Run with -i and -o dummy paths and -g -1 (which usually lists GPUs and exits? Or errors?)
    // Using -h is the safest "list and exit"
    let mut cmd = Command::new(&exe_path);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x08000000);

    let output = cmd
        .arg("-h")
        .output()
        .map_err(|e| format!("Failed to run RealESRGAN for info: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    // Combine both outputs for search
    let full_output = format!("{}\n{}", stdout, stderr);

    let mut gpus = Vec::new();

    for line in full_output.lines() {
        let line = line.trim();
        // Line format typically: "[0] NVIDIA GeForce RTX 3080"
        // Check for start with [
        if let Some(start_bracket) = line.find('[') {
            // ensure it's at start (ignoring some whitespace/control chars?)
            if start_bracket > 2 {
                continue;
            }

            if let Some(end_bracket) = line[start_bracket..].find(']') {
                let absolute_end = start_bracket + end_bracket;
                let id_str = &line[start_bracket + 1..absolute_end];

                if let Ok(id) = id_str.parse::<u32>() {
                    let name = line[absolute_end + 1..].trim();
                    if !name.is_empty() {
                        // Avoid duplicates
                        if !gpus.iter().any(|g: &GpuInfo| g.id == id) {
                            gpus.push(GpuInfo {
                                id,
                                name: name.to_string(),
                            });
                        }
                    }
                }
            }
        }
    }

    Ok(gpus)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CustomHttpRequest {
    url: String,
    method: String,
    headers: std::collections::HashMap<String, String>,
    body: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CustomHttpResponse {
    status: u16,
    status_text: String,
    ok: bool,
    content_type: String,
    body_base64: String,
    body_text: Option<String>,
}

/// Execute an HTTP request from Rust so local/external APIs without CORS headers work in WebView.
#[tauri::command]
async fn custom_http_request(request: CustomHttpRequest) -> Result<CustomHttpResponse, String> {
    let is_loopback = url::Url::parse(&request.url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h == "::1"))
        .unwrap_or(false);

    let mut builder = tauri_plugin_http::reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(1800));
    if is_loopback {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {e}"))?;

    let method_str = request.method.trim().to_uppercase();
    let method = tauri_plugin_http::reqwest::Method::from_bytes(method_str.as_bytes())
        .unwrap_or(tauri_plugin_http::reqwest::Method::POST);

    let mut req_builder = client.request(method.clone(), &request.url);
    for (key, value) in &request.headers {
        if !key.trim().is_empty() {
            req_builder = req_builder.header(key.trim(), value);
        }
    }

    if method != tauri_plugin_http::reqwest::Method::GET
        && method != tauri_plugin_http::reqwest::Method::HEAD
    {
        if let Some(body) = request.body {
            req_builder = req_builder.body(body);
        }
    }

    let response = req_builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {e}"))?;

    let status = response.status();
    let status_code = status.as_u16();
    let status_text = status.canonical_reason().unwrap_or("").to_string();
    let ok = status.is_success();
    let content_type = response
        .headers()
        .get(tauri_plugin_http::reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("Failed to read response body: {e}"))?;

    let body_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let ct_lower = content_type.to_lowercase();
    let is_text_like = ct_lower.contains("json")
        || ct_lower.contains("text")
        || ct_lower.contains("xml")
        || ct_lower.contains("html");
    let body_text = if is_text_like || bytes.len() < 512_000 {
        String::from_utf8(bytes.to_vec()).ok()
    } else {
        None
    };

    Ok(CustomHttpResponse {
        status: status_code,
        status_text,
        ok,
        content_type,
        body_base64,
        body_text,
    })
}

/// Read a local image file from disk and return its Base64-encoded bytes.
#[tauri::command]
async fn read_local_file_base64(path: String) -> Result<String, String> {
    let trimmed = path.trim();
    let normalized = if let Some(rest) = trimmed.strip_prefix("file:///") {
        if cfg!(target_os = "windows") {
            rest.to_string()
        } else {
            format!("/{rest}")
        }
    } else if let Some(rest) = trimmed.strip_prefix("file://") {
        rest.to_string()
    } else {
        trimmed.to_string()
    };

    let target_path = Path::new(&normalized);
    let bytes = fs::read(target_path)
        .map_err(|e| format!("Failed to read local file '{}': {e}", target_path.display()))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

pub const MAX_SAMPLE_FOLDER_IMAGES: usize = 64;
pub const MAX_SAMPLE_IMAGE_BYTES: u64 = 16 * 1024 * 1024;

/// One reference image discovered in a user-picked sample folder.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleFolderImageEntry {
    pub path: String,
    pub file_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base64: Option<String>,
}

fn sample_image_mime_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn list_sample_folder_images_blocking(
    folder_path: &str,
    include_base64: bool,
) -> Result<Vec<SampleFolderImageEntry>, String> {
    let trimmed = folder_path.trim();
    if trimmed.is_empty() {
        return Err("Sample folder path cannot be empty.".to_string());
    }
    let dir = Path::new(trimmed);
    if !dir.is_dir() {
        return Err(format!("Sample folder not found: '{}'", dir.display()));
    }

    let mut candidates: Vec<(String, PathBuf, &'static str, u64)> = Vec::new();
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read sample folder '{}': {e}", dir.display()))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(mime_type) = sample_image_mime_type(&path) else {
            continue;
        };
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        if size_bytes == 0 || size_bytes > MAX_SAMPLE_IMAGE_BYTES {
            continue;
        }
        candidates.push((file_name.to_string(), path, mime_type, size_bytes));
    }

    candidates.sort_by(|a, b| (a.0.to_lowercase(), &a.0).cmp(&(b.0.to_lowercase(), &b.0)));
    candidates.truncate(MAX_SAMPLE_FOLDER_IMAGES);

    let mut out = Vec::with_capacity(candidates.len());
    for (file_name, path, mime_type, size_bytes) in candidates {
        let base64 = if include_base64 {
            let bytes = fs::read(&path)
                .map_err(|e| format!("Failed to read sample image '{}': {e}", path.display()))?;
            Some(base64::engine::general_purpose::STANDARD.encode(bytes))
        } else {
            None
        };
        out.push(SampleFolderImageEntry {
            path: path.to_string_lossy().to_string(),
            file_name,
            mime_type: mime_type.to_string(),
            size_bytes,
            base64,
        });
    }
    Ok(out)
}

/// List supported sample images in a folder. Base64 is opt-in so a folder scan stays instant.
#[tauri::command]
async fn list_sample_folder_images(
    folder_path: String,
    include_base64: Option<bool>,
) -> Result<Vec<SampleFolderImageEntry>, String> {
    list_sample_folder_images_blocking(&folder_path, include_base64.unwrap_or(false))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(moss::MossRuntimeState::default())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            run_realesrgan,
            get_realesrgan_gpus,
            custom_http_request,
            read_local_file_base64,
            list_sample_folder_images,
            moss::moss_token_status,
            moss::moss_set_token,
            moss::moss_clear_token,
            moss::moss_cancel,
            moss::moss_ping,
            moss::moss_inspect_space,
            moss::moss_generate,
            pollinations::pollinations_token_status,
            pollinations::pollinations_set_token,
            pollinations::pollinations_clear_token,
            pollinations::pollinations_list_models,
            pollinations::pollinations_generate,
            freellm::freellm_token_status,
            freellm::freellm_set_token,
            freellm::freellm_clear_token,
            freellm::freellm_sync_media_models,
            freellm::freellm_generate,
            prompt_improve::freellm_improve_prompt,
            prompt_improve::freellm_list_text_models,
            png_meta::embed_png_metadata,
            png_meta::read_png_metadata_base64,
            png_meta::read_image_metadata_file,
            google_oauth::colab_oauth_status,
            google_oauth::colab_oauth_set_client,
            google_oauth::colab_oauth_disconnect,
            google_oauth::colab_oauth_start,
            colab_api::colab_runtime_get_state,
            colab_api::colab_runtime_start,
            colab_api::colab_runtime_stop,
            colab_api::colab_runtime_generate,
            colab_api::colab_runtime_cancel_generate,
            colab_api::colab_runtime_close_app,
            colab_api::colab_close_listener_ready
        ])
        .on_window_event(|window, event| {
            // An app-owned Colab runtime is deleted only after the user chooses it in the UI.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if colab_api::should_intercept_close(window.app_handle()) {
                    api.prevent_close();
                    let _ = window.app_handle().emit("colab-close-requested", ());
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persistent_reader_errors_are_returned_without_retrying() {
        use std::cell::Cell;
        use std::io::Read;
        use std::rc::Rc;

        struct PersistentErrorReader {
            attempts: Rc<Cell<usize>>,
        }

        impl Read for PersistentErrorReader {
            fn read(&mut self, _buffer: &mut [u8]) -> std::io::Result<usize> {
                let attempt = self.attempts.get();
                self.attempts.set(attempt + 1);
                if attempt < 3 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        "injected persistent read error",
                    ))
                } else {
                    Ok(0)
                }
            }
        }

        let attempts = Rc::new(Cell::new(0));
        let reader = BufReader::new(PersistentErrorReader {
            attempts: Rc::clone(&attempts),
        });
        let error = for_each_line(reader, |_| {}).expect_err("reader error must be returned");

        assert_eq!(error.kind(), std::io::ErrorKind::Other);
        assert_eq!(attempts.get(), 1, "stop after the first read error");
    }

    #[test]
    fn transient_reader_error_stops_progress_forwarding_and_is_returned() {
        use std::cell::Cell;
        use std::io::Read;
        use std::rc::Rc;

        struct ErrorThenDataReader {
            attempts: Rc<Cell<usize>>,
            step: u8,
        }

        impl Read for ErrorThenDataReader {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                self.attempts.set(self.attempts.get() + 1);
                match self.step {
                    0 => {
                        self.step = 1;
                        let prefix = b"40% complete\n50";
                        buffer[..prefix.len()].copy_from_slice(prefix);
                        Ok(prefix.len())
                    }
                    1 => {
                        self.step = 2;
                        Err(std::io::Error::new(
                            std::io::ErrorKind::Other,
                            "injected one-time read error",
                        ))
                    }
                    2 => {
                        self.step = 3;
                        let suffix = b"% complete\n60% complete\n";
                        buffer[..suffix.len()].copy_from_slice(suffix);
                        Ok(suffix.len())
                    }
                    _ => Ok(0),
                }
            }
        }

        let attempts = Rc::new(Cell::new(0));
        let reader = BufReader::with_capacity(
            64,
            ErrorThenDataReader {
                attempts: Rc::clone(&attempts),
                step: 0,
            },
        );
        let mut forwarded = Vec::new();
        let error = for_each_line(reader, |line| forwarded.push(line))
            .expect_err("read error must be returned");

        assert_eq!(error.kind(), std::io::ErrorKind::Other);
        assert_eq!(forwarded, vec!["40% complete"]);
        assert_eq!(extract_progress(&forwarded[0]), Some(40));
        assert_eq!(attempts.get(), 2, "do not resume after a read error");
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|v| v.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!("perchance-sample-{label}-{stamp}"));
            fs::create_dir_all(&dir).expect("create temp dir");
            TempDir(dir)
        }

        fn write(&self, name: &str, bytes: &[u8]) -> PathBuf {
            let path = self.0.join(name);
            fs::write(&path, bytes).expect("write temp file");
            path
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
    fn lists_sample_images_sorted_with_supported_extensions_only() {
        let dir = TempDir::new("sorted");
        dir.write("zeta.webp", b"webp-bytes");
        dir.write("Alpha.PNG", b"png-bytes");
        dir.write("beta.jpg", b"jpg-bytes");
        dir.write("gamma.jpeG", b"jpeg-bytes");
        dir.write("readme.txt", b"not an image");
        dir.write("empty.png", b"");
        fs::create_dir_all(dir.path().join("nested.png")).expect("create nested dir");

        let entries = list_sample_folder_images_blocking(&dir.path().to_string_lossy(), false)
            .expect("listing succeeds");

        let names: Vec<&str> = entries.iter().map(|e| e.file_name.as_str()).collect();
        assert_eq!(
            names,
            vec!["Alpha.PNG", "beta.jpg", "gamma.jpeG", "zeta.webp"],
            "case-insensitive name order, empty and non-image files skipped"
        );

        let mimes: Vec<&str> = entries.iter().map(|e| e.mime_type.as_str()).collect();
        assert_eq!(
            mimes,
            vec!["image/png", "image/jpeg", "image/jpeg", "image/webp"]
        );

        assert_eq!(entries[0].size_bytes, b"png-bytes".len() as u64);
        assert!(entries[0].path.ends_with("Alpha.PNG"));
        assert!(entries.iter().all(|e| e.base64.is_none()));
    }

    #[test]
    fn sample_images_carry_base64_only_when_requested() {
        let dir = TempDir::new("base64");
        dir.write("one.png", b"one-bytes");

        let without = list_sample_folder_images_blocking(&dir.path().to_string_lossy(), false)
            .expect("listing succeeds");
        assert!(without[0].base64.is_none());

        let with = list_sample_folder_images_blocking(&dir.path().to_string_lossy(), true)
            .expect("listing succeeds");
        let expected = base64::engine::general_purpose::STANDARD.encode(b"one-bytes");
        assert_eq!(with[0].base64.as_deref(), Some(expected.as_str()));
    }

    #[test]
    fn rejects_missing_or_empty_sample_folder() {
        let dir = TempDir::new("missing");
        let missing = dir.path().join("does-not-exist");
        let err = list_sample_folder_images_blocking(&missing.to_string_lossy(), false)
            .expect_err("missing directory must fail");
        assert!(err.contains("Sample folder not found"), "unexpected: {err}");

        let err = list_sample_folder_images_blocking("   ", false)
            .expect_err("blank path must fail");
        assert!(err.contains("cannot be empty"), "unexpected: {err}");
    }
}
