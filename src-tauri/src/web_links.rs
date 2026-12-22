//! Opens web addresses in the person's default browser: the Help menu's
//! documentation page, and links from terminal output once the person agrees.
//! The webview drops `window.open` for an outside address, so macOS opens them.
use std::process::Command;

use serde::Deserialize;
use tauri::Url;

use crate::ipc_error::IpcError;

pub(crate) const HELP_MENU_ID: &str = "menu:help";
const DOCUMENTATION_URL: &str = "https://github.com/SureForgeTech/sureforge-terminal#readme";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenWebLinkRequest {
    address: String,
}

/// Terminal output can come from another machine, so the address is checked
/// here as well as in the renderer. `open` would also launch files and other
/// apps; only a parsed http or https address reaches it.
fn browser_command(address: &str) -> Result<Command, String> {
    let url = Url::parse(address).map_err(|error| format!("not a web address: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only http and https addresses can be opened".to_string());
    }
    let mut command = Command::new("/usr/bin/open");
    command.arg(url.as_str());
    Ok(command)
}

/// Waits for `open`, so call it off the main thread.
fn open_in_browser(address: &str) -> Result<(), String> {
    let status = browser_command(address)?
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(status.to_string())
    }
}

pub(crate) fn open_documentation() {
    std::thread::spawn(|| {
        if let Err(error) = open_in_browser(DOCUMENTATION_URL) {
            log::warn!("[terminal-workspace] could not open the documentation: {error}");
        }
    });
}

#[tauri::command]
pub(crate) async fn terminal_workspace_open_web_link(
    request: OpenWebLinkRequest,
) -> Result<(), IpcError> {
    tauri::async_runtime::spawn_blocking(move || open_in_browser(&request.address))
        .await
        .map_err(|error| IpcError::internal(error.to_string()))?
        .map_err(IpcError::internal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_addresses_are_handed_to_macos_as_one_argument() {
        for (address, expected) in [
            (DOCUMENTATION_URL, DOCUMENTATION_URL),
            ("http://example.com", "http://example.com/"),
            (
                "https://example.com/a b;rm -rf",
                "https://example.com/a%20b;rm%20-rf",
            ),
        ] {
            let command = browser_command(address).unwrap();
            assert_eq!(command.get_program(), "/usr/bin/open");
            assert_eq!(command.get_args().collect::<Vec<_>>(), [expected]);
        }
    }

    #[test]
    fn anything_but_a_web_address_is_refused() {
        for address in [
            "file:///Applications/Calculator.app",
            "/Applications/Calculator.app",
            "-a Calculator",
            "terminal-workspace://open",
            "ssh://example.com",
            "javascript:alert(1)",
            "https://",
            "",
        ] {
            assert!(browser_command(address).is_err(), "{address}");
        }
    }
}
