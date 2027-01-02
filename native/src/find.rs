//! The window that finds studies on the PACS.

use std::sync::mpsc::{Receiver, channel};

use chrono::{Days, Local};
use eframe::egui::{self, Align2, Button, ComboBox, FontId, Key, RichText, ScrollArea, Sense, TextEdit, Ui, vec2};

use crate::{
    app::App,
    cached, chrome,
    pacs::{self, Filters, Found, MOST_RESULTS, Settings},
};

const DATES: [(&str, Option<u64>); 6] =
    [("Today", Some(0)), ("Last 2 days", Some(1)), ("Last 7 days", Some(6)), ("Last 30 days", Some(29)), ("Last year", Some(365)), ("Any date", None)];
const MODALITIES: [&str; 6] = ["CT", "MR", "CR", "DX", "US", "MG"];

type Answer = Result<Vec<Found>, String>;

pub struct Search {
    settings: Result<Settings, String>,
    filters: Filters,
    dates: usize,
    answer: Option<Receiver<Answer>>,
    results: Option<Answer>,
    /// Studies the current PACSman already has.
    downloaded: Vec<cached::Study>,
}

impl Search {
    pub fn new() -> Search {
        Search { settings: Settings::load(), filters: Filters::default(), dates: 0, answer: None, results: None, downloaded: Vec::new() }
    }

    fn run(&mut self, context: &egui::Context) {
        let Ok(settings) = self.settings.clone() else { return };
        self.filters.date = DATES[self.dates].1.map_or(String::new(), |days| {
            let today = Local::now().date_naive();
            let first = today.checked_sub_days(Days::new(days)).unwrap_or(today);
            if days == 0 { today.format("%Y%m%d").to_string() } else { format!("{}-{}", first.format("%Y%m%d"), today.format("%Y%m%d")) }
        });
        let (filters, context) = (self.filters.clone(), context.clone());
        let (send, answer) = channel();
        std::thread::spawn(move || {
            let server = settings.servers[settings.selected].clone();
            let _ = send.send(pacs::search(&settings, &server, &filters));
            context.request_repaint();
        });
        self.answer = Some(answer);
        self.results = None;
        self.downloaded = cached::list();
    }
}

impl Default for Search {
    fn default() -> Self {
        Self::new()
    }
}

/// A result: two lines, cut off where the window ends.
fn row(ui: &mut Ui, height: f32, first: &str, second: &str) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(ui.available_width(), height), Sense::click());
    let visuals = ui.style().interact(&response);
    let painter = ui.painter_at(rect);
    painter.rect_filled(rect, 4.0, visuals.weak_bg_fill);
    painter.text(rect.min + vec2(8.0, 4.0), Align2::LEFT_TOP, first, FontId::proportional(14.0), visuals.text_color());
    painter.text(rect.min + vec2(8.0, 22.0), Align2::LEFT_TOP, second, FontId::proportional(11.5), visuals.text_color().gamma_multiply(0.7));
    response
}

pub fn show(app: &mut App, ui: &mut Ui) {
    let Some(mut search) = app.search.take() else { return };
    if let Some(answer) = search.answer.as_ref().and_then(|answer| answer.try_recv().ok()) {
        search.results = Some(answer);
        search.answer = None;
    }
    let (mut keep, mut chosen) = (true, None);
    egui::Window::new("Find on PACS").open(&mut keep).default_pos([260.0, 70.0]).default_size([860.0, 520.0]).show(ui.ctx(), |ui| {
        let mut run = false;
        match &mut search.settings {
            Err(error) => {
                ui.label(error.as_str());
                return;
            }
            Ok(settings) => {
                ui.horizontal_wrapped(|ui| {
                    ComboBox::from_id_salt("server").selected_text(settings.servers[settings.selected].name.clone()).show_ui(ui, |ui| {
                        for (at, server) in settings.servers.iter().enumerate() {
                            ui.selectable_value(&mut settings.selected, at, &server.name);
                        }
                    });
                    let filters = &mut search.filters;
                    for (text, hint, width) in [(&mut filters.patient, "Patient name or ID", 180.0), (&mut filters.accession, "Accession", 130.0)] {
                        let field = ui.add(TextEdit::singleline(text).hint_text(hint).desired_width(width).char_limit(64));
                        run |= field.lost_focus() && ui.input(|input| input.key_pressed(Key::Enter));
                    }
                    ComboBox::from_id_salt("dates").selected_text(DATES[search.dates].0).show_ui(ui, |ui| {
                        for (at, (name, _)) in DATES.iter().enumerate() {
                            ui.selectable_value(&mut search.dates, at, *name);
                        }
                    });
                    let shown = if filters.modality.is_empty() { "All types" } else { &filters.modality }.to_owned();
                    ComboBox::from_id_salt("modality").selected_text(shown).width(80.0).show_ui(ui, |ui| {
                        ui.selectable_value(&mut filters.modality, String::new(), "All types");
                        for modality in MODALITIES {
                            ui.selectable_value(&mut filters.modality, modality.into(), modality);
                        }
                    });
                    run |= ui.add_enabled(search.answer.is_none(), Button::new("Search")).clicked();
                });
            }
        }
        if run && search.answer.is_none() {
            search.run(ui.ctx());
        }
        ui.separator();
        if search.answer.is_some() {
            ui.label("Searching…");
        }
        match &search.results {
            None => {}
            Some(Err(error)) => {
                ui.label(error);
            }
            Some(Ok(found)) => {
                ui.label(RichText::new(match found.len() {
                    0 => "No studies match.".into(),
                    1 => "1 study".into(),
                    MOST_RESULTS => format!("The newest {MOST_RESULTS} studies. Narrow the search to see others."),
                    count => format!("{count} studies"),
                }).weak());
                let height = 40.0;
                ScrollArea::vertical().auto_shrink([false; 2]).show_rows(ui, height, found.len(), |ui, rows| {
                    for study in &found[rows] {
                        let local = search.downloaded.iter()
                            .find(|local| local.uid == study.study && study.images.is_none_or(|images| images <= local.images));
                        let title = if study.patient.is_empty() { "Name unavailable" } else { &study.patient };
                        let images = study.images.map(|images| format!(" · {images} images")).unwrap_or_default();
                        let place = if local.is_some() { " · Downloaded" } else { "" };
                        let first = format!("{title}   {}   {}", study.patient_id, study.accession);
                        let second = format!("{} · {} · {}{images}{place}", chrome::date_time(&study.date, &study.time), study.modalities, study.description);
                        if row(ui, height, &first, &second).clicked() {
                            chosen = Some((study.clone(), local.map(|local| local.folder.clone())));
                        }
                    }
                });
            }
        }
    });
    let settings = search.settings.clone();
    if chosen.is_none() && keep {
        app.search = Some(search);
    }
    match (chosen, settings) {
        (Some((_, Some(folder))), _) => app.import(vec![folder]),
        (Some((study, None)), Ok(settings)) => {
            let server = settings.servers[settings.selected].clone();
            app.retrieve(settings, server, study);
        }
        _ => {}
    }
}
