#![cfg_attr(windows, windows_subsystem = "windows")]

use std::path::PathBuf;

use eframe::egui;
use pacsman_native::{app::App, measuring::Measuring};

fn main() -> eframe::Result {
    let mut paths = Vec::new();
    let mut report = None;
    let mut direct3d = false;
    let mut simulated = false;
    let mut arguments = std::env::args_os().skip(1);
    while let Some(argument) = arguments.next() {
        if argument == "--measure" {
            report = arguments.next().map(PathBuf::from);
        } else if argument == "--simulated-pacs" {
            simulated = true;
        } else if argument == "--direct3d" {
            direct3d = true;
        } else {
            paths.push(PathBuf::from(argument));
        }
    }
    std::thread::spawn(pacsman_native::pacs::remove_unused);
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("PACSman Native Preview")
            .with_inner_size([1280.0, 800.0])
            .with_min_inner_size([640.0, 420.0])
            .with_maximized(report.is_none()),
        multisampling: 0,
        renderer: renderer(direct3d),
        ..Default::default()
    };
    let result = eframe::run_native("PACSman Native Preview", options, Box::new(move |creation| {
        let mut app = App::new(creation.egui_ctx.clone(), paths);
        if simulated {
            app.retrieve_simulated();
        }
        app.measuring = report.map(Measuring::new);
        Ok(Box::new(app))
    }));
    pacsman_native::pacs::remove_own();
    // A window can only be set up once per process, so the other way of drawing needs a new one.
    if cfg!(windows) && !direct3d && let Err(error) = &result {
        eprintln!("OpenGL is not available ({error}). Starting with Direct3D.");
        let again = std::env::current_exe().and_then(|program| {
            std::process::Command::new(program).arg("--direct3d").args(std::env::args_os().skip(1)).status()
        });
        if again.is_ok_and(|status| status.success()) {
            return Ok(());
        }
    }
    result
}

#[cfg(windows)]
fn renderer(direct3d: bool) -> eframe::Renderer {
    if direct3d { eframe::Renderer::Wgpu } else { eframe::Renderer::Glow }
}

#[cfg(not(windows))]
fn renderer(_direct3d: bool) -> eframe::Renderer {
    eframe::Renderer::Glow
}
