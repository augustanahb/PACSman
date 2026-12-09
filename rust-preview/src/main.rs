#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{WebviewUrl, WebviewWindowBuilder};

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            WebviewWindowBuilder::new(app, "preview", WebviewUrl::App("index.html".into()))
                .title("PACSman - Rust Preview")
                .inner_size(1440.0, 900.0)
                .disable_drag_drop_handler()
                .use_https_scheme(true)
                .on_navigation(|url| {
                    url.host_str() == Some("tauri.localhost") && url.scheme() == "https"
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("PACSman Rust Preview could not start");
}
