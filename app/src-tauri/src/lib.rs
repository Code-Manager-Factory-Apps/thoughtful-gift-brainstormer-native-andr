use serde::Serialize;
use tauri::Url;

/// Public, non-sensitive application identity exposed to the frontend shell.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppIdentity {
    pub name: String,
    pub version: String,
    pub identifier: String,
    pub platform: &'static str,
}

/// Explanation of an optional native permission requested only when the user
/// initiates device-to-device pairing.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRationale {
    pub capability: &'static str,
    pub requested_only_on_user_action: bool,
    pub summary: &'static str,
}

/// Narrow allowlist of commands registered on this host.
pub const REGISTERED_COMMANDS: &[&str] = &["app_identity", "permission_rationales"];

/// Returns true only for commands explicitly registered on the Tauri host.
pub fn is_registered_command(command: &str) -> bool {
    REGISTERED_COMMANDS.contains(&command)
}

/// Validates that a webview URL belongs to a bundled local origin (or the
/// Vite dev server in development builds).
pub fn is_allowed_origin(url: &Url, is_dev: bool) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "https" | "http" => {
            let host = url.host_str();
            if host == Some("tauri.localhost") {
                return true;
            }
            is_dev && url.scheme() == "http" && host == Some("localhost") && url.port() == Some(5173)
        }
        _ => false,
    }
}

#[tauri::command]
fn app_identity(app: tauri::AppHandle) -> AppIdentity {
    let info = app.package_info();
    AppIdentity {
        name: info.name.clone(),
        version: info.version.to_string(),
        identifier: app.config().identifier.clone(),
        platform: std::env::consts::OS,
    }
}

#[tauri::command]
fn permission_rationales() -> Vec<PermissionRationale> {
    vec![
        PermissionRationale {
            capability: "camera",
            requested_only_on_user_action: true,
            summary: "Used only when you tap 'Scan QR code' to pair with another device for local board sharing.",
        },
        PermissionRationale {
            capability: "local_network",
            requested_only_on_user_action: true,
            summary: "Used only when you start or join a local sharing session to discover nearby devices on the same Wi-Fi without any server.",
        },
    ]
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .on_page_load(|webview, payload| {
            if !is_allowed_origin(payload.url(), cfg!(dev)) {
                let _ = webview.close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_identity,
            permission_rationales
        ])
        .run(tauri::generate_context!())
        .expect("error while running Kindred Tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_bundled_tauri_origins() {
        let mac_url = Url::parse("tauri://localhost/index.html").unwrap();
        let win_url = Url::parse("http://tauri.localhost/index.html").unwrap();
        let android_url = Url::parse("https://tauri.localhost/index.html").unwrap();

        assert!(is_allowed_origin(&mac_url, false));
        assert!(is_allowed_origin(&win_url, false));
        assert!(is_allowed_origin(&android_url, false));
    }

    #[test]
    fn allows_dev_server_only_in_dev_mode() {
        let dev_url = Url::parse("http://localhost:5173/").unwrap();
        assert!(is_allowed_origin(&dev_url, true));
        assert!(!is_allowed_origin(&dev_url, false));
    }

    #[test]
    fn rejects_unauthorized_origins() {
        for raw in [
            "https://evil.example.com/",
            "http://localhost:8080/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<h1>hi</h1>",
        ] {
            let parsed = Url::parse(raw).unwrap();
            assert!(!is_allowed_origin(&parsed, true), "expected reject for {raw}");
            assert!(!is_allowed_origin(&parsed, false), "expected reject for {raw}");
        }
    }

    #[test]
    fn validates_registered_commands_strictly() {
        assert!(is_registered_command("app_identity"));
        assert!(is_registered_command("permission_rationales"));
        assert!(!is_registered_command("exec_shell"));
        assert!(!is_registered_command("read_arbitrary_file"));
        assert!(!is_registered_command(""));
    }

    #[test]
    fn rationales_require_user_action() {
        let items = permission_rationales();
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|item| item.requested_only_on_user_action));
    }
}
