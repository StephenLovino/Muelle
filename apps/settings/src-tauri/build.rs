fn main() {
    // The Tauri asset embedding and config generation are Windows-only for now;
    // the Linux Settings app arrives with the beta (plan-linux.md §5.8).
    #[cfg(windows)]
    tauri_build::build();
}
