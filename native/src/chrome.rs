//! The toolbar, the series list and the menus.

use std::time::Instant;

use eframe::egui::{self, Button, Color32, CornerRadius, Margin, RichText, ScrollArea, Sense, Stroke, Ui, vec2};

use crate::{
    app::{App, Layout, PRESETS, Tool},
    cached, find,
    header::Header,
    mpr::{Mode, Plane},
    system,
};

pub const BACKGROUND: Color32 = Color32::from_rgb(0x0b, 0x0b, 0x0b);
pub const ACCENT: Color32 = Color32::from_rgb(0x77, 0xe0, 0xca);
const PANEL: Color32 = Color32::from_rgb(0x15, 0x15, 0x15);
const LINE: Color32 = Color32::from_rgb(0x35, 0x35, 0x35);
const MUTED: Color32 = Color32::from_rgb(0xad, 0xad, 0xad);
const SELECTED: Color32 = Color32::from_rgb(0x26, 0x3b, 0x36);
const WARNING: Color32 = Color32::from_rgb(0xf4, 0xc6, 0x62);

pub fn style(context: &egui::Context) {
    context.set_theme(egui::Theme::Dark);
    context.style_mut_of(egui::Theme::Dark, |style| {
        style.spacing.item_spacing = vec2(5.0, 4.0);
        style.spacing.button_padding = vec2(7.0, 4.0);
        style.interaction.selectable_labels = false;
        let visuals = &mut style.visuals;
        visuals.panel_fill = PANEL;
        visuals.window_fill = Color32::from_rgb(0x18, 0x18, 0x18);
        visuals.window_stroke = Stroke::new(1.0, LINE);
        visuals.selection.bg_fill = SELECTED;
        visuals.selection.stroke = Stroke::new(1.0, ACCENT);
        visuals.widgets.noninteractive.fg_stroke.color = Color32::from_rgb(0xed, 0xed, 0xed);
        visuals.widgets.inactive.fg_stroke.color = Color32::from_rgb(0xe0, 0xe0, 0xe0);
        visuals.widgets.inactive.weak_bg_fill = Color32::from_rgb(0x23, 0x23, 0x23);
    });
}

pub fn date_time(date: &str, time: &str) -> String {
    let date = if date.len() == 8 && date.is_ascii() { format!("{}-{}-{}", &date[..4], &date[4..6], &date[6..]) } else { date.to_owned() };
    let time = if time.len() >= 4 && time.as_bytes()[..4].iter().all(u8::is_ascii_digit) { format!(" {}:{}", &time[..2], &time[2..4]) } else { String::new() };
    date + &time
}

pub fn series_title(header: &Header) -> String {
    let named = [&header.series_description, &header.protocol].into_iter().find(|text| !text.is_empty());
    named.map(|text| text.to_string()).unwrap_or_else(|| header.series_number.map_or("Series".into(), |number| format!("Series {number}")))
}

fn toggle(ui: &mut Ui, on: bool, text: &str, hint: &str) -> bool {
    ui.add(Button::selectable(on, text)).on_hover_text(hint).clicked()
}

pub fn header(app: &mut App, ui: &mut Ui) {
    let frame = egui::Frame::new().fill(PANEL).inner_margin(Margin::symmetric(8, 5));
    egui::Panel::top("toolbar").frame(frame).show(ui, |ui| {
        ui.horizontal_wrapped(|ui| {
            ui.label(RichText::new("PACSman Native").strong());
            ui.label(RichText::new("PREVIEW · NOT FOR DIAGNOSIS").small().color(WARNING));
            ui.separator();
            ui.menu_button("Open", |ui| {
                if ui.button("Folder…").clicked() {
                    app.choose(false);
                }
                if ui.button("ZIP or files…").clicked() {
                    app.choose(true);
                }
            });
            if toggle(ui, app.search.is_some(), "PACS", "Find a study on the PACS set up in the current PACSman") {
                app.search = if app.search.is_some() { None } else { Some(find::Search::new()) };
            }
            if toggle(ui, app.downloads.is_some(), "Downloads", "Studies the current PACSman has downloaded") {
                app.downloads = if app.downloads.is_some() { None } else { Some(cached::list()) };
            }
            ui.separator();
            let has_image = !app.series.is_empty();
            ui.add_enabled_ui(has_image, |ui| tools(app, ui));
        });
    });
}

fn tools(app: &mut App, ui: &mut Ui) {
    for (tool, name, key, _) in Tool::ALL {
        if toggle(ui, app.tool == tool, name, &format!("{name} ({key})")) {
            app.tool = if app.tool == tool { Tool::Scroll } else { tool };
        }
    }
    ui.separator();
    ui.menu_button("W/L", |ui| presets(app, ui));
    let doc = app.panes.get(app.active).map_or(0, |pane| pane.doc);
    let ready = app.docs[doc].volume().is_some();
    ui.add_enabled_ui(ready, |ui| {
        let mode = app.docs[doc].mode();
        for (option, name) in [(Mode::Mip, "MIP"), (Mode::MinIp, "MinIP")] {
            if toggle(ui, ready && mode == option, name, "Show the highest or lowest values of a slab") {
                app.set_mode(doc, if mode == option { Mode::Slice } else { option });
            }
        }
        thickness(app, ui, doc);
        if ui.add_enabled(app.docs[doc].oblique.is_some(), Button::new("Straighten")).on_hover_text("Undo the rotation of the planes").clicked() {
            app.reset_planes(doc);
        }
    });
    ui.separator();
    ui.menu_button("Layout", |ui| layouts(app, ui));
    if toggle(ui, app.sync, "Sync", "Scroll all series together") {
        app.toggle_sync();
    }
    if toggle(ui, app.crosshair, "Crosshair", "Show where the planes cross (F3)") {
        app.crosshair = !app.crosshair;
    }
    if toggle(ui, app.annotations, "Marks", "Show rulers and ellipses") {
        app.annotations = !app.annotations;
    }
    if ui.button("Invert").clicked() && let Some(pane) = app.panes.get_mut(app.active) {
        pane.invert = !pane.invert;
    }
    if ui.add_enabled(!app.marks.is_empty(), Button::new("Clear")).on_hover_text("Remove all rulers and ellipses (Shift+Backspace)").clicked() {
        app.marks.clear();
        app.selected = None;
    }
    if ui.button("Reset").on_hover_text("Reset the view (Shift+R)").clicked() {
        app.reset_view();
    }
}

fn thickness(app: &mut App, ui: &mut Ui, doc: usize) {
    let Some(pane) = app.panes.get(app.active) else { return };
    let plane = pane.plane;
    let current = app.docs[doc].thickness(plane);
    let mut value = current.shown.unwrap_or(1.0);
    let range = current.step.max(0.01)..=current.largest.max(current.step.max(0.01));
    let drag = egui::DragValue::new(&mut value).range(range).speed(0.1).max_decimals(2).suffix(" mm");
    if ui.add_enabled(current.editable, drag).on_hover_text("Slab thickness of the selected plane").changed() {
        let single = app.docs[doc].mode() == Mode::Slice && value <= current.step;
        app.docs[doc].thickness[plane as usize] = (!single).then_some(value);
        app.docs[doc].revision += 1;
    }
}

fn presets(app: &mut App, ui: &mut Ui) {
    for (number, (name, center, width)) in PRESETS.into_iter().enumerate() {
        let key = if number < 10 { ((number + 1) % 10).to_string() } else { String::new() };
        let detail = if number == 0 { key } else { format!("{center:.0} / {width:.0}   {key}") };
        if ui.add(Button::new(name).right_text(RichText::new(detail).weak())).clicked() {
            app.preset(number);
        }
    }
}

fn layouts(app: &mut App, ui: &mut Ui) {
    let mut chosen = None;
    if ui.add(Button::selectable(app.automatic, "Automatic (MPR for CT)")).clicked() {
        app.automatic = true;
        let doc = app.panes.get(app.active).map_or(0, |pane| pane.doc);
        if let Some(series) = app.docs[doc].series {
            let mpr = app.series[series].geometry.is_some();
            chosen = Some((if mpr { Layout::Mpr } else { Layout::Grid(1, 1) }, true));
        }
    }
    let mut option = |ui: &mut Ui, layout: Layout, name: String| {
        if ui.add(Button::selectable(!app.automatic && app.layout == layout, name)).clicked() {
            chosen = Some((layout, false));
        }
    };
    option(ui, Layout::Mpr, "MPR".into());
    for count in 2..=4 {
        option(ui, Layout::Compare(count), format!("Compare {count} series in MPR"));
    }
    ui.separator();
    ui.label(RichText::new("Series side by side").color(MUTED));
    for rows in 1..=3 {
        ui.horizontal(|ui| {
            for cols in 1..=4 {
                option(ui, Layout::Grid(rows, cols), format!("{rows}×{cols}"));
            }
        });
    }
    if let Some((layout, automatic)) = chosen {
        app.choose_layout(layout);
        app.automatic = automatic;
        ui.close();
    }
}

pub fn pane_menu(app: &mut App, ui: &mut Ui, pane: usize) {
    let doc = app.panes[pane].doc;
    let ready = app.docs[doc].volume().is_some();
    ui.add_enabled_ui(ready, |ui| {
        for (plane, key) in Plane::ALL.into_iter().zip(["A", "C", "S"]) {
            let button = Button::selectable(app.panes[pane].plane == plane, plane.name()).right_text(RichText::new(key).weak());
            if ui.add(button).clicked() {
                app.set_plane(pane, plane);
                ui.close();
            }
        }
    });
    ui.separator();
    ui.menu_button("Window", |ui| presets(app, ui));
    if ui.button("Invert").clicked() {
        app.panes[pane].invert = !app.panes[pane].invert;
        ui.close();
    }
    if ui.add_enabled(app.selected.is_some(), Button::new("Delete mark")).clicked() {
        app.delete_selected();
        ui.close();
    }
    if ui.button("Reset view").clicked() {
        app.reset_view();
        ui.close();
    }
}

pub fn sidebar(app: &mut App, ui: &mut Ui) {
    let frame = egui::Frame::new().fill(Color32::from_rgb(0x12, 0x12, 0x12)).inner_margin(8.0);
    egui::Panel::left("series").frame(frame).default_size(232.0).size_range(170.0..=420.0).show(ui, |ui| {
        egui::Panel::bottom("status").frame(egui::Frame::new()).show(ui, |ui| status(app, ui));
        if app.series.is_empty() {
            ui.label(RichText::new("No study open").color(MUTED));
            return;
        }
        ScrollArea::vertical().auto_shrink([false; 2]).show(ui, |ui| list(app, ui));
    });
}

fn status(app: &mut App, ui: &mut Ui) {
    if app.memory.0.elapsed().as_secs() >= 1 || app.memory.1 == 0 {
        app.memory = (Instant::now(), system::private_memory());
    }
    if let Some(importing) = app.importing.as_ref().filter(|_| !app.series.is_empty()) {
        use std::sync::atomic::Ordering;
        ui.label(format!("Opening {} of {} files", importing.progress.read.load(Ordering::Relaxed), importing.progress.total.load(Ordering::Relaxed)));
    }
    if let Some(arriving) = app.arriving.as_ref().filter(|arriving| !arriving.finished) {
        use std::sync::atomic::Ordering;
        let received = arriving.retrieval.received.load(Ordering::Relaxed);
        let expected = arriving.retrieval.expected.load(Ordering::Relaxed);
        let of = if expected > 0 { format!(" of {expected}") } else { String::new() };
        let mut stop = false;
        ui.horizontal(|ui| {
            ui.label(format!("Loading {received}{of} images"));
            stop = ui.small_button("Stop").clicked();
        });
        if stop {
            app.stop_retrieval();
            app.message = Some("Loading was stopped. Some images are missing.".into());
        }
    }
    if let Some(message) = app.message.as_ref().filter(|_| !app.series.is_empty()) {
        ui.colored_label(WARNING, message);
    }
    ui.horizontal(|ui| {
        ui.label(RichText::new(format!("Memory {} MB", app.memory.1 >> 20)).small().color(MUTED));
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            if ui.add_enabled(!app.series.is_empty(), Button::new("Close")).on_hover_text("Close the study").clicked() {
                app.close_study();
            }
        });
    });
}

fn list(app: &mut App, ui: &mut Ui) {
    let mut study = None;
    let mut open = None;
    let shown: Vec<usize> = app.docs.iter().filter_map(|doc| doc.series).collect();
    let active = app.panes.get(app.active).and_then(|pane| app.docs[pane.doc].series);
    for (at, series) in app.series.iter().enumerate() {
        if series.hidden && !app.show_hidden {
            continue;
        }
        let header = &series.items[0].header;
        if study.as_ref() != Some(&header.study) {
            study = Some(header.study.clone());
            ui.add_space(4.0);
            let name = cached::person(&header.patient_name);
            ui.label(RichText::new(if name.is_empty() { "Name unavailable".into() } else { name }).strong());
            let details = [header.study_description.to_string(), date_time(&header.study_date, &header.study_time), header.accession.to_string()];
            for detail in details.into_iter().filter(|detail| !detail.is_empty()) {
                ui.label(RichText::new(detail).small().color(MUTED));
            }
            ui.add_space(2.0);
        }
        let selected = shown.contains(&at);
        let frame = egui::Frame::new().inner_margin(5.0).corner_radius(CornerRadius::same(4))
            .fill(if selected { SELECTED } else { Color32::TRANSPARENT })
            .stroke(Stroke::new(1.0, if active == Some(at) { ACCENT } else { Color32::TRANSPARENT }));
        let row = frame.show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                let (place, _) = ui.allocate_exact_size(vec2(44.0, 44.0), Sense::hover());
                ui.painter().rect_filled(place, 2.0, Color32::BLACK);
                if let Some(thumbnail) = app.thumbnails.get(&at) {
                    let size = thumbnail.texture.resolution_vec2();
                    let fit = size * (44.0 / size.max_elem());
                    let uv = egui::Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1.0, 1.0));
                    ui.painter().image(thumbnail.texture.id(), egui::Rect::from_center_size(place.center(), fit), uv, Color32::WHITE);
                }
                ui.vertical(|ui| {
                    ui.add(egui::Label::new(series_title(header)).truncate());
                    let number = header.series_number.map(|number| format!(" · S{number}")).unwrap_or_default();
                    let images = if series.items.len() == 1 { "1 image".into() } else { format!("{} images", series.items.len()) };
                    ui.label(RichText::new(format!("{}{number} · {images}", header.modality)).small().color(MUTED));
                });
            });
        });
        let response = ui.interact(row.response.rect, ui.scope_id().with(("series", at)), Sense::click_and_drag());
        response.dnd_set_drag_payload(at);
        if response.clicked() {
            open = Some(at);
        }
    }
    let hidden = app.series.iter().filter(|series| series.hidden).count();
    if hidden > 0 {
        ui.checkbox(&mut app.show_hidden, RichText::new(format!("Show scouts and summaries ({hidden})")).small());
    }
    if app.unshown > 0 {
        ui.colored_label(WARNING, format!("{} images not shown (multiframe or unsupported format)", app.unshown));
    }
    if let Some(series) = open {
        let doc = app.panes.get(app.active).map_or(0, |pane| pane.doc);
        app.open_series(doc, series);
    }
}

pub fn downloads(app: &mut App, ui: &mut Ui) {
    let Some(studies) = app.downloads.take() else { return };
    let (mut keep, mut chosen, mut refresh) = (true, None, false);
    egui::Window::new("Downloads").open(&mut keep).default_size([640.0, 420.0]).show(ui.ctx(), |ui| {
        ui.horizontal(|ui| {
            ui.label(RichText::new("Studies saved by the current PACSman. This preview only reads them.").color(MUTED));
            refresh = ui.button("Refresh").clicked();
        });
        ui.separator();
        if studies.is_empty() {
            ui.label("No downloaded studies were found on this computer.");
        }
        ScrollArea::vertical().auto_shrink([false; 2]).show(ui, |ui| {
            for study in &studies {
                let title = if study.patient.is_empty() { "Name unavailable" } else { &study.patient };
                let detail = format!("{} · {} · {} · {} images · {} MB", date_time(&study.date, &study.time), study.modalities,
                    study.description, study.images, study.bytes >> 20);
                let text = RichText::new(format!("{title}   {}\n{detail}", study.patient_id));
                if ui.add(Button::new(text).min_size(vec2(ui.available_width(), 0.0))).clicked() {
                    chosen = Some(study.folder.clone());
                }
            }
        });
    });
    if let Some(folder) = chosen {
        app.import(vec![folder]);
    } else if keep {
        app.downloads = Some(if refresh { cached::list() } else { studies });
    }
}
