//! What each pane shows: the open series, positions, rotated planes, and how the image is placed.

use std::sync::Arc;

use eframe::egui::{Pos2, Rect, Vec2, vec2};

use crate::{
    mpr::{Frame, Mode, Oblique, Plane, Volume},
    render::{Region, Window},
    stack::Stack,
};

/// A series on screen. Several panes can show its planes.
#[derive(Default)]
pub struct Doc {
    pub series: Option<usize>,
    pub stack: Option<Arc<Stack>>,
    /// Position of the axial, coronal and sagittal planes.
    pub at: [usize; 3],
    pub oblique: Option<Oblique>,
    /// Changes whenever a rotated plane does.
    pub revision: u64,
    pub mode: Option<Mode>,
    pub thickness: [Option<f64>; 3],
    /// Unrounded positions for synced scrolling between series of different spacing.
    pub synced: [f64; 3],
    pub centered: bool,
}

pub struct Thickness {
    pub shown: Option<f64>,
    pub slab: Option<f64>,
    pub step: f64,
    pub largest: f64,
    pub editable: bool,
}

impl Doc {
    pub fn volume(&self) -> Option<&Arc<Volume>> {
        self.stack.as_ref()?.volume()
    }

    pub fn mode(&self) -> Mode {
        self.mode.unwrap_or(Mode::Slice)
    }

    pub fn count(&self, plane: Plane) -> usize {
        match (plane, self.stack.as_ref()) {
            (_, None) => 0,
            (Plane::Axial, Some(stack)) => stack.len(),
            (_, Some(stack)) => match &stack.geometry {
                Some(geometry) if plane == Plane::Coronal => geometry.rows,
                Some(geometry) => geometry.cols,
                None => 0,
            },
        }
    }

    pub fn thickness(&self, plane: Plane) -> Thickness {
        let none = Thickness { shown: None, slab: None, step: 0.0, largest: 0.0, editable: false };
        let Some(stack) = &self.stack else { return none };
        let nominal = stack.items[self.at[0].min(stack.len() - 1)].header.slice_thickness;
        let Some(volume) = self.volume() else { return Thickness { shown: nominal, ..none } };
        let step = match &self.oblique {
            Some(oblique) => volume.oblique_step(oblique.views[plane as usize].n),
            None => volume.step(plane),
        };
        let native = if plane == Plane::Axial && self.oblique.is_none() { nominal.unwrap_or(step) } else { step };
        if self.oblique.is_some() && self.mode() == Mode::Slice {
            return Thickness { shown: Some(native), slab: None, step, largest: step, editable: false };
        }
        let largest = step * self.count(plane).min(31) as f64;
        let slab = self.thickness[plane as usize].or((self.mode() != Mode::Slice).then(|| largest.min(step * 5.0)));
        Thickness { shown: Some(slab.unwrap_or(native)), slab, step, largest, editable: true }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Content {
    Slice(usize),
    Cut(usize),
    Slab(usize, Mode, f64),
    Oblique { revision: u64, mode: Mode, thickness: f64 },
    /// Drawn before more images of the series arrived.
    Outdated,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FrameKey {
    pub series: usize,
    pub plane: Plane,
    pub content: Content,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextureKey {
    pub window: Window,
    pub region: Region,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Placement {
    /// Screen points per image pixel. Fits the pane when unset.
    pub scale: Option<f64>,
    /// Screen points per unit of scale.
    pub pan: Vec2,
    /// Degrees.
    pub rotation: f64,
}

pub struct Pane {
    pub doc: usize,
    pub plane: Plane,
    pub placement: Placement,
    /// Unset while the image's own window applies.
    pub window: Option<(f64, f64)>,
    pub invert: bool,
    pub frame: Option<(FrameKey, Arc<Frame>)>,
    pub texture: Option<(TextureKey, eframe::egui::TextureHandle)>,
    /// Which frame the texture was drawn from.
    pub drawn: usize,
    pub rect: Rect,
    pub error: Option<String>,
}

impl Pane {
    pub fn new(doc: usize, plane: Plane) -> Pane {
        Pane {
            doc,
            plane,
            placement: Placement::default(),
            window: None,
            invert: false,
            frame: None,
            texture: None,
            drawn: 0,
            rect: Rect::NOTHING,
            error: None,
        }
    }

    pub fn reset(&mut self) {
        self.placement = Placement::default();
        self.window = None;
        self.invert = false;
    }

    /// Forgets the image, for a new series.
    pub fn clear(&mut self) {
        self.reset();
        self.frame = None;
        self.error = None;
    }

    pub fn settings(&self, frame: &Frame) -> Window {
        let (center, width) = self.window.unwrap_or((frame.center, frame.width));
        Window {
            center,
            width: width.max(1e-3),
            invert: frame.invert != self.invert,
            table: self.window.is_none() && frame.voi_lut.is_some(),
        }
    }

    pub fn transform(&self) -> Option<Transform> {
        Some(Transform::new(&self.frame.as_ref()?.1, self.placement, self.rect))
    }
}

/// Maps full-resolution image coordinates to the screen and back. A pixel spans one unit.
#[derive(Clone, Copy, Debug)]
pub struct Transform {
    center: Pos2,
    pub scale: f64,
    x: f64,
    y: f64,
    cos: f64,
    sin: f64,
    cols: f64,
    rows: f64,
}

impl Transform {
    pub fn new(frame: &Frame, placement: Placement, rect: Rect) -> Transform {
        let (cols, rows) = (frame.cols as f64, frame.rows as f64);
        // Pixels that are not square stretch along their longer side.
        let (wide, tall) = if frame.row_spacing < frame.col_spacing {
            (frame.col_spacing / frame.row_spacing, 1.0)
        } else {
            (1.0, frame.row_spacing / frame.col_spacing)
        };
        let fit = (f64::from(rect.width()) / (cols * wide)).min(f64::from(rect.height()) / (rows * tall));
        let scale = placement.scale.unwrap_or(fit).max(1e-6);
        let (sin, cos) = placement.rotation.to_radians().sin_cos();
        Transform { center: rect.center() + placement.pan * scale as f32, scale, x: scale * wide, y: scale * tall, cos, sin, cols, rows }
    }

    pub fn screen(&self, [x, y]: [f64; 2]) -> Pos2 {
        let (x, y) = ((x - self.cols / 2.0) * self.x, (y - self.rows / 2.0) * self.y);
        self.center + vec2((x * self.cos - y * self.sin) as f32, (x * self.sin + y * self.cos) as f32)
    }

    pub fn image(&self, at: Pos2) -> [f64; 2] {
        let offset = at - self.center;
        let (x, y) = (f64::from(offset.x), f64::from(offset.y));
        [(x * self.cos + y * self.sin) / self.x + self.cols / 2.0, (y * self.cos - x * self.sin) / self.y + self.rows / 2.0]
    }

    /// The output pixels that cover the visible part of the image, or `None` when it is out of view.
    pub fn region(&self, rect: Rect, pixels_per_point: f32) -> Option<Region> {
        let density = f64::from(pixels_per_point);
        let straight = self.sin == 0.0 && self.cos == 1.0;
        // An image turned by hand is drawn finer and then turned by the graphics chip.
        let fine = if straight { density } else { density * 2.0 };
        let step = [1.0 / (self.x * fine), 1.0 / (self.y * fine)];
        let corners = [rect.left_top(), rect.right_top(), rect.right_bottom(), rect.left_bottom()].map(|corner| self.image(corner));
        let span = |axis: usize, size: f64| {
            let low = corners.iter().map(|corner| corner[axis]).fold(f64::INFINITY, f64::min).max(0.0);
            let high = corners.iter().map(|corner| corner[axis]).fold(f64::NEG_INFINITY, f64::max).min(size);
            // Start on a whole screen pixel.
            let origin = if straight {
                let zero = self.screen([0.0, 0.0]);
                f64::from(if axis == 0 { zero.x } else { zero.y }) * density
            } else {
                0.0
            };
            let first = (origin + low / step[axis]).round();
            let last = (origin + high / step[axis]).round();
            ((first - origin) * step[axis], (last - first).max(0.0) as usize)
        };
        let ((left, cols), (top, rows)) = (span(0, self.cols), span(1, self.rows));
        (cols > 0 && rows > 0).then_some(Region { left, top, step, cols, rows })
    }

    /// Screen corners of a region, clockwise from the image's top left.
    pub fn corners(&self, region: Region) -> [Pos2; 4] {
        let (left, top) = (region.left, region.top);
        let (right, bottom) = (left + region.cols as f64 * region.step[0], top + region.rows as f64 * region.step[1]);
        [[left, top], [right, top], [right, bottom], [left, bottom]].map(|corner| self.screen(corner))
    }
}
