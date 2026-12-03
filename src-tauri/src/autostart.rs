// "Launch at login" for an install whose executable path changes with every version.
//
// tauri-plugin-autostart (auto-launch 0.5) registers the running executable. On Linux that
// is `Exec=<executable> <args>` in ~/.config/autostart/<product name>.desktop. A Nix store
// path names one version and starts the program without its package's wrapper. Such a
// package exports the path its wrapper was started by as HARMONY_LAUNCHER
// (nix/package.nix); the entry then starts that path.

use tauri_plugin_autostart::ManagerExt;

#[tauri::command]
pub fn autostart_enable(app: tauri::AppHandle) -> Result<(), String> {
  #[cfg(target_os = "linux")]
  let entry = linux::entry(&app)?;
  app.autostart().enable().map_err(|e| e.to_string())?;
  #[cfg(target_os = "linux")]
  linux::use_launcher(&entry).map_err(|e| e.to_string())?;
  Ok(())
}

#[cfg(target_os = "linux")]
mod linux {
  use tauri::Manager;

  // Path of the login entry, its directory made. auto-launch creates ~/.config/autostart but
  // not ~/.config, and fails on an account that has neither.
  pub fn entry(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().home_dir().map_err(|e| e.to_string())?.join(".config/autostart");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{}.desktop", app.package_info().name)))
  }

  pub fn use_launcher(entry: &std::path::Path) -> std::io::Result<()> {
    let Some(launcher) = std::env::var("HARMONY_LAUNCHER").ok().filter(|path| usable(path)) else {
      return Ok(());
    };
    let Ok(exe) = std::env::current_exe() else {
      return Ok(());
    };
    let text = std::fs::read_to_string(entry)?;
    std::fs::write(entry, with_launcher(&text, &exe.display().to_string(), &launcher))
  }

  // An absolute path of an existing file that an Exec value holds unquoted.
  fn usable(path: &str) -> bool {
    path.starts_with('/')
      && path.chars().all(|c| c.is_ascii_alphanumeric() || "/._+@-".contains(c))
      && std::path::Path::new(path).is_file()
  }

  // The entry with `launcher` in place of `exe` at the start of its Exec value.
  fn with_launcher(entry: &str, exe: &str, launcher: &str) -> String {
    entry
      .split('\n')
      .map(|line| match line.strip_prefix("Exec=").and_then(|value| value.strip_prefix(exe)) {
        Some(rest) => format!("Exec={launcher}{rest}"),
        None => line.to_string(),
      })
      .collect::<Vec<_>>()
      .join("\n")
  }

  #[cfg(test)]
  mod tests {
    use super::{usable, with_launcher};

    const EXE: &str = "/nix/store/abc-harmony-1.9.9/share/Harmony/harmony";
    const LAUNCHER: &str = "/run/current-system/sw/bin/harmony";
    // The entry auto-launch 0.5 writes: no trailing newline.
    const ENTRY: &str = "[Desktop Entry]\n\
      Type=Application\n\
      Version=1.0\n\
      Name=Harmony\n\
      Comment=Harmonystartup script\n\
      Exec=/nix/store/abc-harmony-1.9.9/share/Harmony/harmony --minimized\n\
      StartupNotify=false\n\
      Terminal=false";

    #[test]
    fn exec_starts_the_launcher_with_the_same_arguments() {
      let out = with_launcher(ENTRY, EXE, LAUNCHER);
      assert!(out.contains("\nExec=/run/current-system/sw/bin/harmony --minimized\n"));
      assert_eq!(out.replace(LAUNCHER, EXE), ENTRY);
    }

    #[test]
    fn an_entry_for_another_executable_is_left_alone() {
      assert_eq!(with_launcher(ENTRY, "/usr/share/Harmony/harmony", LAUNCHER), ENTRY);
    }

    #[test]
    fn launcher_is_an_absolute_unquoted_path_of_a_file() {
      let exe = std::env::current_exe().unwrap();
      let exe = exe.to_str().unwrap();
      assert!(usable(exe));
      assert!(!usable(exe.trim_start_matches('/')));
      assert!(!usable("/no/such/harmony"));
      assert!(!usable("/bin/sh --evil"));
      assert!(!usable("/bin/sh\nExec=/bin/true"));
    }
  }
}
