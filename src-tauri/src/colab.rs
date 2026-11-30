use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const SHARED_COLAB_SESSION: &str = "shared-colab-gpu";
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
        let mut ports: Vec<u16> = vec![2504, 2505, 2506];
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
    match script_name.trim() {
        "run_zimage_colab_api.bat" => Ok(("zimage_colab_api.py", 2504)),
        "run_qwen_colab_api.bat" => Ok(("qwen_colab_api.py", 2505)),
        "run_minimax_h3_colab_api.bat" => Ok(("minimax_h3_colab_api.py", 2506)),
        other => Err(format!("Unsupported Colab launch script: {other}")),
    }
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
    repo_path: String,
    script_name: String,
    shared_session: Option<bool>,
) -> Result<ColabStartResult, String> {
    let (py_script, port) = resolve_colab_script_target(&script_name)?;
    let use_shared = shared_session.unwrap_or(true);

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

    let dir = Path::new(repo_path.trim());
    if !dir.is_dir() {
        return Err(format!("ColabImageAPI folder not found: '{}'", dir.display()));
    }
    let script_path = dir.join(py_script);
    if !script_path.is_file() {
        return Err(format!(
            "Python script '{}' not found in '{}'.",
            py_script,
            dir.display()
        ));
    }

    #[cfg(target_os = "windows")]
    let python_exe = dir.join(".venv").join("Scripts").join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let python_exe = dir.join(".venv").join("bin").join("python");

    if !python_exe.is_file() {
        return Err(format!(
            "Virtual environment not found at '{}'. Run setup_venv.bat once first.",
            python_exe.display()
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
    cmd.arg("-u").arg(&script_path);
    if use_shared {
        cmd.arg("--session")
            .arg(SHARED_COLAB_SESSION)
            .arg("--keep-session");
    }
    cmd.current_dir(dir)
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
            format!("Failed to start background Colab process: {e}")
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

    #[test]
    fn resolves_valid_colab_scripts_and_rejects_unknown() {
        assert_eq!(
            resolve_colab_script_target("run_zimage_colab_api.bat").unwrap(),
            ("zimage_colab_api.py", 2504)
        );
        assert_eq!(
            resolve_colab_script_target("run_qwen_colab_api.bat").unwrap(),
            ("qwen_colab_api.py", 2505)
        );
        assert_eq!(
            resolve_colab_script_target("run_minimax_h3_colab_api.bat").unwrap(),
            ("minimax_h3_colab_api.py", 2506)
        );
        assert!(resolve_colab_script_target("evil.bat").is_err());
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
