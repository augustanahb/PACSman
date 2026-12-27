//! Draws the image panes and handles the mouse in them, with the same gestures as the current viewer.

use eframe::egui::{
    self, Align2, Color32, CursorIcon, FontId, Mesh, PointerButton, Pos2, Rect, Sense, Shape as Paint, Stroke, StrokeKind,
    TextureOptions, Ui, Vec2, pos2, vec2,
};

use crate::{
    app::{App, Layout, Tool},
    chrome,
    measure::{self, Mark, Shape},
    mpr::{Frame, Oblique, Plane, Vec3, cross, dot, rotate},
    render::{self, Region, Window},
    view::{TextureKey, Transform, far_corner},
};

const GREEN: Color32 = Color32::from_rgb(0x64, 0xd9, 0x71);
const YELLOW: Color32 = Color32::from_rgb(0xf4, 0xc6, 0x62);
const PLANE_COLORS: [Color32; 3] = [Color32::from_rgb(0xdf, 0x75, 0x86), Color32::from_rgb(0x71, 0xc9, 0x93), Color32::from_rgb(0x76, 0xad, 0xe7)];

/// The part of the crosshair being dragged. Lines are named by the plane they stand for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Handle {
    Center,
    Line(Plane),
    Turn,
}

enum Action {
    Scroll { rest: f32 },
    Level,
    Zoom,
    Pan,
    /// In-plane rotation: the angle at the start and the pane's rotation then.
    Roll { from: f64, rotation: f64 },
    /// Tilts all planes together, starting from these.
    Tilt(Box<Oblique>),
    Cross(Handle),
    /// Turns the other planes around this one's normal.
    Turn { from: f64, start: Box<Oblique> },
    Mark(Mark),
    /// Moves one end of an existing ruler.
    Resize { id: u64, end: usize },
    Swap,
}

pub struct Gesture {
    pane: usize,
    button: PointerButton,
    start: Pos2,
    last: Pos2,
    moved: bool,
    chord: bool,
    action: Action,
}

impl Gesture {
    pub fn turns_planes(&self) -> bool {
        self.moved && (matches!(self.action, Action::Tilt(_) | Action::Turn { .. } | Action::Cross(_)))
    }
}

pub fn thumbnail(frame: &Frame) -> ([usize; 2], Vec<Color32>) {
    let reduce = frame.cols.max(frame.rows).div_ceil(96);
    let region = Region { x: 0, y: 0, cols: frame.cols, rows: frame.rows, reduce };
    let mut out = Vec::new();
    let window = Window { center: frame.center, width: frame.width.max(1e-3), invert: frame.invert, table: frame.voi_lut.is_some() };
    render::draw(frame, window, region, &mut out);
    let (cols, rows) = region.output();
    ([cols, rows], out.iter().map(|[r, g, b, _]| Color32::from_rgb(*r, *g, *b)).collect())
}

pub fn show(app: &mut App, ui: &mut Ui) {
    egui::CentralPanel::default().frame(egui::Frame::new().fill(chrome::BACKGROUND).inner_margin(4.0)).show(ui, |ui| {
        let area = ui.available_rect_before_wrap();
        if app.series.is_empty() {
            return welcome(app, ui, area);
        }
        let rects = app.rects(area);
        input(app, ui, &rects);
        for (pane, rect) in &rects {
            app.panes[*pane].rect = *rect;
            app.update_frame(*pane);
        }
        for (pane, rect) in rects {
            draw(app, ui, pane, rect);
        }
    });
}

fn welcome(app: &mut App, ui: &mut Ui, area: Rect) {
    ui.painter().rect_filled(area, 6.0, Color32::BLACK);
    let mut inner = ui.new_child(egui::UiBuilder::new().max_rect(area).layout(egui::Layout::top_down(egui::Align::Center)));
    inner.add_space((area.height() / 2.0 - 70.0).max(0.0));
    if let Some(importing) = &app.importing {
        use std::sync::atomic::Ordering;
        let (read, total) = (importing.progress.read.load(Ordering::Relaxed), importing.progress.total.load(Ordering::Relaxed));
        inner.heading("Opening…");
        inner.label(format!("{read} of {total} files"));
        inner.add(egui::ProgressBar::new(read as f32 / total.max(1) as f32).desired_width(260.0));
        return;
    }
    if app.arriving.as_ref().is_some_and(|arriving| !arriving.finished) {
        inner.heading("Loading from the PACS…");
        return;
    }
    inner.heading("No study open");
    inner.label("Drop a folder, DICOM files or a ZIP here.");
    inner.add_space(10.0);
    if inner.button("Open folder").clicked() {
        app.choose(false);
    }
    if inner.button("Open ZIP or files").clicked() {
        app.choose(true);
    }
    if let Some(message) = &app.message {
        inner.add_space(10.0);
        inner.colored_label(YELLOW, message);
    }
}

// -------------------------------------------------------------------- mouse

fn hovered(rects: &[(usize, Rect)], at: Pos2) -> Option<usize> {
    rects.iter().find(|(_, rect)| rect.contains(at)).map(|(pane, _)| *pane)
}

fn input(app: &mut App, ui: &mut Ui, rects: &[(usize, Rect)]) {
    // One widget per pane keeps menus and windows on top from passing clicks through.
    let mut over = None;
    for (pane, rect) in rects {
        let response = ui.interact(*rect, ui.scope_id().with(("pane", *pane)), Sense::click_and_drag());
        if response.contains_pointer() {
            over = Some(*pane);
        }
        if response.double_clicked() && app.panes[*pane].frame.is_some() {
            app.expanded = if app.expanded.is_some() { None } else { Some(*pane) };
            app.gesture = None;
        }
        response.context_menu(|ui| {
            app.active = *pane;
            chrome::pane_menu(app, ui, *pane);
        });
        if let Some(series) = response.dnd_release_payload::<usize>() {
            app.active = *pane;
            app.open_series(app.panes[*pane].doc, *series);
        }
    }
    wheel(app, ui, over);
    let (position, released, buttons) = ui.input(|input| {
        let down = |button| input.pointer.button_down(button);
        let buttons = [PointerButton::Primary, PointerButton::Secondary, PointerButton::Middle].map(down);
        (input.pointer.latest_pos(), input.pointer.any_released(), buttons)
    });
    let Some(position) = position else { return };
    let pressed = [PointerButton::Primary, PointerButton::Secondary, PointerButton::Middle, PointerButton::Extra1, PointerButton::Extra2]
        .into_iter().find(|button| ui.input(|input| input.pointer.button_pressed(*button)));
    if let (None, Some(button), Some(pane)) = (&app.gesture, pressed, over) {
        let origin = ui.input(|input| input.pointer.press_origin()).unwrap_or(position);
        let alt = ui.input(|input| input.modifiers.alt);
        begin(app, pane, button, origin, alt);
    }
    if let Some(mut gesture) = app.gesture.take() {
        // Two buttons together: rotate, pan or zoom.
        if !gesture.chord {
            let action = match buttons {
                [true, true, false] => Some(roll(app, gesture.pane, position)),
                [true, false, true] => Some(Action::Pan),
                [false, true, true] => Some(Action::Zoom),
                _ => None,
            };
            if let Some(action) = action {
                gesture = Gesture { action, chord: true, last: position, start: position, ..gesture };
            }
        }
        gesture.moved |= gesture.start.distance(position) >= 4.0;
        let ended = released && (!ui.input(|input| input.pointer.button_down(gesture.button)) || !buttons.contains(&true));
        advance(app, &mut gesture, position);
        if ended {
            finish(app, gesture, position, rects);
        } else {
            app.gesture = Some(gesture);
        }
        ui.ctx().request_repaint();
    } else if let Some(pane) = over {
        if let Some(handle) = handle_at(app, pane, position, false).filter(|_| app.tool == Tool::Scroll) {
            ui.ctx().set_cursor_icon(if handle == Handle::Turn { CursorIcon::Alias } else { CursorIcon::Grab });
        } else if ruler_end(app, pane, position).is_some() {
            ui.ctx().set_cursor_icon(CursorIcon::PointingHand);
        } else if app.panes[pane].frame.is_some() {
            ui.ctx().set_cursor_icon(CursorIcon::Crosshair);
        }
    }
}

/// Adds up everything the wheel sent since the last frame, so that a fast burst moves the full distance
/// but only its last image is drawn.
fn wheel(app: &mut App, ui: &Ui, over: Option<usize>) {
    let Some(pane) = over else {
        app.wheel = 0.0;
        return;
    };
    let turned: f32 = ui.input(|input| input.events.iter().map(|event| match event {
        egui::Event::MouseWheel { unit: egui::MouseWheelUnit::Line, delta, modifiers, .. } if !modifiers.ctrl => delta.y,
        egui::Event::MouseWheel { unit: egui::MouseWheelUnit::Page, delta, .. } => delta.y * 10.0,
        egui::Event::MouseWheel { unit: egui::MouseWheelUnit::Point, delta, modifiers, .. } if !modifiers.ctrl => delta.y / 40.0,
        _ => 0.0,
    }).sum());
    if turned == 0.0 {
        return;
    }
    if turned * app.wheel < 0.0 {
        app.wheel = 0.0;
    }
    app.wheel += turned;
    let steps = (app.wheel + app.wheel.signum() * 1e-3).trunc();
    app.wheel -= steps;
    if steps != 0.0 {
        app.active = pane;
        // CR, DX and US open on their first image, so turning down moves forward.
        let direction = if app.is_joined(app.panes[pane].doc) { -1 } else { 1 };
        app.step(pane, steps as isize * direction, true);
    }
}

fn roll(app: &App, pane: usize, at: Pos2) -> Action {
    let rect = app.panes[pane].rect;
    // Near the bottom, dragging turns the image itself.
    if at.y < rect.top() + rect.height() * 0.8 && let Some(oblique) = app.oblique(app.panes[pane].doc) {
        return Action::Tilt(Box::new(oblique));
    }
    let offset = at - rect.center();
    Action::Roll { from: f64::from(offset.angle()), rotation: app.panes[pane].placement.rotation }
}

fn begin(app: &mut App, pane: usize, button: PointerButton, at: Pos2, alt: bool) {
    app.active = pane;
    let Some(transform) = app.panes[pane].transform() else { return };
    let action = match button {
        PointerButton::Primary => {
            if let Some((id, end)) = ruler_end(app, pane, at) {
                app.selected = Some(id);
                Action::Resize { id, end }
            } else {
                match app.tool {
                    Tool::Scroll => match handle_at(app, pane, at, alt) {
                        Some(Handle::Turn) => match app.oblique(app.panes[pane].doc) {
                            Some(start) => Action::Turn { from: angle(&start, app.panes[pane].plane, transform.image(at)), start: Box::new(start) },
                            None => return,
                        },
                        Some(handle) => Action::Cross(handle),
                        None => Action::Scroll { rest: 0.0 },
                    },
                    Tool::Level => Action::Level,
                    Tool::Rotate => roll(app, pane, at),
                    Tool::Zoom => Action::Zoom,
                    Tool::Pan => Action::Pan,
                    Tool::Ruler => mark(app, pane, Shape::Ruler, transform.image(at)),
                    Tool::Ellipse => mark(app, pane, Shape::Ellipse, transform.image(at)),
                }
            }
        }
        PointerButton::Secondary => Action::Swap,
        PointerButton::Middle => Action::Level,
        PointerButton::Extra1 => Action::Pan,
        PointerButton::Extra2 => mark(app, pane, Shape::Ruler, transform.image(at)),
    };
    app.gesture = Some(Gesture { pane, button, start: at, last: at, moved: false, chord: false, action });
}

fn mark(app: &mut App, pane: usize, shape: Shape, at: [f64; 2]) -> Action {
    let doc = &app.docs[app.panes[pane].doc];
    let header = doc.stack.as_ref().map(|stack| &stack.items[doc.at[0]].header);
    let spacing = match (doc.volume(), app.panes[pane].plane) {
        (Some(volume), plane) => Some(volume.spacing(plane)),
        (None, _) => header.and_then(|header| header.spacing),
    };
    let ct = header.is_some_and(|header| &*header.modality == "CT");
    app.next_mark += 1;
    Action::Mark(Mark { id: app.next_mark, shape, ends: [at, at], spacing, stats: None, ct })
}

/// The angle of a point around the pivot, in millimetres.
fn angle(oblique: &Oblique, plane: Plane, [x, y]: [f64; 2]) -> f64 {
    let view = &oblique.views[plane as usize];
    ((y - view.y) * view.sy).atan2((x - view.x) * view.sx)
}

fn advance(app: &mut App, gesture: &mut Gesture, at: Pos2) {
    let pane = gesture.pane;
    let delta = at - gesture.last;
    gesture.last = at;
    let doc = app.panes[pane].doc;
    let Some(transform) = app.panes[pane].transform() else { return };
    match &mut gesture.action {
        Action::Scroll { rest } => {
            *rest -= delta.y;
            let steps = (*rest / 8.0).trunc();
            *rest -= steps * 8.0;
            app.step(pane, steps as isize, false);
        }
        Action::Level if delta != Vec2::ZERO => app.drag_window(pane, delta),
        Action::Zoom if delta.y != 0.0 => {
            let scale = (transform.scale * f64::from(-delta.y / 120.0).exp()).clamp(0.05, 30.0);
            app.panes[pane].placement.scale = Some(scale);
        }
        Action::Pan => app.panes[pane].placement.pan += delta / transform.scale as f32,
        Action::Roll { from, rotation } => {
            let now = f64::from((at - app.panes[pane].rect.center()).angle());
            app.panes[pane].placement.rotation = (*rotation + (now - *from).to_degrees()).rem_euclid(360.0);
        }
        Action::Tilt(start) if gesture.moved && delta != Vec2::ZERO => {
            let view = start.views[app.panes[pane].plane as usize];
            let (yaw, pitch) = (f64::from(at.x - gesture.start.x) * 0.004, f64::from(at.y - gesture.start.y) * 0.004);
            let turned = turn(start, |vector| rotate(rotate(vector, view.v, yaw), view.h, -pitch), None);
            app.set_oblique(doc, turned);
        }
        Action::Turn { from, start } if gesture.moved && delta != Vec2::ZERO => {
            let plane = app.panes[pane].plane;
            let view = start.views[plane as usize];
            let by = angle(start, plane, transform.image(at)) - *from;
            let turned = turn(start, |vector| rotate(vector, cross(view.h, view.v), by), Some(plane));
            app.set_oblique(doc, turned);
        }
        Action::Cross(handle) if gesture.moved && delta != Vec2::ZERO => move_cross(app, pane, *handle, transform.image(at)),
        Action::Mark(mark) => mark.ends[1] = transform.image(at),
        Action::Resize { id, end } if gesture.moved => {
            let point = transform.image(at);
            if let Some(mark) = app.marks.values_mut().flatten().find(|mark| mark.id == *id) {
                mark.ends[*end] = point;
            }
        }
        _ => {}
    }
}

fn turn(start: &Oblique, by: impl Fn(Vec3) -> Vec3, except: Option<Plane>) -> Oblique {
    let mut next = start.clone();
    for plane in Plane::ALL.into_iter().filter(|plane| Some(*plane) != except) {
        let view = &mut next.views[plane as usize];
        (view.h, view.v, view.n) = (by(view.h), by(view.v), by(view.n));
    }
    next
}

/// Moves the crossing point to a place in the pane, or along one axis when a line is dragged.
fn move_cross(app: &mut App, pane: usize, handle: Handle, [x, y]: [f64; 2]) {
    let (doc, plane) = (app.panes[pane].doc, app.panes[pane].plane);
    let Some(volume) = app.docs[doc].volume().cloned() else { return };
    if let Some(oblique) = &app.docs[doc].oblique {
        let view = &oblique.views[plane as usize];
        let offset: Vec3 = std::array::from_fn(|i| view.h[i] * (x - view.x) * view.sx + view.v[i] * (y - view.y) * view.sy);
        let offset = match handle {
            Handle::Line(other) => {
                let normal = oblique.views[other as usize].n;
                normal.map(|value| value * dot(offset, normal))
            }
            _ => offset,
        };
        return app.shift_oblique(doc, offset);
    }
    let (cols, rows) = volume.size(plane);
    let (_, vertical) = lines(plane);
    let outside = |value: f64, limit: usize| value < 0.0 || value >= limit as f64;
    let along = |line: Plane| handle == Handle::Center || handle == Handle::Line(line);
    let (horizontal, _) = lines(plane);
    if (along(vertical) && outside(x, cols)) || (along(horizontal) && outside(y, rows)) {
        return;
    }
    let col = x.round().clamp(0.0, (cols - 1) as f64) as usize;
    let row = y.round().clamp(0.0, (rows - 1) as f64) as usize;
    let geometry = &volume.geometry;
    let mut at = app.docs[doc].at;
    if along(vertical) {
        at[vertical as usize] = match plane {
            Plane::Coronal if geometry.flip_x => geometry.cols - 1 - col,
            Plane::Sagittal if geometry.flip_y => geometry.rows - 1 - col,
            _ => col,
        };
    }
    if along(horizontal) {
        at[horizontal as usize] = if plane == Plane::Axial { row } else { volume.depth() - 1 - row };
    }
    app.cross_at(doc, [at[2], at[1], at[0]]);
}

/// The planes that a pane's horizontal and vertical lines stand for.
fn lines(plane: Plane) -> (Plane, Plane) {
    match plane {
        Plane::Axial => (Plane::Coronal, Plane::Sagittal),
        Plane::Coronal => (Plane::Axial, Plane::Sagittal),
        Plane::Sagittal => (Plane::Axial, Plane::Coronal),
    }
}

/// Where the planes cross in a pane, and the screen direction of each line.
fn crossing(app: &App, pane: usize) -> Option<(Pos2, [(Plane, Vec2); 2])> {
    let shown = &app.panes[pane];
    let doc = &app.docs[shown.doc];
    if !app.crosshair || matches!(app.layout, Layout::Grid(..)) {
        return None;
    }
    let volume = doc.volume()?;
    let transform = shown.transform()?;
    let geometry = &volume.geometry;
    let (horizontal, vertical) = lines(shown.plane);
    let (point, directions) = match &doc.oblique {
        Some(oblique) => {
            let view = &oblique.views[shown.plane as usize];
            let direction = |other: Plane| {
                let axis = cross(view.n, oblique.views[other as usize].n);
                [dot(axis, view.h) / view.sx, dot(axis, view.v) / view.sy]
            };
            ([view.x, view.y], [direction(horizontal), direction(vertical)])
        }
        None => {
            let [z, y, x] = doc.at;
            let down = volume.depth() - 1 - z;
            let point = match shown.plane {
                Plane::Axial => [x, y],
                Plane::Coronal => [if geometry.flip_x { geometry.cols - 1 - x } else { x }, down],
                Plane::Sagittal => [if geometry.flip_y { geometry.rows - 1 - y } else { y }, down],
            };
            (point.map(|value| value as f64), [[1.0, 0.0], [0.0, 1.0]])
        }
    };
    let center = transform.screen(point);
    let place = |[x, y]: [f64; 2]| (transform.screen([point[0] + x * 100.0, point[1] + y * 100.0]) - center).normalized();
    Some((center, [(horizontal, place(directions[0])), (vertical, place(directions[1]))]))
}

fn handle_at(app: &App, pane: usize, at: Pos2, alt: bool) -> Option<Handle> {
    let (center, lines) = crossing(app, pane)?;
    let offset = at - center;
    let distance = offset.length();
    if distance <= 13.0 {
        return Some(Handle::Center);
    }
    lines.into_iter().find(|(_, direction)| (offset.x * direction.y - offset.y * direction.x).abs() <= 6.0)
        .map(|(plane, _)| if alt || distance >= 59.0 { Handle::Turn } else { Handle::Line(plane) })
}

fn marks_of(app: &App, pane: usize) -> &[Mark] {
    let shown = &app.panes[pane];
    if !app.annotations {
        return &[];
    }
    measure::key(&app.docs[shown.doc], shown.plane).and_then(|key| app.marks.get(&key)).map_or(&[], Vec::as_slice)
}

fn ruler_end(app: &App, pane: usize, at: Pos2) -> Option<(u64, usize)> {
    let transform = app.panes[pane].transform()?;
    marks_of(app, pane).iter()
        .filter(|mark| mark.shape == Shape::Ruler && (app.tool == Tool::Ruler || app.selected == Some(mark.id)))
        .flat_map(|mark| [0, 1].map(|end| (transform.screen(mark.ends[end]).distance(at), mark.id, end)))
        .filter(|(distance, ..)| *distance < 10.0)
        .min_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, id, end)| (id, end))
}

fn select(app: &mut App, pane: usize, at: Pos2) {
    let Some(transform) = app.panes[pane].transform() else { return };
    let mut hits: Vec<(f32, u64)> = marks_of(app, pane).iter().filter_map(|mark| {
        let distance = match mark.shape {
            Shape::Ellipse => {
                let ([x, y], [cx, cy, rx, ry]) = (transform.image(at), mark.ellipse());
                if ((x - cx) / rx).hypot((y - cy) / ry) > 1.12 { return None }
                5.0
            }
            Shape::Ruler => {
                let [a, b] = mark.ends.map(|end| transform.screen(end));
                let along = b - a;
                let t = ((at - a).dot(along) / along.length_sq().max(1.0)).clamp(0.0, 1.0);
                (at - a - along * t).length()
            }
        };
        (distance <= 8.0).then_some((distance, mark.id))
    }).collect();
    hits.sort_by(|a, b| a.0.total_cmp(&b.0));
    app.selected = hits.first().map(|(_, id)| *id);
}

fn finish(app: &mut App, gesture: Gesture, at: Pos2, rects: &[(usize, Rect)]) {
    let pane = gesture.pane;
    match gesture.action {
        Action::Scroll { .. } | Action::Cross(_) | Action::Turn { .. } if !gesture.moved => select(app, pane, at),
        Action::Swap if gesture.moved => {
            if let Some(target) = hovered(rects, at).filter(|target| *target != pane) {
                let place = |pane| app.places.iter().position(|other| *other == pane);
                if let (Some(a), Some(b)) = (place(pane), place(target)) {
                    app.places.swap(a, b);
                }
            }
        }
        Action::Mark(mut mark) => {
            let shown = &app.panes[pane];
            // The image must still be the one the mark was drawn on.
            let settled = app.is_settled();
            if let (true, true, Some(key), Some((_, frame))) =
                (mark.is_large_enough(), settled, measure::key(&app.docs[shown.doc], shown.plane), &shown.frame) {
                mark.measure(frame);
                app.selected = Some(mark.id);
                app.marks.entry(key).or_default().push(mark);
            }
            app.tool = Tool::Scroll;
        }
        _ => {}
    }
}

// -------------------------------------------------------------------- drawing

fn draw(app: &mut App, ui: &mut Ui, pane: usize, rect: Rect) {
    let painter = ui.painter_at(rect);
    painter.rect_filled(rect, 0.0, Color32::BLACK);
    let shown = &app.panes[pane];
    if let (Some((_, frame)), Some(transform)) = (shown.frame.clone(), shown.transform()) {
        let key = TextureKey { window: shown.settings(&frame), region: transform.region(&frame, rect, ui.ctx().pixels_per_point()) };
        texture(app, ui, pane, &frame, key);
        let shown = &app.panes[pane];
        if let Some((_, texture)) = &shown.texture {
            let mut mesh = Mesh::with_texture(texture.id());
            let far = far_corner(key.region);
            let corners = [pos2(0.0, 0.0), pos2(far.x, 0.0), far, pos2(0.0, far.y)];
            for (at, uv) in transform.corners(&frame, key.region).into_iter().zip(corners) {
                mesh.vertices.push(egui::epaint::Vertex { pos: at, uv, color: Color32::WHITE });
            }
            mesh.indices = vec![0, 1, 2, 0, 2, 3];
            painter.add(Paint::mesh(mesh));
        }
        if let Some((center, lines)) = crossing(app, pane) {
            draw_cross(&painter, rect, center, lines);
        }
        draw_scale(&painter, rect, &frame, &transform);
        draw_marks(app, &painter, pane, rect, &transform);
    }
    captions(app, &painter, pane, rect);
    let shown = &app.panes[pane];
    if let Some(error) = &shown.error {
        painter.text(rect.center(), Align2::CENTER_CENTER, error, FontId::proportional(13.0), YELLOW);
    }
    if app.panes.len() > 1 && app.active == pane {
        painter.rect_stroke(rect, 0.0, Stroke::new(1.0, chrome::ACCENT.gamma_multiply(0.6)), StrokeKind::Inside);
    }
}

fn texture(app: &mut App, ui: &Ui, pane: usize, frame: &std::sync::Arc<Frame>, key: TextureKey) {
    let identity = std::sync::Arc::as_ptr(frame) as usize;
    let shown = &mut app.panes[pane];
    if shown.drawn == identity && shown.texture.as_ref().is_some_and(|(other, _)| *other == key) {
        return;
    }
    render::draw(frame, key.window, key.region, &mut app.scratch);
    let (cols, rows) = key.region.output();
    let image = egui::ColorImage::from_rgba_premultiplied([cols, rows], app.scratch.as_flattened());
    if app.scratch.capacity() > 4_000_000 {
        app.scratch = Vec::new();
    }
    match &mut shown.texture {
        Some((other, texture)) => {
            texture.set(image, TextureOptions::LINEAR);
            *other = key;
        }
        None => shown.texture = Some((key, ui.ctx().load_texture("image", image, TextureOptions::LINEAR))),
    }
    shown.drawn = identity;
}

fn draw_cross(painter: &egui::Painter, rect: Rect, center: Pos2, lines: [(Plane, Vec2); 2]) {
    let reach = rect.size().length() * 2.0;
    for (plane, direction) in lines {
        let color = PLANE_COLORS[plane as usize];
        for sign in [-1.0, 1.0] {
            let direction = direction * sign;
            painter.line_segment([center + direction * 7.0, center + direction * reach], Stroke::new(1.0, color));
            painter.circle_filled(center + direction * 65.0, 3.2, color);
        }
    }
    painter.circle_stroke(center, 4.0, Stroke::new(1.0, YELLOW));
}

fn draw_scale(painter: &egui::Painter, rect: Rect, frame: &Frame, transform: &Transform) {
    if rect.width() < 100.0 || rect.height() < 115.0 || frame.is_color() || (frame.row_spacing, frame.col_spacing) == (1.0, 1.0) {
        return;
    }
    let factor = frame.preview.map_or(1.0, |(factor, ..)| factor);
    let [a, b] = [rect.left_top(), rect.left_top() + vec2(0.0, 100.0)].map(|at| transform.image(at));
    let mm = ((b[0] - a[0]) * frame.col_spacing / factor).hypot((b[1] - a[1]) * frame.row_spacing / factor) / 100.0;
    let largest = f64::from(rect.height()) * 0.48 * mm;
    let sizes = [0.1, 0.2, 0.3, 0.5, 1.0, 2.0, 3.0, 5.0, 10.0, 15.0, 20.0, 30.0, 50.0, 100.0, 150.0, 200.0];
    let Some(cm) = sizes.into_iter().rfind(|cm| cm * 10.0 <= largest) else { return };
    let length = (cm * 10.0 / mm) as f32;
    let color = Color32::from_rgb(0xff, 0xd1, 0x8a);
    let (edge, top) = (rect.right() - 9.5, rect.center().y - length / 2.0);
    let stroke = Stroke::new(1.0, color);
    painter.line_segment([pos2(edge, top), pos2(edge, top + length)], stroke);
    let ticks = if length > 125.0 { 20 } else if length > 75.0 { 10 } else { 5 };
    for tick in 0..=ticks {
        let y = top + tick as f32 * length / ticks as f32;
        painter.line_segment([pos2(edge, y), pos2(edge - if tick % 5 == 0 { 10.0 } else { 5.0 }, y)], stroke);
    }
    outlined(painter, pos2(edge, top + length + 4.0), Align2::RIGHT_TOP, &format!("{cm} cm"), 11.0, color);
}

fn outlined(painter: &egui::Painter, at: Pos2, align: Align2, text: &str, size: f32, color: Color32) {
    let font = FontId::proportional(size);
    painter.text(at + vec2(1.0, 1.0), align, text, font.clone(), Color32::from_black_alpha(220));
    painter.text(at, align, text, font, color);
}

fn draw_marks(app: &App, painter: &egui::Painter, pane: usize, rect: Rect, transform: &Transform) {
    let draft = app.gesture.as_ref().filter(|gesture| gesture.pane == pane).and_then(|gesture| match &gesture.action {
        Action::Mark(mark) => Some(mark),
        _ => None,
    });
    for mark in marks_of(app, pane).iter().chain(draft) {
        let selected = app.selected == Some(mark.id);
        let stroke = Stroke::new(2.0, GREEN);
        let [a, b] = mark.ends.map(|end| transform.screen(end));
        match mark.shape {
            Shape::Ruler => {
                painter.line_segment([a, b], stroke);
                if selected {
                    for end in [a, b] {
                        painter.rect_filled(Rect::from_center_size(end, Vec2::splat(6.0)), 0.0, YELLOW);
                    }
                }
            }
            Shape::Ellipse => {
                let [x, y, rx, ry] = mark.ellipse();
                let points = (0..48).map(|i| {
                    let (sin, cos) = (f64::from(i) * std::f64::consts::PI / 24.0).sin_cos();
                    transform.screen([x + rx * cos, y + ry * sin])
                }).collect();
                painter.add(Paint::closed_line(points, stroke));
            }
        }
        let text = painter.layout_no_wrap(mark.label(), FontId::proportional(13.0), if selected { Color32::from_rgb(0x17, 0x12, 0x0a) } else { GREEN });
        let size = text.size() + vec2(8.0, 2.0);
        let corner = (b + vec2(4.0, -17.0)).max(rect.min).min(rect.max - size);
        painter.rect_filled(Rect::from_min_size(corner, size), 0.0, if selected { YELLOW } else { Color32::from_rgb(0x11, 0x17, 0x20) });
        painter.galley(corner + vec2(4.0, 1.0), text, GREEN);
    }
}

fn captions(app: &App, painter: &egui::Painter, pane: usize, rect: Rect) {
    let shown = &app.panes[pane];
    let doc = &app.docs[shown.doc];
    let muted = Color32::from_gray(0x90);
    let Some(stack) = &doc.stack else {
        painter.text(rect.center(), Align2::CENTER_CENTER, "Drop a series here", FontId::proportional(13.0), muted);
        return;
    };
    // Describe the image on screen, which can lag behind the one asked for.
    let index = match shown.frame.as_ref().map(|(key, _)| key.content) {
        Some(crate::view::Content::Slice(at)) if at < stack.len() => at,
        _ => doc.at[0].min(stack.len() - 1),
    };
    let header = &stack.items[index].header;
    let color = Color32::from_gray(0xe0);
    let join = |parts: &[String]| parts.iter().filter(|part| !part.is_empty()).cloned().collect::<Vec<_>>().join("\n");
    let age = header.age.trim_start_matches('0').trim_end_matches(['Y', 'y']).to_owned();
    let years = if header.age.ends_with(['Y', 'y']) { age } else { header.age.to_string() };
    let person = [years, header.sex.to_string()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("/");
    let id = if header.patient_id.is_empty() { String::new() } else { format!("ID {}", header.patient_id) };
    outlined(painter, rect.min + vec2(8.0, 6.0), Align2::LEFT_TOP, &join(&[crate::cached::person(&header.patient_name), id, person]), 12.0, color);
    let title = if shown.plane != Plane::Axial || doc.oblique.is_some() {
        format!("{}MPR {}", if doc.oblique.is_some() { "Oblique " } else { "" }, shown.plane.name())
    } else {
        chrome::series_title(header)
    };
    let study = join(&[header.institution.to_string(), header.study_description.to_string(), chrome::date_time(&header.study_date, &header.study_time), title]);
    outlined(painter, pos2(rect.right() - 8.0, rect.top() + 6.0), Align2::RIGHT_TOP, &study, 12.0, color);

    let count = doc.count(shown.plane);
    let position = if doc.oblique.is_some() {
        "Oblique".into()
    } else if shown.plane == Plane::Axial && doc.thickness(shown.plane).slab.is_none() {
        let number = header.instance_number.map(|number| format!(" · Instance {number}")).unwrap_or_default();
        let series = header.series_number.map(|number| format!("S{number} · ")).unwrap_or_default();
        format!("{series}Slice {} / {count}{number}", index + 1)
    } else {
        format!("MPR slice {} / {count}", doc.at[shown.plane as usize] + 1)
    };
    let uncalibrated = shown.frame.as_ref().is_some_and(|(_, frame)| frame.uncalibrated);
    let loading = if stack.is_complete() { String::new() } else { format!("Loading {} / {}", stack.finished(), stack.len()) };
    let failed = match stack.failed() {
        0 => String::new(),
        failed => format!("{failed} images could not be decoded"),
    };
    let lower = join(&[failed, loading, if uncalibrated { "Uncalibrated".into() } else { String::new() }, position]);
    outlined(painter, pos2(rect.left() + 8.0, rect.bottom() - 6.0), Align2::LEFT_BOTTOM, &lower, 12.0, color);

    if shown.frame.as_ref().is_some_and(|(_, frame)| frame.preview.is_some()) {
        outlined(painter, pos2(rect.center().x, rect.top() + 64.0), Align2::CENTER_TOP, "Reduced detail while rotating", 13.0, YELLOW);
    }
    if let Some((_, frame)) = shown.frame.as_ref().filter(|(_, frame)| !frame.is_color()) {
        let window = shown.settings(frame);
        let thickness = doc.thickness(shown.plane).shown.map(|mm| format!("Thickness {mm:.2} mm")).unwrap_or_default();
        let mode = match doc.mode() {
            _ if doc.volume().is_none() => "",
            crate::mpr::Mode::Slice => "",
            crate::mpr::Mode::Mip => "MIP",
            crate::mpr::Mode::MinIp => "MinIP",
        };
        let text = join(&[mode.into(), thickness, format!("WL {:.0}  WW {:.0}", window.center, window.width)]);
        outlined(painter, rect.max - vec2(8.0, 6.0), Align2::RIGHT_BOTTOM, &text, 12.0, color);
    }
}
