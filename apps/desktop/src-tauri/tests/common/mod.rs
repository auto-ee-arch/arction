use arction_desktop_lib::{configure_builder, DesktopState};
use std::time::Duration;
use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    WebviewWindowBuilder,
};

pub fn invoke_ipc(
    webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    cmd: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    let body = InvokeBody::Json(payload);
    let response = get_ipc_response(
        webview,
        InvokeRequest {
            cmd: cmd.to_string(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: webview.url().expect("webview url"),
            body,
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    );
    match response {
        Ok(InvokeResponseBody::Json(raw)) => {
            Ok(serde_json::from_str(&raw).expect("valid IPC JSON response"))
        }
        Ok(InvokeResponseBody::Raw(bytes)) => {
            Ok(serde_json::from_slice(&bytes).expect("valid IPC raw JSON response"))
        }
        Err(err) => Err(err),
    }
}

pub fn build_test_app(
    initial_project: Option<String>,
) -> (
    tauri::App<tauri::test::MockRuntime>,
    tauri::WebviewWindow<tauri::test::MockRuntime>,
) {
    let state = DesktopState::new(initial_project, Duration::from_millis(60));
    let app = configure_builder(mock_builder(), state)
        .build(tauri::generate_context!())
        .expect("build mock tauri app");
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("build mock webview");
    (app, webview)
}
