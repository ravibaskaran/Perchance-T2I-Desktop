use crate::secrets::{
    clear_token, get_token_status, resolve_token, set_token, TokenStatus, CIVITAI_SPEC,
};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const SHARED_COLAB_SESSION: &str = "shared-colab-gpu";
pub const DEFAULT_COLAB_SCRIPT: &str = "run_pepper0_colab_api.bat";
pub const PEPPER0_COLAB_PY: &str = "pepper0_colab_api.py";
pub const PEPPER0_COLAB_PORT: u16 = 2504;
const DEV_COLAB_REPO_FALLBACK: &str = r"E:\tmp\perchance-t2i-desktop-fork\colabimageapi";
const STARTUP_TAIL_CAP: usize = 12;

#[derive(Default)]
pub struct ColabProcessState {
    children: Arc<Mutex<HashMap<u16, Child>>>,
    log_paths: Arc<Mutex<HashMap<u16, PathBuf>>>,
}

impl ColabProcessState {
    pub fn running_ports(&self) -> Vec<u16> {
        let mut ports = Vec::new();
        if let Ok(mut guard) = self.children.lock() {
            let mut exited = Vec::new();
            for (&port, child) in guard.iter_mut() {
                match child.try_wait() {
                    Ok(Some(_)) => exited.push(port),
                    Ok(None) => ports.push(port),
                    Err(_) => exited.push(port),
                }
            }
            for port in exited {
                guard.remove(&port);
            }
        }
        ports.sort_unstable();
        ports
    }

    pub fn stop_port(&self, port: u16) -> Result<String, String> {
        let removed_child = if let Ok(mut guard) = self.children.lock() {
            guard.remove(&port)
        } else {
            None
        };

        if let Ok(mut logs) = self.log_paths.lock() {
            if let Some(path) = logs.remove(&port) {
                let _ = fs::remove_file(path);
            }
        }

        let mut killed_managed_pid: Option<u32> = None;
        if let Some(mut child) = removed_child {
            let pid = child.id();
            killed_managed_pid = Some(pid);
            #[cfg(target_os = "windows")]
            {
                let _ = Command::new("taskkill")
                    .args(["/T", "/F", "/PID", &pid.to_string()])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            let _ = child.kill();
            let _ = child.wait();
        }

        let orphaned_count = kill_orphaned_python_on_port(port);
        if let Some(pid) = killed_managed_pid {
            return Ok(format!("Stopped background Colab server on :{port} (PID {pid})."));
        }
        if orphaned_count > 0 {
            return Ok(format!("Stopped existing Colab server listener on :{port}."));
        }
        Ok(format!("No active Colab server found on :{port}."))
    }

    pub fn stop_all(&self) {
        // Sweep active Pepper0 port (2504) plus legacy ports (2505, 2506) so stray old listeners never linger.
        let mut ports: Vec<u16> = vec![PEPPER0_COLAB_PORT, 2505, 2506];
        if let Ok(guard) = self.children.lock() {
            for &p in guard.keys() {
                if !ports.contains(&p) {
                    ports.push(p);
                }
            }
        }
        for port in ports {
            let _ = self.stop_port(port);
        }
    }
}

pub fn parse_netstat_listening_pids(netstat_out: &str, port: u16) -> Vec<u32> {
    let target_v4 = format!("127.0.0.1:{port}");
    let target_any = format!("0.0.0.0:{port}");
    let mut pids = Vec::new();
    for line in netstat_out.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 5 || !parts[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        let local = parts[1];
        let state = parts[3];
        if (local == target_v4 || local == target_any) && state.eq_ignore_ascii_case("LISTENING") {
            if let Ok(pid) = parts[4].parse::<u32>() {
                if pid > 0 && !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
    }
    pids
}

fn kill_orphaned_python_on_port(port: u16) -> usize {
    #[cfg(target_os = "windows")]
    {
        let Ok(out) = Command::new("netstat")
            .args(["-ano", "-p", "TCP"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return 0;
        };
        let text = String::from_utf8_lossy(&out.stdout);
        let pids = parse_netstat_listening_pids(&text, port);
        let mut killed = 0;
        for pid in pids {
            let Ok(task_out) = Command::new("tasklist")
                .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            else {
                continue;
            };
            let task_text = String::from_utf8_lossy(&task_out.stdout).to_ascii_lowercase();
            if task_text.contains("python") {
                let _ = Command::new("taskkill")
                    .args(["/T", "/F", "/PID", &pid.to_string()])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                killed += 1;
            }
        }
        return killed;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = port;
        0
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabStartResult {
    pub port: u16,
    pub pid: Option<u32>,
    pub shared_session: bool,
    pub already_online: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabLogEvent {
    pub port: u16,
    pub line: String,
    pub ready: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabStatusEvent {
    pub port: u16,
    pub status: String,
    pub detail: String,
}

pub fn resolve_colab_script_target(script_name: &str) -> Result<(&'static str, u16), String> {
    let trimmed = script_name.trim();
    if trimmed.is_empty() || trimmed == DEFAULT_COLAB_SCRIPT {
        Ok((PEPPER0_COLAB_PY, PEPPER0_COLAB_PORT))
    } else {
        Err(format!("Unsupported Colab launch script: {trimmed}"))
    }
}

fn strip_unc_prefix(path: &Path) -> PathBuf {
    let value = path.to_string_lossy();
    if let Some(stripped) = value.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

fn is_valid_colab_repo_dir(dir: &Path) -> bool {
    dir.is_dir() && dir.join(PEPPER0_COLAB_PY).is_file()
}

fn normalize_valid_repo_dir(dir: &Path) -> PathBuf {
    fs::canonicalize(dir)
        .map(|p| strip_unc_prefix(&p))
        .unwrap_or_else(|_| strip_unc_prefix(dir))
}

fn resolve_colab_repo_dir_from_candidates(
    configured: Option<&str>,
    candidates: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(raw) = configured.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = Path::new(raw);
        if is_valid_colab_repo_dir(candidate) {
            return Some(normalize_valid_repo_dir(candidate));
        }
    }

    for candidate in candidates {
        if is_valid_colab_repo_dir(candidate) {
            return Some(normalize_valid_repo_dir(candidate));
        }
    }

    None
}

fn missing_colab_repo_message(py_script: &str, configured: Option<&str>) -> String {
    match configured.map(str::trim).filter(|s| !s.is_empty()) {
        Some(path) => format!(
            "The selected ColabImageAPI folder '{}' is missing or does not contain '{}'. Please select the folder that contains the bridge script, or restore the app's ColabImageAPI folder.",
            path, py_script
        ),
        None => format!(
            "Could not find the ColabImageAPI folder containing '{}'. Place the ColabImageAPI folder beside the app, or select its location in the app settings.",
            py_script
        ),
    }
}

fn missing_colab_python_message(python_exe: &Path, setup_script: &Path) -> String {
    format!(
        "The local Python environment is missing: '{}'. Run '{}' to set up Python 3.12+ and the bridge packages. This first-time setup needs internet access. The app does not require system-wide Python.",
        python_exe.display(),
        setup_script.display()
    )
}

pub fn resolve_colab_repo_dir(app: &AppHandle, configured: Option<&str>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("colabimageapi"));
        candidates.push(cwd.join("..").join("colabimageapi"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("colabimageapi"));
        }
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("colabimageapi"));
    }
    candidates.push(PathBuf::from(DEV_COLAB_REPO_FALLBACK));

    resolve_colab_repo_dir_from_candidates(configured, &candidates)
}

#[tauri::command]
pub fn colab_default_repo_path(app: AppHandle) -> Option<String> {
    resolve_colab_repo_dir(&app, None).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn civitai_token_status(app: AppHandle) -> TokenStatus {
    get_token_status(&app, &CIVITAI_SPEC)
}

#[tauri::command]
pub fn civitai_set_token(app: AppHandle, token: String) -> Result<TokenStatus, String> {
    set_token(&app, &CIVITAI_SPEC, token)
}

#[tauri::command]
pub fn civitai_clear_token(app: AppHandle) -> TokenStatus {
    clear_token(&app, &CIVITAI_SPEC)
}

pub fn validate_optional_colab_model(
    model_id: Option<&str>,
    variant: Option<&str>,
) -> Result<(Option<&'static str>, Option<&'static str>), String> {
    let valid_model = match model_id.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some("colab-pepper0-janku") => Some("colab-pepper0-janku"),
        Some("colab-moss-image") => Some("colab-moss-image"),
        Some(other) => return Err(format!("Unsupported Colab model id: {other}")),
    };
    let valid_variant = match variant.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some("sft") => Some("sft"),
        Some("base") => Some("base"),
        Some(other) => return Err(format!("Unsupported MOSS variant: {other}")),
    };
    Ok((valid_model, valid_variant))
}

pub fn build_colab_cli_args_with_model(
    script_path: &Path,
    shared_session: bool,
    preload_weights: bool,
    model_id: Option<&str>,
    variant: Option<&str>,
) -> Result<Vec<OsString>, String> {
    let (valid_model, valid_variant) = validate_optional_colab_model(model_id, variant)?;
    let mut args = vec![
        OsString::from("-u"),
        script_path.as_os_str().to_os_string(),
    ];
    if shared_session {
        args.push(OsString::from("--session"));
        args.push(OsString::from(SHARED_COLAB_SESSION));
        args.push(OsString::from("--keep-session"));
    }
    if preload_weights {
        args.push(OsString::from("--preload-weights"));
    }
    if let Some(m) = valid_model {
        args.push(OsString::from("--model"));
        args.push(OsString::from(m));
    }
    if valid_model == Some("colab-moss-image") {
        if let Some(v) = valid_variant {
            args.push(OsString::from("--variant"));
            args.push(OsString::from(v));
        }
    }
    Ok(args)
}

#[allow(dead_code)]
pub fn build_colab_cli_args(
    script_path: &Path,
    shared_session: bool,
    preload_weights: bool,
) -> Vec<OsString> {
    build_colab_cli_args_with_model(script_path, shared_session, preload_weights, None, None)
        .unwrap_or_default()
}

type TempLogHolder = Arc<Mutex<Option<(File, PathBuf)>>>;

fn temp_log_path_for_port(port: u16) -> PathBuf {
    std::env::temp_dir().join(format!("perchance_colab_{port}.log"))
}

fn append_temp_log(holder: &TempLogHolder, line: &str) {
    if let Ok(mut guard) = holder.lock() {
        if let Some((ref mut file, _)) = *guard {
            let _ = writeln!(file, "{line}");
        }
    }
}

fn delete_temp_log(
    holder: &TempLogHolder,
    log_paths: &Arc<Mutex<HashMap<u16, PathBuf>>>,
    port: u16,
) -> bool {
    let taken = if let Ok(mut guard) = holder.lock() {
        guard.take()
    } else {
        None
    };

    if let Ok(mut logs) = log_paths.lock() {
        logs.remove(&port);
    }

    if let Some((file, path)) = taken {
        drop(file);
        let _ = fs::remove_file(&path);
        return true;
    }
    false
}

fn is_ready_log_line(line: &str) -> bool {
    line.contains("is ready to serve") || line.contains("Uvicorn running on")
}

async fn probe_local_health(port: u16) -> bool {
    let Ok(client) = tauri_plugin_http::reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
    else {
        return false;
    };
    let url = format!("http://127.0.0.1:{port}/health");
    match client.get(url).send().await {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

fn push_tail(tail: &Arc<Mutex<VecDeque<String>>>, line: &str) {
    if let Ok(mut guard) = tail.lock() {
        if guard.len() >= STARTUP_TAIL_CAP {
            guard.pop_front();
        }
        guard.push_back(line.to_string());
    }
}

fn spawn_pipe_reader<R: std::io::Read + Send + 'static>(
    reader: R,
    app: AppHandle,
    port: u16,
    temp_log: TempLogHolder,
    log_paths: Arc<Mutex<HashMap<u16, PathBuf>>>,
    tail: Arc<Mutex<VecDeque<String>>>,
    is_stdout: bool,
    children: Arc<Mutex<HashMap<u16, Child>>>,
) {
    std::thread::spawn(move || {
        let buf = BufReader::new(reader);
        for line_res in buf.lines() {
            let Ok(line) = line_res else {
                break;
            };
            let trimmed = line.trim().to_string();
            if trimmed.is_empty() {
                continue;
            }
            push_tail(&tail, &trimmed);
            append_temp_log(&temp_log, &trimmed);

            let still_starting = temp_log.lock().map(|g| g.is_some()).unwrap_or(false);
            if is_ready_log_line(&trimmed) {
                let deleted = delete_temp_log(&temp_log, &log_paths, port);
                let _ = app.emit(
                    "colab-log",
                    ColabLogEvent {
                        port,
                        line: trimmed,
                        ready: true,
                    },
                );
                if deleted {
                    let _ = app.emit(
                        "colab-status",
                        ColabStatusEvent {
                            port,
                            status: "online".to_string(),
                            detail: format!("Colab :{port} online in background (startup log deleted)."),
                        },
                    );
                }
            } else if still_starting {
                let _ = app.emit(
                    "colab-log",
                    ColabLogEvent {
                        port,
                        line: trimmed,
                        ready: false,
                    },
                );
            }
        }

        if is_stdout {
            // Check whether child died before startup finished
            if let Ok(mut guard) = children.lock() {
                if let Some(child) = guard.get_mut(&port) {
                    if let Ok(Some(exit_status)) = child.try_wait() {
                        guard.remove(&port);
                        let deleted_early = delete_temp_log(&temp_log, &log_paths, port);
                        if deleted_early {
                            let summary = tail
                                .lock()
                                .map(|q| q.iter().cloned().collect::<Vec<_>>().join(" | "))
                                .unwrap_or_default();
                            let _ = app.emit(
                                "colab-status",
                                ColabStatusEvent {
                                    port,
                                    status: "offline".to_string(),
                                    detail: format!(
                                        "Colab :{port} exited ({exit_status}): {summary}"
                                    ),
                                },
                            );
                        }
                    }
                }
            }
        }
    });
}

#[tauri::command]
pub async fn colab_start_server(
    app: AppHandle,
    state: State<'_, ColabProcessState>,
    repo_path: Option<String>,
    script_name: Option<String>,
    shared_session: Option<bool>,
    preload_weights: Option<bool>,
    model_id: Option<String>,
    variant: Option<String>,
) -> Result<ColabStartResult, String> {
    let (py_script, port) = resolve_colab_script_target(script_name.as_deref().unwrap_or(""))?;
    let use_shared = shared_session.unwrap_or(true);
    let use_preload = preload_weights.unwrap_or(false);
    let (validated_model, validated_variant) =
        validate_optional_colab_model(model_id.as_deref(), variant.as_deref())?;

    if probe_local_health(port).await {
        return Ok(ColabStartResult {
            port,
            pid: None,
            shared_session: use_shared,
            already_online: true,
            message: format!("Colab server on :{port} is already online."),
        });
    }

    if state.running_ports().contains(&port) {
        return Ok(ColabStartResult {
            port,
            pid: None,
            shared_session: use_shared,
            already_online: false,
            message: format!("Colab server on :{port} is already starting in the background."),
        });
    }

    let dir = resolve_colab_repo_dir(&app, repo_path.as_deref())
        .ok_or_else(|| missing_colab_repo_message(py_script, repo_path.as_deref()))?;
    let script_path = dir.join(py_script);
    if !script_path.is_file() {
        return Err(format!(
            "The selected ColabImageAPI folder '{}' is missing the required bridge script '{}'. Restore the script or select the correct folder.",
            dir.display(),
            py_script,
        ));
    }

    #[cfg(target_os = "windows")]
    let python_exe = dir.join(".venv").join("Scripts").join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let python_exe = dir.join(".venv").join("bin").join("python");

    if !python_exe.is_file() {
        return Err(missing_colab_python_message(
            &python_exe,
            &dir.join("setup_venv.bat"),
        ));
    }

    let log_path = temp_log_path_for_port(port);
    let temp_file = File::create(&log_path)
        .map_err(|e| format!("Failed to create temporary startup log '{}': {e}", log_path.display()))?;
    let temp_holder: TempLogHolder = Arc::new(Mutex::new(Some((temp_file, log_path.clone()))));
    if let Ok(mut logs) = state.log_paths.lock() {
        logs.insert(port, log_path.clone());
    }

    let mut cmd = Command::new(&python_exe);
    cmd.args(build_colab_cli_args_with_model(
        &script_path,
        use_shared,
        use_preload,
        validated_model,
        validated_variant,
    )?);
    if let Some((token, _source)) = resolve_token(&app, &CIVITAI_SPEC) {
        cmd.env("CIVITAI_API_TOKEN", token.expose());
    }
    cmd.current_dir(&dir)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| {
            delete_temp_log(&temp_holder, &state.log_paths, port);
            format!(
                "Could not start the local Python bridge with '{}': {e}. Re-run '{}' from the ColabImageAPI folder to repair its environment.",
                python_exe.display(),
                dir.join("setup_venv.bat").display()
            )
        })?;

    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Ok(mut guard) = state.children.lock() {
        guard.insert(port, child);
    }

    let tail = Arc::new(Mutex::new(VecDeque::with_capacity(STARTUP_TAIL_CAP)));
    if let Some(out) = stdout {
        spawn_pipe_reader(
            out,
            app.clone(),
            port,
            Arc::clone(&temp_holder),
            Arc::clone(&state.log_paths),
            Arc::clone(&tail),
            true,
            Arc::clone(&state.children),
        );
    }
    if let Some(err) = stderr {
        spawn_pipe_reader(
            err,
            app.clone(),
            port,
            Arc::clone(&temp_holder),
            Arc::clone(&state.log_paths),
            Arc::clone(&tail),
            false,
            Arc::clone(&state.children),
        );
    }

    // Background readiness watcher: once /health answers 200 OK, ensure temp log is removed.
    let watcher_app = app.clone();
    let watcher_holder = Arc::clone(&temp_holder);
    let watcher_logs = Arc::clone(&state.log_paths);
    tauri::async_runtime::spawn(async move {
        for _ in 0..300 {
            if watcher_holder.lock().map(|g| g.is_none()).unwrap_or(true) {
                return;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
            if probe_local_health(port).await {
                if delete_temp_log(&watcher_holder, &watcher_logs, port) {
                    let _ = watcher_app.emit(
                        "colab-status",
                        ColabStatusEvent {
                            port,
                            status: "online".to_string(),
                            detail: format!("Colab :{port} online in background (startup log deleted)."),
                        },
                    );
                }
                return;
            }
        }
    });

    Ok(ColabStartResult {
        port,
        pid: Some(pid),
        shared_session: use_shared,
        already_online: false,
        message: if use_shared {
            format!("Started {py_script} silently on :{port} (shared session '{SHARED_COLAB_SESSION}', PID {pid}).")
        } else {
            format!("Started {py_script} silently on :{port} (PID {pid}).")
        },
    })
}

#[tauri::command]
pub fn colab_stop_server(state: State<'_, ColabProcessState>, port: u16) -> Result<String, String> {
    state.stop_port(port)
}

#[tauri::command]
pub fn colab_stop_all(state: State<'_, ColabProcessState>) -> Result<(), String> {
    state.stop_all();
    Ok(())
}

#[tauri::command]
pub fn colab_running_ports(state: State<'_, ColabProcessState>) -> Vec<u16> {
    state.running_ports()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|v| v.as_nanos())
                .unwrap_or(0);
            let dir = std::env::temp_dir().join(format!("perchance-colab-test-{label}-{stamp}"));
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
    fn prerequisite_errors_explain_repair_steps() {
        let selected = missing_colab_repo_message("pepper0_colab_api.py", Some("D:\\Portable\\ColabImageAPI"));
        assert!(selected.contains("D:\\Portable\\ColabImageAPI"));
        assert!(selected.contains("pepper0_colab_api.py"));
        assert!(selected.contains("select the folder that contains the bridge script"));

        let default = missing_colab_repo_message("pepper0_colab_api.py", None);
        assert!(default.contains("beside the app"));

        let python = missing_colab_python_message(
            Path::new("D:\\Portable\\ColabImageAPI\\.venv\\Scripts\\python.exe"),
            Path::new("D:\\Portable\\ColabImageAPI\\setup_venv.bat"),
        );
        assert!(python.contains("Python 3.12+"));
        assert!(python.contains("internet access"));
        assert!(python.contains("does not require system-wide Python"));
    }

    #[test]
    fn resolves_valid_colab_scripts_and_rejects_unknown() {
        assert_eq!(
            resolve_colab_script_target("run_pepper0_colab_api.bat").unwrap(),
            ("pepper0_colab_api.py", 2504)
        );
        assert_eq!(
            resolve_colab_script_target("").unwrap(),
            ("pepper0_colab_api.py", 2504)
        );
        assert_eq!(
            resolve_colab_script_target("   ").unwrap(),
            ("pepper0_colab_api.py", 2504)
        );
        assert!(resolve_colab_script_target("run_zimage_colab_api.bat").is_err());
        assert!(resolve_colab_script_target("run_qwen_colab_api.bat").is_err());
        assert!(resolve_colab_script_target("run_minimax_h3_colab_api.bat").is_err());
        assert!(resolve_colab_script_target("evil.bat").is_err());
    }

    #[test]
    fn civitai_spec_matches_expected_credential_metadata() {
        assert_eq!(CIVITAI_SPEC.service, "perchance-t2i-desktop.civitai");
        assert_eq!(CIVITAI_SPEC.user, "api_key");
        assert_eq!(CIVITAI_SPEC.fallback_filename, "civitai_credentials.json");
        assert_eq!(CIVITAI_SPEC.json_field, "civitai_api_key");
        assert_eq!(
            CIVITAI_SPEC.env_vars,
            &[("CIVITAI_API_TOKEN", "env_civitai_api_token")]
        );
    }

    #[test]
    fn auto_repo_detection_prefers_valid_configured_and_skips_legacy_dirs() {
        let root = TempDir::new("repo-detect");
        let legacy_dir = root.path().join("legacy_colabimageapi");
        let valid_candidate = root.path().join("bundled_colabimageapi");
        let valid_configured = root.path().join("custom_colabimageapi");
        fs::create_dir_all(&legacy_dir).unwrap();
        fs::create_dir_all(&valid_candidate).unwrap();
        fs::create_dir_all(&valid_configured).unwrap();

        // Legacy folder lacks pepper0_colab_api.py
        fs::write(legacy_dir.join("zimage_colab_api.py"), b"# legacy").unwrap();
        fs::write(valid_candidate.join("pepper0_colab_api.py"), b"# pepper0").unwrap();
        fs::write(valid_configured.join("pepper0_colab_api.py"), b"# custom pepper0").unwrap();

        let candidates = vec![legacy_dir.clone(), valid_candidate.clone()];

        // Configured path lacking pepper0_colab_api.py is ignored in favor of valid candidate
        let resolved_from_legacy = resolve_colab_repo_dir_from_candidates(
            Some(&legacy_dir.to_string_lossy()),
            &candidates,
        )
        .expect("should fall back to valid candidate");
        assert_eq!(
            resolved_from_legacy,
            normalize_valid_repo_dir(&valid_candidate)
        );

        // Valid configured path takes precedence over candidates
        let resolved_from_configured = resolve_colab_repo_dir_from_candidates(
            Some(&valid_configured.to_string_lossy()),
            &candidates,
        )
        .expect("should use valid configured path");
        assert_eq!(
            resolved_from_configured,
            normalize_valid_repo_dir(&valid_configured)
        );

        // None when neither configured nor candidates contain pepper0_colab_api.py
        assert!(resolve_colab_repo_dir_from_candidates(None, &[legacy_dir]).is_none());
    }

    #[test]
    fn build_colab_cli_args_formats_session_and_preload_flags() {
        let script = Path::new("pepper0_colab_api.py");

        assert_eq!(
            build_colab_cli_args(script, true, false),
            vec![
                OsString::from("-u"),
                OsString::from("pepper0_colab_api.py"),
                OsString::from("--session"),
                OsString::from("shared-colab-gpu"),
                OsString::from("--keep-session"),
            ]
        );

        assert_eq!(
            build_colab_cli_args(script, true, true),
            vec![
                OsString::from("-u"),
                OsString::from("pepper0_colab_api.py"),
                OsString::from("--session"),
                OsString::from("shared-colab-gpu"),
                OsString::from("--keep-session"),
                OsString::from("--preload-weights"),
            ]
        );

        assert_eq!(
            build_colab_cli_args(script, false, true),
            vec![
                OsString::from("-u"),
                OsString::from("pepper0_colab_api.py"),
                OsString::from("--preload-weights"),
            ]
        );

        assert_eq!(
            build_colab_cli_args(script, false, false),
            vec![
                OsString::from("-u"),
                OsString::from("pepper0_colab_api.py"),
            ]
        );

        let moss_args = build_colab_cli_args_with_model(
            script,
            true,
            false,
            Some("colab-moss-image"),
            Some("base"),
        )
        .expect("MOSS args should validate");
        assert_eq!(
            moss_args,
            vec![
                OsString::from("-u"),
                OsString::from("pepper0_colab_api.py"),
                OsString::from("--session"),
                OsString::from("shared-colab-gpu"),
                OsString::from("--keep-session"),
                OsString::from("--model"),
                OsString::from("colab-moss-image"),
                OsString::from("--variant"),
                OsString::from("base"),
            ]
        );
        assert!(build_colab_cli_args_with_model(
            script,
            true,
            false,
            Some("evil-model"),
            None,
        )
        .is_err());
        assert!(build_colab_cli_args_with_model(
            script,
            true,
            false,
            Some("colab-moss-image"),
            Some("bad_variant"),
        )
        .is_err());
    }

    #[test]
    fn temp_startup_log_is_deleted_when_server_reports_ready() {
        let port = 2599;
        let path = temp_log_path_for_port(port);
        let file = File::create(&path).unwrap();
        let holder: TempLogHolder = Arc::new(Mutex::new(Some((file, path.clone()))));
        let log_paths: Arc<Mutex<HashMap<u16, PathBuf>>> = Arc::new(Mutex::new(HashMap::new()));
        log_paths.lock().unwrap().insert(port, path.clone());

        append_temp_log(&holder, "[Colab-Bootstrap] Downloading weights...");
        assert!(path.exists());
        assert!(is_ready_log_line("[INFO] Colab session 'shared' is ready to serve single-thread API requests!"));

        let deleted = delete_temp_log(&holder, &log_paths, port);
        assert!(deleted);
        assert!(!path.exists());
        assert!(log_paths.lock().unwrap().is_empty());
    }

    #[test]
    fn parses_netstat_listening_pids_only_for_target_port() {
        let sample = "\
  TCP    127.0.0.1:2505         0.0.0.0:0              LISTENING       57052\r\n\
  TCP    127.0.0.1:2505         127.0.0.1:61652        ESTABLISHED     57052\r\n\
  TCP    127.0.0.1:2504         0.0.0.0:0              LISTENING       1234\r\n";
        assert_eq!(parse_netstat_listening_pids(sample, 2505), vec![57052]);
        assert_eq!(parse_netstat_listening_pids(sample, 2504), vec![1234]);
        assert!(parse_netstat_listening_pids(sample, 2506).is_empty());
    }
}
