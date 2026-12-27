//! `--measure`: opens a study, scrolls it like a hurried reader and writes the timings to a file.

use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

use eframe::egui::{Event, Modifiers, MouseWheelSource, MouseWheelUnit, RawInput, TouchPhase, vec2};
use serde_json::json;

use crate::{app::App, mpr::{Mode, rotate}, system};

/// Wheel notches in a burst, and the pause that follows.
const BURST: usize = 30;
/// Bursts per phase, and the seconds after which a slow screen may do fewer.
const BURSTS: usize = 12;
const LONGEST: Duration = Duration::from_secs(15);
const PAUSE: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug, PartialEq)]
enum Phase {
    Opening,
    Bursts,
    Slabs,
    /// Rotating all planes, drawn in full every time.
    Turning,
    TurningMip,
    Idle,
}

pub struct Measuring {
    report: PathBuf,
    started: Instant,
    phase: Phase,
    since: Instant,
    phase_started: Instant,
    frame: Option<Instant>,
    sent: usize,
    burst: Option<Instant>,
    bursts: usize,
    first_image: Option<f64>,
    all_images: Option<f64>,
    /// Time from a scroll step to its image, in milliseconds.
    pub waited: Vec<f64>,
    /// Time from the last wheel step of a burst until its last image shows.
    tail: Vec<f64>,
    last: Option<Instant>,
    skipped: usize,
    work: Vec<f64>,
    gaps: Vec<f64>,
    results: serde_json::Map<String, serde_json::Value>,
    peak: u64,
}

fn summary(values: &mut Vec<f64>) -> serde_json::Value {
    values.sort_by(f64::total_cmp);
    let at = |share: f64| values.get(((values.len().max(1) - 1) as f64 * share).round() as usize).map(|v| (v * 100.0).round() / 100.0);
    let result = json!({ "count": values.len(), "median": at(0.5), "p95": at(0.95), "p99": at(0.99), "worst": at(1.0) });
    values.clear();
    result
}

impl Measuring {
    pub fn new(report: PathBuf) -> Measuring {
        let now = Instant::now();
        Measuring {
            report, started: now, phase: Phase::Opening, since: now, phase_started: now, frame: None, sent: 0, burst: None, bursts: 0,
            first_image: None, all_images: None, waited: Vec::new(), tail: Vec::new(), last: None, skipped: 0, work: Vec::new(), gaps: Vec::new(), results: Default::default(), peak: 0,
        }
    }

    /// Adds wheel events while a burst runs, at 180 notches a second, which is a very fast spin.
    pub fn feed(&mut self, input: &mut RawInput) {
        if !matches!(self.phase, Phase::Bursts | Phase::Slabs) || self.sent >= BURST {
            return;
        }
        let Some(screen) = input.screen_rect else { return };
        input.events.push(Event::PointerMoved(screen.min + screen.size() * vec2(0.45, 0.5)));
        let direction = if self.bursts % 4 < 2 { -1.0 } else { 1.0 };
        let started = *self.burst.get_or_insert_with(Instant::now);
        let due = ((started.elapsed().as_secs_f64() * 180.0) as usize + 1).min(BURST);
        while self.sent < due {
            input.events.push(Event::MouseWheel { unit: MouseWheelUnit::Line, delta: vec2(0.0, direction), phase: TouchPhase::Move, source: MouseWheelSource::Wheel, modifiers: Modifiers::NONE });
            self.sent += 1;
        }
    }

    fn next(&mut self, app: &mut App, name: &str, phase: Phase) {
        let skipped = app.skipped - std::mem::replace(&mut self.skipped, app.skipped);
        self.results.insert(name.into(), json!({
            "scroll_to_image_ms": summary(&mut self.waited),
            "images_after_the_wheel_stops_ms": summary(&mut self.tail),
            "images_passed_over": skipped,
            "largest_step": std::mem::take(&mut app.largest_step),
            "drawing_code_ms": summary(&mut self.work),
            "between_frames_ms": summary(&mut self.gaps),
        }));
        self.phase = phase;
        self.phase_started = Instant::now();
        self.since = Instant::now();
        (self.sent, self.bursts) = (0, 0);
    }

    /// Runs once a frame. Returns false when finished.
    pub fn advance(&mut self, app: &mut App, work: Duration) -> bool {
        let now = Instant::now();
        let gap = self.frame.replace(now).map(|last| (now - last).as_secs_f64() * 1000.0);
        let elapsed = (now - self.started).as_secs_f64();
        self.peak = self.peak.max(system::private_memory());
        if self.phase == Phase::Opening {
            let stack = app.docs[0].stack.clone();
            if self.first_image.is_none() && app.panes.iter().any(|pane| pane.frame.is_some()) {
                self.first_image = Some(elapsed);
            }
            if self.all_images.is_none() && stack.is_some_and(|stack| stack.is_complete()) && app.is_settled() {
                self.all_images = Some(elapsed);
                self.since = now;
            }
            if app.message.is_some() || elapsed > 300.0 {
                eprintln!("The study did not open: {}", app.message.as_deref().unwrap_or("timed out"));
                return false;
            }
            // While a study arrives, scrolling starts with the first images.
            let arriving = app.arriving.as_ref().is_some_and(|arriving| !arriving.finished);
            if arriving && self.first_image.is_some() && app.docs[0].stack.as_ref().is_some_and(|stack| stack.len() >= 60) {
                self.phase = Phase::Bursts;
                self.phase_started = Instant::now();
                self.waited.clear();
                return true;
            }
            if arriving {
                self.all_images = None;
                return true;
            }
            if self.all_images.is_some() && self.since.elapsed() > Duration::from_secs(1) {
                self.results.insert("memory_open_mb".into(), json!(system::private_memory() >> 20));
                self.phase = Phase::Bursts;
                self.phase_started = Instant::now();
                (self.sent, self.bursts) = (0, 0);
                self.waited.clear();
            }
            return true;
        }
        if matches!(self.phase, Phase::Turning | Phase::TurningMip) {
            if self.sent > 1 {
                self.work.push(work.as_secs_f64() * 1000.0);
                self.gaps.extend(gap);
            }
            self.sent += 1;
            self.waited.clear();
            if self.sent <= 40 && let Some(mut planes) = app.oblique(0) {
                for view in &mut planes.views {
                    for axis in [&mut view.h, &mut view.v, &mut view.n] {
                        *axis = rotate(rotate(*axis, [0.0, 0.0, 1.0], 0.01), [1.0, 0.0, 0.0], 0.007);
                    }
                }
                app.set_oblique(0, planes);
            } else if self.phase == Phase::Turning {
                self.next(app, "rotated", Phase::TurningMip);
                app.set_mode(0, Mode::Mip);
            } else {
                self.next(app, "rotated_mip", Phase::Idle);
            }
            return true;
        }
        if self.phase != Phase::Idle {
            if self.sent >= BURST && app.is_settled() && let Some(last) = self.last.take() {
                self.tail.push(last.elapsed().as_secs_f64() * 1000.0);
            }
            if self.sent < BURST || !app.is_settled() {
                self.last = if self.sent < BURST { Some(now) } else { self.last };
                self.work.push(work.as_secs_f64() * 1000.0);
                // The first frame of a burst follows a pause.
                if self.sent > 3 {
                    self.gaps.extend(gap);
                }
                self.since = now;
            } else if self.since.elapsed() > PAUSE {
                self.bursts += 1;
                self.sent = 0;
                self.burst = None;
                let arriving = app.arriving.as_ref().is_some_and(|arriving| !arriving.finished);
                if (self.bursts >= BURSTS || self.phase_started.elapsed() > LONGEST) && !arriving {
                    if self.phase == Phase::Bursts && app.docs[0].volume().is_some() {
                        self.next(app, "plain", Phase::Slabs);
                        app.set_mode(0, Mode::Mip);
                    } else {
                        let slabs = self.phase == Phase::Slabs;
                        self.next(app, if slabs { "mip" } else { "plain" }, if slabs { Phase::Turning } else { Phase::Idle });
                        app.set_mode(0, Mode::Slice);
                    }
                }
            }
            return true;
        }
        if self.since.elapsed() < Duration::from_secs(1) {
            return true;
        }
        let stack = app.docs[0].stack.as_ref();
        self.results.insert("images".into(), json!(stack.map(|stack| stack.len())));
        self.results.insert("first_image_s".into(), json!(self.first_image));
        self.results.insert("all_images_s".into(), json!(self.all_images));
        self.results.insert("memory_after_mb".into(), json!(system::private_memory() >> 20));
        self.results.insert("memory_peak_mb".into(), json!(self.peak >> 20));
        let text = serde_json::to_string_pretty(&self.results).unwrap_or_default();
        if let Err(error) = std::fs::write(&self.report, text) {
            eprintln!("The report could not be written: {error}");
        }
        false
    }
}
