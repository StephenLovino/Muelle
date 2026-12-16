//! The Linux dock: coordinator, scene drawing and the Wayland event loop
//! (plan-linux.md §7.2). `muelle-linux` runs the dock; `--snapshot` renders
//! it headlessly to a PNG for previews and CI.

mod app_config;
mod compositor;
mod draw;
mod icons;
mod launch;
mod logger;
mod scene;
mod snapshot;

use std::{path::PathBuf, process::ExitCode};

/// Parsed command line.
enum Mode {
    /// Run the live dock.
    Dock,
    /// Render one PNG and exit.
    Snapshot { path: PathBuf, scale: u32 },
}

fn main() -> ExitCode {
    logger::init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse_args(&args) {
        Ok(Mode::Dock) => match compositor::run(&app_config::AppConfig::load()) {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                logger::emit_line(&format!("FATAL {message}"));
                eprintln!("muelle-linux: {message}");
                ExitCode::FAILURE
            }
        },
        Ok(Mode::Snapshot { path, scale }) => match snapshot::run(&path, scale) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("muelle-linux: snapshot failed: {error}");
                ExitCode::FAILURE
            }
        },
        Err(message) => {
            eprintln!("muelle-linux: {message}");
            eprintln!("usage: muelle-linux [--snapshot <path.png> [--scale <n>]]");
            ExitCode::FAILURE
        }
    }
}

fn parse_args(args: &[String]) -> Result<Mode, String> {
    let mut snapshot: Option<PathBuf> = None;
    let mut scale = 2u32;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--snapshot" => {
                index += 1;
                let Some(path) = args.get(index) else {
                    return Err("--snapshot needs a path".to_owned());
                };
                snapshot = Some(PathBuf::from(path));
            }
            "--scale" => {
                index += 1;
                let Some(value) = args.get(index) else {
                    return Err("--scale needs a number".to_owned());
                };
                scale = value
                    .parse()
                    .map_err(|_| format!("--scale {value} is not a number"))?;
                if scale == 0 || scale > 4 {
                    return Err("--scale must be between 1 and 4".to_owned());
                }
            }
            other => return Err(format!("unknown argument {other}")),
        }
        index += 1;
    }
    match snapshot {
        Some(path) => Ok(Mode::Snapshot { path, scale }),
        None => Ok(Mode::Dock),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arg(value: &str) -> String {
        value.to_owned()
    }

    #[test]
    fn defaults_to_the_dock() {
        assert!(matches!(parse_args(&[]), Ok(Mode::Dock)));
    }

    #[test]
    fn parses_snapshot_with_scale() {
        let mode = parse_args(&[
            arg("--snapshot"),
            arg("/tmp/dock.png"),
            arg("--scale"),
            arg("3"),
        ]);
        assert!(matches!(mode, Ok(Mode::Snapshot { scale: 3, .. })));
    }

    #[test]
    fn rejects_bad_scales_and_args() {
        assert!(parse_args(&[arg("--scale"), arg("9")]).is_err());
        assert!(parse_args(&[arg("--scale"), arg("zero")]).is_err());
        assert!(parse_args(&[arg("--snapshot")]).is_err());
        assert!(parse_args(&[arg("--frobnicate")]).is_err());
    }
}
