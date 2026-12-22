//! Help menu: opens the project documentation in the person's default browser.
use std::process::Command;

pub(crate) const HELP_MENU_ID: &str = "menu:help";
const DOCUMENTATION_URL: &str = "https://github.com/SureForgeTech/sureforge-terminal#readme";

// The webview drops `window.open` for an outside address, so macOS opens it.
// The address is fixed here: the renderer cannot ask for a different one.
fn documentation_command() -> Command {
    let mut command = Command::new("/usr/bin/open");
    command.arg(DOCUMENTATION_URL);
    command
}

pub(crate) fn open_documentation() {
    // Waiting off the main thread reaps the child without holding up the menu.
    std::thread::spawn(|| match documentation_command().status() {
        Ok(status) if status.success() => {}
        Ok(status) => log::warn!("[terminal-workspace] opening the documentation failed: {status}"),
        Err(error) => log::warn!("[terminal-workspace] could not open the documentation: {error}"),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn help_hands_only_the_fixed_documentation_address_to_macos() {
        let command = documentation_command();
        assert_eq!(command.get_program(), "/usr/bin/open");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            ["https://github.com/SureForgeTech/sureforge-terminal#readme"]
        );
    }
}
