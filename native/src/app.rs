//! The application: open studies, layouts, scrolling and everything the panes share.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc,
        atomic::Ordering,
        mpsc::{Receiver, channel},
    },
    thread,
    time::{Duration, Instant},
};

use eframe::egui::{self, Color32, Key, Modifiers, Rect, Ui, Vec2, vec2};

use crate::{
    cached,
    find::Search,
    header::Header,
    import::{self, Import, Progress},
    measure::Marks,
    mpr::{Frame, Mode, Oblique, Plane, Vec3},
    pacs::{self, Retrieval},
    series::{self, Item, Series},
    slice::Slice,
    stack::Stack,
    view::{Content, Doc, FrameKey, Pane},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tool {
    Scroll,
    Level,
    Rotate,
    Zoom,
    Pan,
    Ruler,
    Ellipse,
}

impl Tool {
    pub const ALL: [(Tool, &'static str, &'static str, Key); 7] = [
        (Tool::Scroll, "Scroll", "B", Key::B),
        (Tool::Level, "Window", "X", Key::X),
        (Tool::Rotate, "3D Rotate", "R", Key::R),
        (Tool::Zoom, "Zoom", "Z", Key::Z),
        (Tool::Pan, "Pan", "M", Key::M),
        (Tool::Ruler, "Ruler", "D", Key::D),
        (Tool::Ellipse, "Ellipse", "E", Key::E),
    ];
}

/// Name, center and width. The first ten have the number keys 1 to 9 and 0.
pub const PRESETS: [(&str, f64, f64); 12] = [
    ("Default", 0.0, 0.0),
    ("Brain", 35.0, 70.0),
    ("IAC", 600.0, 4095.0),
    ("Spine", 60.0, 300.0),
    ("Bone", 800.0, 2000.0),
    ("Lung", -600.0, 1600.0),
    ("Abdomen", 60.0, 360.0),
    ("Liver", 100.0, 200.0),
    ("Cardiac", 90.0, 750.0),
    ("Colon", 0.0, 2000.0),
    ("CTA", 370.0, 1400.0),
    ("Subdural", 50.0, 350.0),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layout {
    Grid(usize, usize),
    /// One series in three planes, axial largest.
    Mpr,
    /// Series side by side, each in three planes.
    Compare(usize),
}

impl Layout {
    fn docs(self) -> usize {
        match self {
            Layout::Grid(rows, cols) => rows * cols,
            Layout::Mpr => 1,
            Layout::Compare(count) => count,
        }
    }

    fn panes(self) -> Vec<Pane> {
        match self {
            Layout::Grid(..) => (0..self.docs()).map(|doc| Pane::new(doc, Plane::Axial)).collect(),
            _ => (0..self.docs()).flat_map(|doc| Plane::ALL.map(|plane| Pane::new(doc, plane))).collect(),
        }
    }

    /// Where each pane goes, in the order of `panes`.
    fn rects(self, area: Rect) -> Vec<Rect> {
        const GAP: f32 = 4.0;
        let cell = |row: usize, col: usize, rows: usize, cols: usize| {
            let size = vec2((area.width() - GAP * (cols - 1) as f32) / cols as f32, (area.height() - GAP * (rows - 1) as f32) / rows as f32);
            Rect::from_min_size(area.min + vec2((size.x + GAP) * col as f32, (size.y + GAP) * row as f32), size)
        };
        match self {
            Layout::Grid(rows, cols) => (0..rows * cols).map(|at| cell(at / cols, at % cols, rows, cols)).collect(),
            Layout::Mpr => {
                let main = (area.width() - GAP) * 2.0 / 3.0;
                let side = area.width() - GAP - main;
                let half = (area.height() - GAP) / 2.0;
                let right = area.min.x + main + GAP;
                vec![
                    Rect::from_min_size(area.min, vec2(main, area.height())),
                    Rect::from_min_size(egui::pos2(right, area.min.y), vec2(side, half)),
                    Rect::from_min_size(egui::pos2(right, area.min.y + half + GAP), vec2(side, half)),
                ]
            }
            Layout::Compare(count) => (0..count).flat_map(|col| (0..3).map(move |row| (row, col))).map(|(row, col)| cell(row, col, 3, count)).collect(),
        }
    }
}

pub struct Importing {
    pub progress: Arc<Progress>,
    result: Receiver<Import>,
}

pub struct Thumbnail {
    pub texture: egui::TextureHandle,
}

struct Preview {
    generation: u64,
    series: usize,
    size: [usize; 2],
    pixels: Vec<Color32>,
}

/// Seconds the picture may trail behind the wheel. Scrolling shows every image in turn while it can keep up
/// within this time. Behind a faster wheel it takes steps of two or three, evenly, instead of one jump.
const TRAIL: f64 = 0.13;
/// The fewest pictures that a backlog is spread over, however slow the screen is.
const SPREAD: usize = 4;

/// How many images to move at once, with this many waiting. A slow screen trails longer rather than jump far:
/// the first steps of a burst are never more than a quarter of what is waiting.
fn stride(left: usize, pace: f64) -> usize {
    left.div_ceil(((TRAIL / pace) as usize).clamp(SPREAD, 20))
}

/// Images still to scroll through.
struct Pending {
    pane: usize,
    steps: isize,
    wheel: bool,
}

/// A study on its way from the PACS.
pub struct Arriving {
    pub retrieval: Arc<Retrieval>,
    shown: usize,
    next: Instant,
    pub finished: bool,
}

pub struct App {
    pub context: egui::Context,
    pub series: Vec<Series>,
    pub unshown: usize,
    pub message: Option<String>,
    pub importing: Option<Importing>,
    pub arriving: Option<Arriving>,
    pub search: Option<Search>,
    chosen: Option<Receiver<Vec<PathBuf>>>,
    pub docs: Vec<Doc>,
    pub panes: Vec<Pane>,
    /// Which pane lies in each place. Panes can swap places.
    pub places: Vec<usize>,
    pub layout: Layout,
    /// Until a layout is chosen, CT opens in MPR and everything else in a single pane.
    pub automatic: bool,
    pub active: usize,
    pub expanded: Option<usize>,
    pub tool: Tool,
    pub crosshair: bool,
    pub annotations: bool,
    pub sync: bool,
    pub marks: Marks,
    pub next_mark: u64,
    pub selected: Option<u64>,
    pub gesture: Option<crate::panes::Gesture>,
    pub wheel: f32,
    /// Series opened recently, newest last. Going back to one needs no reading.
    recent: Vec<(usize, Arc<Stack>)>,
    /// Where each series was left.
    left_at: HashMap<usize, [usize; 3]>,
    last_viewed: Option<Header>,
    pub thumbnails: HashMap<usize, Thumbnail>,
    previews: Option<Receiver<Preview>>,
    generation: u64,
    pub downloads: Option<Vec<cached::Study>>,
    pub show_hidden: bool,
    /// How long the last rotated drawing took, to choose the resolution during a drag.
    pending: Option<Pending>,
    /// When scrolling last moved, and the usual seconds between moves.
    moved: Option<Instant>,
    pace: f64,
    /// Images passed over without being shown, because the wheel was faster than the screen.
    pub skipped: usize,
    pub largest_step: usize,
    pub scratch: Vec<[u8; 4]>,
    pub memory: (Instant, u64),
    pub measuring: Option<crate::measuring::Measuring>,
    /// When the latest scroll step arrived whose image is not on screen yet.
    pub waiting: Option<Instant>,
}

/// Series kept open after leaving them.
const RECENT: usize = 6;

impl App {
    pub fn new(context: egui::Context, paths: Vec<PathBuf>) -> App {
        crate::chrome::style(&context);
        let mut app = App {
            context,
            series: Vec::new(),
            unshown: 0,
            message: None,
            importing: None,
            arriving: None,
            search: None,
            chosen: None,
            docs: vec![Doc::default()],
            panes: Layout::Grid(1, 1).panes(),
            places: vec![0],
            layout: Layout::Grid(1, 1),
            automatic: true,
            active: 0,
            expanded: None,
            tool: Tool::Scroll,
            crosshair: true,
            annotations: true,
            sync: false,
            marks: Marks::new(),
            next_mark: 1,
            selected: None,
            gesture: None,
            wheel: 0.0,
            recent: Vec::new(),
            left_at: HashMap::new(),
            last_viewed: None,
            thumbnails: HashMap::new(),
            previews: None,
            generation: 0,
            downloads: None,
            show_hidden: false,
            pending: None,
            moved: None,
            pace: 1.0 / 60.0,
            skipped: 0,
            largest_step: 0,
            scratch: Vec::new(),
            memory: (Instant::now(), 0),
            measuring: None,
            waiting: None,
        };
        if !paths.is_empty() {
            app.import(paths);
        }
        app
    }

    // ---------------------------------------------------------------- opening

    pub fn import(&mut self, paths: Vec<PathBuf>) {
        self.stop_retrieval();
        self.cancel_import();
        let progress = Arc::new(Progress::default());
        let (send, result) = channel();
        let (shared, context) = (progress.clone(), self.context.clone());
        thread::spawn(move || {
            let import = import::read(&paths, &shared);
            let _ = send.send(import);
            context.request_repaint();
        });
        self.message = None;
        self.importing = Some(Importing { progress, result });
    }

    fn cancel_import(&mut self) {
        if let Some(importing) = self.importing.take() {
            importing.progress.cancelled.store(true, Ordering::Relaxed);
        }
    }

    pub fn choose(&mut self, zip: bool) {
        let (send, chosen) = channel();
        let context = self.context.clone();
        thread::spawn(move || {
            let dialog = rfd::FileDialog::new();
            let paths = if zip {
                dialog.add_filter("ZIP or DICOM files", &["zip", "dcm"]).add_filter("All files", &["*"]).pick_files()
            } else {
                dialog.pick_folder().map(|folder| vec![folder])
            };
            let _ = send.send(paths.unwrap_or_default());
            context.request_repaint();
        });
        self.chosen = Some(chosen);
    }

    pub fn close_study(&mut self) {
        self.stop_retrieval();
        self.clear_study();
    }

    pub fn stop_retrieval(&mut self) {
        if let Some(arriving) = self.arriving.take() {
            arriving.retrieval.stop();
        }
    }

    /// Opens a study from the PACS. Its images show as they come in.
    pub fn retrieve(&mut self, settings: pacs::Settings, server: pacs::Server, found: pacs::Found) {
        self.close_study();
        let context = self.context.clone();
        match Retrieval::start(settings, server, found, move || context.request_repaint_after(Duration::from_millis(100))) {
            Ok(retrieval) => self.arriving = Some(Arriving { retrieval, shown: 0, next: Instant::now(), finished: false }),
            Err(error) => self.message = Some(error),
        }
    }

    /// Loads the first study of a simulated PACS on this computer, to measure scrolling while one arrives.
    pub fn retrieve_simulated(&mut self) {
        let Some((settings, server)) = pacs::Settings::load().ok().and_then(|settings| Some((settings.clone(), settings.simulated()?.clone()))) else {
            self.message = Some("The selected PACS is not a simulated one on this computer.".into());
            return;
        };
        match pacs::search(&settings, &server, &pacs::Filters::default()).map(|mut found| found.pop()) {
            Ok(Some(found)) => self.retrieve(settings, server, found),
            Ok(None) => self.message = Some("The simulated PACS has no studies.".into()),
            Err(error) => self.message = Some(error),
        }
    }

    fn clear_study(&mut self) {
        self.cancel_import();
        for (_, stack) in self.recent.drain(..) {
            stack.close();
        }
        self.series.clear();
        self.unshown = 0;
        self.message = None;
        self.marks.clear();
        self.selected = None;
        self.gesture = None;
        self.pending = None;
        self.left_at.clear();
        self.last_viewed = None;
        self.thumbnails.clear();
        self.generation += 1;
        self.docs.iter_mut().for_each(|doc| *doc = Doc::default());
        self.panes.iter_mut().for_each(Pane::clear);
        if self.automatic {
            self.apply_layout(Layout::Grid(1, 1));
        }
    }

    fn poll(&mut self) {
        if let Some(paths) = self.chosen.as_ref().and_then(|chosen| chosen.try_recv().ok()) {
            self.chosen = None;
            if !paths.is_empty() {
                self.import(paths);
            }
        }
        if let Some(import) = self.importing.as_ref().and_then(|importing| importing.result.try_recv().ok()) {
            self.importing = None;
            self.show_import(import);
        } else if self.importing.is_some() {
            self.context.request_repaint_after(Duration::from_millis(150));
        }
        while let Some(preview) = self.previews.as_ref().and_then(|previews| previews.try_recv().ok()) {
            if preview.generation == self.generation {
                let image = egui::ColorImage::new(preview.size, preview.pixels);
                let texture = self.context.load_texture("thumbnail", image, egui::TextureOptions::LINEAR);
                self.thumbnails.insert(preview.series, Thumbnail { texture });
            }
        }
        self.poll_retrieval();
        let dropped: Vec<PathBuf> = self.context.input(|input| input.raw.dropped_files.iter().map(|file| file.path().to_owned()).collect());
        if !dropped.is_empty() {
            self.import(dropped);
        }
    }

    fn poll_retrieval(&mut self) {
        let Some(arriving) = &mut self.arriving else { return };
        if arriving.finished {
            return;
        }
        let outcome = arriving.retrieval.outcome();
        let received = arriving.retrieval.received.load(Ordering::Relaxed);
        if outcome.is_none() && (received == arriving.shown || Instant::now() < arriving.next) {
            self.context.request_repaint_after(Duration::from_millis(100));
            return;
        }
        let started = Instant::now();
        let unshown = arriving.retrieval.unshown.load(Ordering::Relaxed);
        let first = self.series.is_empty();
        if received != arriving.shown {
            arriving.shown = received;
            let items = arriving.retrieval.items();
            if first && (!items.is_empty() || outcome.is_some()) {
                self.show_import(Import { items, unshown, ..Import::default() });
            } else {
                self.grow(items);
            }
        }
        self.unshown = unshown;
        // Regrouping a large study takes a moment, so leave time between rounds for scrolling.
        let pause = (started.elapsed() * 20).clamp(Duration::from_millis(300), Duration::from_secs(3));
        if let Some(arriving) = &mut self.arriving {
            arriving.next = Instant::now() + pause;
            arriving.finished = outcome.is_some();
        }
        if let Some(Err(error)) = outcome {
            self.message = Some(error);
        }
        self.context.request_repaint_after(pause);
    }

    /// Takes in more images of the open study without disturbing what is on screen.
    fn grow(&mut self, items: Vec<Arc<Item>>) {
        for doc in 0..self.docs.len() {
            self.remember(doc);
        }
        let old = std::mem::take(&mut self.series);
        // A series is known by its identifier, or by its image when that is a row of its own.
        let name = |series: &Series| {
            let header = &series.items[0].header;
            if header.is_grayscale() { header.series.to_string() } else { header.sop.to_string() }
        };
        let thumbnails = std::mem::take(&mut self.thumbnails);
        let left_at = std::mem::take(&mut self.left_at);
        let recent = std::mem::take(&mut self.recent);
        self.series = series::group(items);
        let names: HashMap<String, usize> = self.series.iter().enumerate().map(|(at, series)| (name(series), at)).collect();
        let place: HashMap<usize, usize> = old.iter().enumerate().filter_map(|(at, series)| Some((at, *names.get(&name(series))?))).collect();
        self.thumbnails = thumbnails.into_iter().filter_map(|(from, thumbnail)| Some((*place.get(&from)?, thumbnail))).collect();
        self.load_thumbnails();
        for (from, mut at) in left_at {
            let Some(to) = place.get(&from) else { continue };
            if let Some(item) = old[from].items.get(at[0]) {
                at[0] = self.series[*to].items.iter().position(|other| other.header.sop == item.header.sop).unwrap_or(at[0]);
            }
            self.left_at.insert(*to, at);
        }
        let shown: HashSet<usize> = self.docs.iter().filter_map(|doc| doc.series).collect();
        for (from, stack) in recent {
            let Some(to) = place.get(&from).copied() else {
                stack.close();
                continue;
            };
            let series = &self.series[to];
            let same = series.items.len() == stack.items.len();
            if same {
                self.recent.push((to, stack.clone()));
            } else {
                stack.close();
            }
            if !shown.contains(&from) {
                continue;
            }
            let at = self.left_at.get(&to).copied();
            let next = if same { stack } else {
                let known: HashMap<Box<str>, Arc<Slice>> = stack.loaded().collect();
                let context = self.context.clone();
                let next = Stack::open(series, at.map_or(0, |at| at[0]), &known, move || context.request_repaint());
                self.recent.push((to, next.clone()));
                next
            };
            let mut mpr = false;
            for (number, doc) in self.docs.iter_mut().enumerate().filter(|(_, doc)| doc.series == Some(from)) {
                // Rotated planes are measured from the edges of the volume, which has just changed.
                if !same && doc.oblique.take().is_some() {
                    doc.revision += 1;
                }
                if let Some(at) = at {
                    doc.at[0] = at[0];
                }
                if let Some(geometry) = next.geometry.as_ref().filter(|_| !doc.centered) {
                    doc.at = [doc.at[0], geometry.rows / 2, geometry.cols / 2];
                    doc.centered = true;
                }
                doc.synced = doc.at.map(|at| at as f64);
                mpr |= next.geometry.is_some();
                doc.stack = Some(next.clone());
                for pane in self.panes.iter_mut().filter(|pane| pane.doc == number) {
                    // The old picture stays until the new one is ready.
                    if let Some((key, _)) = pane.frame.as_mut().filter(|(key, _)| key.series == from) {
                        key.series = to;
                        key.content = match key.content {
                            Content::Slice(_) if pane.plane == Plane::Axial => Content::Slice(doc.at[0]),
                            _ if same => key.content,
                            _ => Content::Outdated,
                        };
                    }
                }
            }
            if mpr && self.automatic && self.layout == Layout::Grid(1, 1) {
                self.apply_layout(Layout::Mpr);
            }
        }
        // The loop above looks series up by their old place, so the new one is set last.
        for doc in &mut self.docs {
            doc.series = doc.series.and_then(|from| place.get(&from).copied());
        }
    }

    fn show_import(&mut self, import: Import) {
        if import.items.is_empty() {
            self.message = Some(match (import.unshown, import.problems.first()) {
                (0, None) => "No DICOM images were found.".into(),
                (0, Some(problem)) => problem.clone(),
                (count, _) => format!("None of these {count} images can be shown yet (multiframe or unsupported format)."),
            });
            return;
        }
        self.clear_study();
        self.message = import.problems.first().cloned();
        self.unshown = import.unshown;
        self.series = series::group(import.items);
        self.load_thumbnails();
        let first = self.series.iter().position(|series| !series.hidden).unwrap_or(0);
        let study = self.series[first].items[0].header.study.clone();
        let ct = &*self.series[first].items[0].header.modality == "CT";
        let best = self.series.iter().position(|series| {
            ct && !series.hidden && series.geometry.is_some() && series.items[0].header.study == study
        });
        self.active = 0;
        self.open_series(0, best.unwrap_or(first));
    }

    fn load_thumbnails(&mut self) {
        self.generation += 1;
        let (send, previews) = channel();
        self.previews = Some(previews);
        let wanted: Vec<(usize, Arc<Item>)> = self.series.iter().enumerate().filter(|(at, series)| !series.hidden && !self.thumbnails.contains_key(at))
            .map(|(at, series)| (at, series.items[series.items.len() / 2].clone())).collect();
        let (generation, context) = (self.generation, self.context.clone());
        thread::spawn(move || {
            for (series, item) in wanted {
                let Ok(slice) = import::load(&item) else { continue };
                let frame = Frame::from_slice(Arc::new(slice), item.header.spacing, None);
                let (size, pixels) = crate::panes::thumbnail(&frame);
                if send.send(Preview { generation, series, size, pixels }).is_err() {
                    break;
                }
                context.request_repaint();
            }
        });
    }

    fn stack(&mut self, series: usize, start: usize) -> Arc<Stack> {
        if let Some(at) = self.recent.iter().position(|(other, _)| *other == series) {
            let entry = self.recent.remove(at);
            self.recent.push(entry);
        } else {
            let context = self.context.clone();
            let stack = Stack::open(&self.series[series], start, &HashMap::new(), move || context.request_repaint());
            self.recent.push((series, stack));
        }
        let stack = self.recent[self.recent.len() - 1].1.clone();
        let shown: HashSet<usize> = self.docs.iter().filter_map(|doc| doc.series).chain([series]).collect();
        let mut extra = self.recent.len().saturating_sub(RECENT.max(shown.len()));
        self.recent.retain(|(other, stack)| {
            if extra == 0 || shown.contains(other) {
                return true;
            }
            extra -= 1;
            stack.close();
            false
        });
        stack
    }

    fn remember(&mut self, doc: usize) {
        if let Some(series) = self.docs[doc].series {
            self.left_at.insert(series, self.docs[doc].at);
        }
    }

    pub fn open_series(&mut self, doc: usize, series: usize) {
        if self.docs[doc].series == Some(series) {
            return;
        }
        self.remember(doc);
        if self.automatic {
            let layout = if self.series[series].geometry.is_some() { Layout::Mpr } else { Layout::Grid(1, 1) };
            self.apply_layout(layout);
        }
        let doc = doc.min(self.docs.len() - 1);
        let items = &self.series[series].items;
        let planar = self.panes.iter().any(|pane| pane.doc == doc && pane.plane != Plane::Axial);
        let level = |app: &App| {
            let from = app.last_viewed.as_ref().filter(|_| !series::is_joined(&items[0].header))?;
            series::matching_slice(items, from)
        };
        let left = self.left_at.get(&series).copied();
        let axial = left.map(|at| at[0]).or_else(|| level(self))
            .unwrap_or_else(|| series::initial_index(items, planar && self.series[series].geometry.is_some()));
        let stack = self.stack(series, axial);
        stack.want(axial);
        let mut next = Doc { series: Some(series), at: [axial, 0, 0], ..Doc::default() };
        if let Some(at) = left {
            next.at = at;
            next.centered = true;
        } else if let Some(geometry) = &stack.geometry {
            next.at = [axial, geometry.rows / 2, geometry.cols / 2];
            next.centered = true;
        }
        next.synced = next.at.map(|at| at as f64);
        next.stack = Some(stack);
        // Images of the previous series stay up until the new ones are ready, so nothing flickers.
        self.docs[doc] = next;
        for pane in self.panes.iter_mut().filter(|pane| pane.doc == doc) {
            pane.reset();
            pane.error = None;
            if self.docs[doc].stack.as_ref().is_some_and(|stack| stack.geometry.is_none()) && pane.plane != Plane::Axial {
                pane.clear();
            }
        }
        self.selected = None;
        self.viewed(doc);
    }

    pub fn viewed(&mut self, doc: usize) {
        let doc = &self.docs[doc];
        if let (Some(series), Some(item)) = (doc.series, doc.stack.as_ref().and_then(|stack| stack.items.get(doc.at[0]))) {
            self.last_viewed = Some(item.header.clone());
            self.left_at.insert(series, doc.at);
        }
    }

    // ---------------------------------------------------------------- layout

    pub fn choose_layout(&mut self, layout: Layout) {
        self.automatic = false;
        self.apply_layout(layout);
        // Fill new places with the next series of the list.
        let mut shown: HashSet<usize> = self.docs.iter().filter_map(|doc| doc.series).collect();
        for doc in 0..self.docs.len() {
            if self.docs[doc].series.is_some() {
                continue;
            }
            let next = (0..self.series.len()).find(|at| !self.series[*at].hidden && !shown.contains(at));
            if let Some(series) = next {
                shown.insert(series);
                self.open_series(doc, series);
            }
        }
    }

    fn apply_layout(&mut self, layout: Layout) {
        self.expanded = None;
        self.gesture = None;
        if layout == self.layout {
            return;
        }
        let kept = self.panes.get(self.active).map_or(0, |pane| pane.doc);
        // The series being read moves to the first place when others have to go.
        if kept >= layout.docs() {
            self.docs.swap(0, kept);
        }
        self.docs.resize_with(layout.docs(), Doc::default);
        let mut old = std::mem::replace(&mut self.panes, layout.panes());
        for pane in &mut self.panes {
            let same = |other: &Pane| other.doc == pane.doc && other.plane == pane.plane && kept < layout.docs();
            if let Some(at) = old.iter().position(same) {
                *pane = old.swap_remove(at);
            }
        }
        self.places = (0..self.panes.len()).collect();
        self.layout = layout;
        self.active = if kept < layout.docs() { self.panes.iter().position(|pane| pane.doc == kept).unwrap_or(0) } else { 0 };
        for doc in &mut self.docs {
            doc.synced = doc.at.map(|at| at as f64);
        }
    }

    // ---------------------------------------------------------------- moving through images

    pub fn is_joined(&self, doc: usize) -> bool {
        self.docs[doc].stack.as_ref().is_some_and(|stack| series::is_joined(&stack.items[0].header))
    }

    /// Asks to scroll by a number of images. They are shown one after the other.
    pub fn scroll(&mut self, pane: usize, steps: isize, wheel: bool) {
        if steps == 0 {
            return;
        }
        match &mut self.pending {
            // Turning back takes effect at once.
            Some(pending) if pending.pane == pane && pending.steps.signum() == steps.signum() => pending.steps += steps,
            pending => *pending = Some(Pending { pane, steps, wheel }),
        }
    }

    /// Runs once per screen refresh.
    pub fn advance_scroll(&mut self) {
        let Some(Pending { pane, steps, wheel }) = self.pending.take() else {
            self.moved = None;
            return;
        };
        let Some(shown) = self.panes.get(pane) else { return };
        self.context.request_repaint();
        let left = steps.unsigned_abs();
        // Wait for an image that is still loading instead of passing over it.
        if stride(left, self.pace) == 1 && !self.shows_image(shown) {
            self.pending = Some(Pending { pane, steps, wheel });
            return;
        }
        if let Some(moved) = self.moved.replace(Instant::now()) {
            self.pace += (moved.elapsed().as_secs_f64().min(0.1) - self.pace) * 0.2;
        }
        let now = stride(left, self.pace);
        self.skipped += now - 1;
        self.largest_step = self.largest_step.max(now);
        let now = now as isize * steps.signum();
        self.step(pane, now, wheel);
        if steps != now {
            self.pending = Some(Pending { pane, steps: steps - now, wheel });
        }
    }

    /// Moves a pane by a number of images. The wheel also crosses between CR, DX and US series.
    pub fn step(&mut self, pane: usize, delta: isize, wheel: bool) {
        let (doc, plane) = (self.panes[pane].doc, self.panes[pane].plane);
        if delta == 0 || self.docs[doc].stack.is_none() {
            return;
        }
        self.waiting.get_or_insert_with(Instant::now);
        if wheel && self.is_joined(doc) && !self.sync && self.step_joined(doc, delta) {
            return;
        }
        if let (Some(volume), true) = (self.docs[doc].volume().cloned(), self.docs[doc].oblique.is_some()) {
            let step = volume.geometry.spacing.iter().copied().fold(volume.geometry.dz, f64::min);
            let entry = &mut self.docs[doc];
            if let Some(oblique) = &mut entry.oblique {
                let normal = oblique.views[plane as usize].n;
                if oblique.shift(&volume, normal.map(|value| value * step * delta as f64)) {
                    entry.revision += 1;
                    entry.at = [2, 1, 0].map(|axis| oblique.voxel(&volume)[axis]);
                }
            }
            return;
        }
        let entry = &mut self.docs[doc];
        let count = entry.count(plane);
        if count == 0 {
            return;
        }
        let axis = plane as usize;
        let before = entry.at[axis];
        entry.at[axis] = before.saturating_add_signed(delta).min(count - 1);
        entry.synced[axis] = entry.at[axis] as f64;
        let moved = entry.at[axis] as f64 - before as f64;
        if plane == Plane::Axial && let Some(stack) = &entry.stack {
            stack.want(entry.at[0]);
        }
        self.viewed(doc);
        if self.sync && moved != 0.0 {
            self.follow(doc, plane, moved);
        }
    }

    fn step_joined(&mut self, doc: usize, delta: isize) -> bool {
        let Some(current) = self.docs[doc].series else { return false };
        let study = self.series[current].items[0].header.study.clone();
        let slices: Vec<(usize, usize)> = self.series.iter().enumerate()
            .filter(|(_, series)| !series.hidden && series.items[0].header.study == study && series::is_joined(&series.items[0].header))
            .flat_map(|(at, series)| (0..series.items.len()).map(move |index| (at, index))).collect();
        let Some(at) = slices.iter().position(|slice| *slice == (current, self.docs[doc].at[0])) else { return false };
        let (series, index) = slices[at.saturating_add_signed(delta).min(slices.len() - 1)];
        if series == current {
            return false;
        }
        self.remember(doc);
        self.left_at.insert(series, [index, 0, 0]);
        self.open_series(doc, series);
        true
    }

    /// Moves the other series by the same distance in the patient, or by the same share of the stack.
    fn follow(&mut self, source: usize, plane: Plane, moved: f64) {
        let axis = plane as usize;
        let describe = |doc: &Doc| {
            let stack = doc.stack.as_ref()?;
            let frame = stack.items[0].header.frame_of_reference.clone();
            let step = stack.geometry.as_ref().map(|geometry| match plane {
                Plane::Axial => geometry.dz,
                Plane::Coronal => geometry.spacing[0] * if geometry.flip_y { -1.0 } else { 1.0 },
                Plane::Sagittal => geometry.spacing[1] * if geometry.flip_x { -1.0 } else { 1.0 },
            });
            Some((frame, step, doc.count(plane)))
        };
        let Some((frame, step, count)) = describe(&self.docs[source]) else { return };
        for at in 0..self.docs.len() {
            if at == source || self.docs[at].oblique.is_some() {
                continue;
            }
            let Some((other_frame, other_step, other_count)) = describe(&self.docs[at]) else { continue };
            if count < 2 || other_count < 2 || !self.panes.iter().any(|pane| pane.doc == at && pane.plane == plane) {
                continue;
            }
            let travel = match (step, other_step) {
                (Some(step), Some(other)) if !frame.is_empty() && frame == other_frame => moved * step / other,
                _ => moved / (count - 1) as f64 * (other_count - 1) as f64,
            };
            let doc = &mut self.docs[at];
            doc.synced[axis] += travel;
            doc.at[axis] = doc.synced[axis].round().clamp(0.0, (other_count - 1) as f64) as usize;
            if plane == Plane::Axial && let Some(stack) = &doc.stack {
                stack.want(doc.at[0]);
            }
        }
    }

    pub fn toggle_sync(&mut self) {
        self.sync = !self.sync;
        for doc in &mut self.docs {
            doc.synced = doc.at.map(|at| at as f64);
        }
    }

    /// Moves the point where the planes cross, in voxels: column, row and slice.
    pub fn cross_at(&mut self, doc: usize, [x, y, z]: [usize; 3]) {
        let entry = &mut self.docs[doc];
        if entry.at == [z, y, x] {
            return;
        }
        entry.at = [z, y, x];
        entry.synced = entry.at.map(|at| at as f64);
        if let Some(stack) = &entry.stack {
            stack.want(z);
        }
        self.viewed(doc);
    }

    pub fn shift_oblique(&mut self, doc: usize, delta: Vec3) {
        let Some(volume) = self.docs[doc].volume().cloned() else { return };
        let entry = &mut self.docs[doc];
        if let Some(oblique) = &mut entry.oblique && oblique.shift(&volume, delta) {
            entry.revision += 1;
        }
    }

    /// The rotated planes, starting from the straight ones.
    pub fn oblique(&self, doc: usize) -> Option<Oblique> {
        let entry = &self.docs[doc];
        let volume = entry.volume()?;
        Some(entry.oblique.clone().unwrap_or_else(|| Oblique::new(volume, [entry.at[2], entry.at[1], entry.at[0]])))
    }

    pub fn set_oblique(&mut self, doc: usize, oblique: Oblique) {
        self.docs[doc].oblique = Some(oblique);
        self.docs[doc].revision += 1;
    }

    pub fn reset_planes(&mut self, doc: usize) {
        let Some(volume) = self.docs[doc].volume().cloned() else { return };
        if let Some(oblique) = self.docs[doc].oblique.take() {
            self.cross_at(doc, oblique.voxel(&volume));
        }
    }

    pub fn reset_view(&mut self) {
        let Some(pane) = self.panes.get(self.active) else { return };
        let doc = pane.doc;
        self.reset_planes(doc);
        let together = self.layout != Layout::Grid(1, 1) && !matches!(self.layout, Layout::Grid(..));
        for (at, pane) in self.panes.iter_mut().enumerate() {
            if at == self.active || (together && pane.doc == doc) {
                pane.reset();
            }
        }
    }

    pub fn preset(&mut self, number: usize) {
        let Some(active) = self.panes.get(self.active) else { return };
        let doc = active.doc;
        let (_, center, width) = PRESETS[number];
        for (at, pane) in self.panes.iter_mut().enumerate() {
            let color = pane.frame.as_ref().is_none_or(|(_, frame)| frame.is_color());
            if !color && (at == self.active || pane.doc == doc) {
                pane.window = (number > 0).then_some((center, width));
            }
        }
    }

    /// Dragging the window changes every visible image of the same kind.
    pub fn drag_window(&mut self, source: usize, delta: Vec2) {
        let Some((_, frame)) = self.panes[source].frame.clone() else { return };
        let (center, width) = self.panes[source].window.unwrap_or((frame.center, frame.width));
        let next = (center + f64::from(delta.y) * 3.0, (width + f64::from(delta.x) * 3.0).max(1.0));
        for (at, pane) in self.panes.iter_mut().enumerate() {
            let alike = pane.frame.as_ref().is_some_and(|(_, other)| {
                !frame.is_color() && !other.is_color() && other.uncalibrated == frame.uncalibrated
            });
            if at == source || alike {
                pane.window = Some(next);
            }
        }
    }

    // ---------------------------------------------------------------- images

    /// Brings a pane's image up to date. An image that is still loading leaves the previous one up.
    pub fn update_frame(&mut self, at: usize) {
        let pane = &self.panes[at];
        let doc = &self.docs[pane.doc];
        let (Some(series), Some(stack)) = (doc.series, &doc.stack) else { return };
        let (plane, axis) = (pane.plane, pane.plane as usize);
        let thickness = doc.thickness(plane);
        let content = if doc.oblique.is_some() {
            Content::Oblique { revision: doc.revision, mode: doc.mode(), thickness: thickness.slab.unwrap_or(0.0) }
        } else if let Some(slab) = thickness.slab {
            Content::Slab(doc.at[axis], doc.mode(), slab)
        } else if plane == Plane::Axial {
            Content::Slice(doc.at[0])
        } else {
            Content::Cut(doc.at[axis])
        };
        let key = FrameKey { series, plane, content };
        if pane.frame.as_ref().is_some_and(|(shown, _)| *shown == key) {
            return;
        }
        let mut error = None;
        let frame = match content {
            Content::Slice(index) => match stack.get(index) {
                None => {
                    stack.want(index);
                    None
                }
                Some(Ok(slice)) => Some(Frame::from_slice(slice.clone(), stack.items[index].header.spacing, stack.window)),
                Some(Err(reason)) => {
                    error = Some(format!("This image could not be decoded.\n{reason}"));
                    None
                }
            },
            Content::Cut(index) => doc.volume().map(|volume| volume.cut(plane, index)),
            Content::Slab(index, mode, thickness) => doc.volume().map(|volume| volume.slab(plane, index, mode, thickness)),
            Content::Outdated => None,
            Content::Oblique { mode, thickness, .. } => {
                doc.volume().zip(doc.oblique.as_ref()).map(|(volume, oblique)| volume.oblique(oblique, plane, mode, thickness))
            }
        };
        let pane = &mut self.panes[at];
        if let Some(frame) = frame {
            let other = pane.frame.as_ref().is_some_and(|(shown, _)| shown.series != series);
            if other {
                pane.texture = None;
            }
            pane.frame = Some((key, Arc::new(frame)));
            pane.error = None;
        } else if error.is_some() {
            pane.frame = None;
            pane.error = error;
        }
    }

    /// Whether scrolling is over and every pane shows the image it should.
    pub fn is_settled(&self) -> bool {
        self.pending.is_none() && self.shows_images()
    }

    fn shows_images(&self) -> bool {
        self.panes.iter().all(|pane| self.shows_image(pane))
    }

    fn shows_image(&self, pane: &Pane) -> bool {
        let doc = &self.docs[pane.doc];
        pane.error.is_some() || match (&pane.frame, doc.series) {
            (_, None) => true,
            (None, Some(_)) => false,
            (Some((key, _)), Some(series)) => key.series == series && match key.content {
                Content::Slice(at) | Content::Cut(at) | Content::Slab(at, ..) => at == doc.at[pane.plane as usize],
                Content::Outdated => false,
                Content::Oblique { revision, .. } => revision == doc.revision,
            },
        }
    }

    fn keys(&mut self, ui: &Ui) {
        if ui.ctx().egui_wants_keyboard_input() {
            return;
        }
        let pressed = |key: Key| ui.input(|input| input.modifiers == Modifiers::NONE && input.key_pressed(key));
        let shifted = |key: Key| ui.input(|input| input.modifiers == Modifiers::SHIFT && input.key_pressed(key));
        for (tool, _, _, key) in Tool::ALL {
            if pressed(key) {
                self.tool = tool;
            }
        }
        let digits = [Key::Num1, Key::Num2, Key::Num3, Key::Num4, Key::Num5, Key::Num6, Key::Num7, Key::Num8, Key::Num9, Key::Num0];
        for (number, key) in digits.into_iter().enumerate() {
            if pressed(key) {
                self.preset(number);
            }
        }
        for (plane, key) in [(Plane::Axial, Key::A), (Plane::Coronal, Key::C), (Plane::Sagittal, Key::S)] {
            if pressed(key) {
                self.set_plane(self.active, plane);
            }
        }
        if pressed(Key::F3) {
            self.crosshair = !self.crosshair;
        }
        if shifted(Key::R) {
            self.reset_view();
        }
        if shifted(Key::Backspace) {
            self.marks.clear();
        }
        if pressed(Key::Delete) {
            self.delete_selected();
        }
        for (key, delta) in [(Key::ArrowLeft, -1), (Key::ArrowDown, -1), (Key::ArrowRight, 1), (Key::ArrowUp, 1)] {
            let count = ui.input(|input| input.num_presses(key));
            if count > 0 && self.active < self.panes.len() {
                self.scroll(self.active, delta * count as isize, false);
            }
        }
    }

    pub fn delete_selected(&mut self) {
        if let Some(selected) = self.selected.take() {
            self.marks.values_mut().for_each(|marks| marks.retain(|mark| mark.id != selected));
        }
    }

    pub fn set_plane(&mut self, pane: usize, plane: Plane) {
        let doc = self.panes[pane].doc;
        if self.panes[pane].plane == plane || (plane != Plane::Axial && self.docs[doc].volume().is_none()) {
            return;
        }
        // With all three planes on screen, the two trade places instead.
        if let Some(other) = self.panes.iter().position(|other| other.doc == doc && other.plane == plane) {
            let place = |pane| self.places.iter().position(|at| *at == pane);
            if let (Some(a), Some(b)) = (place(pane), place(other)) {
                self.places.swap(a, b);
            }
            self.active = other;
            return;
        }
        self.panes[pane].plane = plane;
        self.panes[pane].clear();
    }

    pub fn rects(&self, area: Rect) -> Vec<(usize, Rect)> {
        if let Some(pane) = self.expanded {
            return vec![(pane, area)];
        }
        self.places.iter().copied().zip(self.layout.rects(area)).collect()
    }

    /// Modes only make sense where there is a volume.
    pub fn set_mode(&mut self, doc: usize, mode: Mode) {
        self.docs[doc].mode = Some(mode);
        self.docs[doc].revision += 1;
    }
}

impl eframe::App for App {
    fn raw_input_hook(&mut self, _context: &egui::Context, input: &mut egui::RawInput) {
        if let Some(measuring) = &mut self.measuring {
            measuring.feed(input);
        }
    }

    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        let started = Instant::now();
        self.poll();
        self.keys(ui);
        crate::chrome::header(self, ui);
        crate::chrome::sidebar(self, ui);
        crate::panes::show(self, ui);
        crate::chrome::downloads(self, ui);
        crate::find::show(self, ui);
        if self.waiting.is_some() && self.shows_images() {
            let waited = self.waiting.take().map(|since| since.elapsed());
            if let (Some(measuring), Some(waited)) = (&mut self.measuring, waited) {
                measuring.waited.push(waited.as_secs_f64() * 1000.0);
            }
        }
        if let Some(mut measuring) = self.measuring.take() {
            if measuring.advance(self, started.elapsed()) {
                self.measuring = Some(measuring);
                self.context.request_repaint();
            } else {
                self.context.send_viewport_cmd(egui::ViewportCommand::Close);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::stride;

    /// Turns the wheel by 30 notches and returns the steps taken and the seconds until it settles.
    fn burst(notches_per_second: f64, frames_per_second: f64) -> (Vec<usize>, f64) {
        let (mut left, mut sent, mut steps) = (0, 0, Vec::new());
        let mut settled = 0.0;
        for frame in 0.. {
            let time = f64::from(frame) / frames_per_second;
            let due = ((time * notches_per_second) as usize + 1).min(30);
            left += due - sent;
            sent = due;
            if left == 0 && sent == 30 {
                return (steps, settled - 29.0 / notches_per_second);
            }
            let step = stride(left, 1.0 / frames_per_second);
            left -= step.min(left);
            steps.push(step);
            settled = time;
        }
        unreachable!()
    }

    #[test]
    fn a_very_slow_screen_does_not_jump() {
        let (steps, _) = burst(180.0, 4.0);
        assert!(steps.iter().all(|step| *step <= 8), "{steps:?}");
        println!("180/s at 4 frames/s: {steps:?}");
    }

    #[test]
    fn scrolling_neither_jumps_nor_trails() {
        // An ordinary fast flick shows every image.
        assert!(burst(60.0, 60.0).0.iter().all(|step| *step == 1));
        for (notches, frames, largest) in [(120.0, 60.0, 3), (180.0, 60.0, 4), (60.0, 30.0, 4), (180.0, 144.0, 2)] {
            let (steps, late) = burst(notches, frames);
            assert!(steps.iter().all(|step| *step <= largest), "{notches}/s at {frames} frames/s: {steps:?}");
            assert!(steps.windows(2).all(|pair| pair[0].abs_diff(pair[1]) <= 1), "{notches}/s at {frames} frames/s: {steps:?}");
            assert!(late < 0.26, "{notches}/s at {frames} frames/s settles after {late:.2} s");
            println!("{notches}/s at {frames} frames/s: {steps:?}, {late:.2} s");
        }
    }
}
