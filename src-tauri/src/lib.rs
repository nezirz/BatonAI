use serde::Serialize;
use std::time::Duration;
use tauri::{Manager, State};
use tauri_plugin_shell::{process::{CommandChild, CommandEvent}, ShellExt};
use tokio::sync::Mutex;
use uuid::Uuid;

struct ChildState(Mutex<Option<ManagedSidecar>>);
struct ManagedSidecar { child: CommandChild, token: String, info: BridgeInfo }

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeInfo { url: String, token: String }

#[tauri::command]
async fn start_management_bridge(app: tauri::AppHandle, state: State<'_, ChildState>) -> Result<BridgeInfo, String> {
    let mut stored = state.0.lock().await;
    if let Some(existing) = stored.as_ref() {
        return Ok(existing.info.clone());
    }

    let app_data = app.path().app_data_dir().map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&app_data).map_err(|error| error.to_string())?;
    let database = app_data.join("batonai.sqlite");
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let command = app.shell().sidecar("batonai-sidecar").map_err(|error| error.to_string())?
        .env("BATONAI_DATABASE_PATH", database.to_string_lossy().to_string())
        .env("BATONAI_BRIDGE_TOKEN", token.clone());
    let (mut events, child) = command.spawn().map_err(|error| error.to_string())?;

    let ready = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            match events.recv().await {
                Some(CommandEvent::Stdout(bytes)) => {
                    return String::from_utf8(bytes).map(|line| line.trim().to_string()).map_err(|error| error.to_string());
                }
                Some(CommandEvent::Stderr(bytes)) => {
                    let message = String::from_utf8_lossy(&bytes);
                    if !message.trim().is_empty() { return Err(message.into_owned()); }
                }
                Some(CommandEvent::Terminated(payload)) => return Err(format!("BatonAI sidecar exited before ready ({:?})", payload.code)),
                Some(CommandEvent::Error(error)) => return Err(error),
                Some(_) => {}
                None => return Err("BatonAI sidecar closed its output before ready".into())
            }
        }
    }).await;
    let ready_line = match ready {
        Ok(Ok(line)) => line,
        Ok(Err(error)) => { let _ = child.kill(); return Err(error); }
        Err(_) => { let _ = child.kill(); return Err("Timed out waiting for BatonAI sidecar".into()); }
    };
    let parsed: serde_json::Value = match serde_json::from_str(&ready_line) {
        Ok(value) => value,
        Err(error) => { let _ = child.kill(); return Err(format!("Invalid sidecar ready message: {error}")); }
    };
    if parsed.get("type").and_then(|value| value.as_str()) != Some("ready") {
        let _ = child.kill();
        return Err("BatonAI sidecar did not send a ready message".into());
    }
    let url = match parsed.get("url").and_then(|value| value.as_str()) {
        Some(value) => value.to_string(),
        None => { let _ = child.kill(); return Err("Sidecar ready message has no URL".into()); }
    };
    if !url.starts_with("ws://127.0.0.1:") { let _ = child.kill(); return Err("Sidecar returned a non-loopback URL".into()); }

    let info = BridgeInfo { url, token: token.clone() };
    *stored = Some(ManagedSidecar { child, token: token.clone(), info: info.clone() });
    let app_for_task = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            if matches!(event, CommandEvent::Terminated(_)) {
                let state = app_for_task.state::<ChildState>();
                let mut stored = state.0.lock().await;
                if stored.as_ref().is_some_and(|sidecar| sidecar.token == token) { stored.take(); }
                break;
            }
        }
    });
    Ok(info)
}

#[tauri::command]
async fn stop_management_bridge(state: State<'_, ChildState>) -> Result<(), String> {
    if let Some(sidecar) = state.0.lock().await.take() {
        sidecar.child.kill().map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(ChildState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![start_management_bridge, stop_management_bridge])
        .build(tauri::generate_context!())
        .expect("failed to build BatonAI desktop app");
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(state) = handle.try_state::<ChildState>() {
                if let Ok(mut stored) = state.0.try_lock() {
                    if let Some(sidecar) = stored.take() { let _ = sidecar.child.kill(); }
                }
            }
        }
    });
}
