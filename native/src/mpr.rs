//! Reformats a stack into other planes, slabs and rotated planes. The arithmetic follows the current
//! viewer's `mpr.js`, which `tests/match_viewer.rs` checks.

use std::sync::Arc;

use rayon::prelude::*;

use crate::{header::Lut, series::Geometry, slice::{Kind, Samples, Slice}, with_samples};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Plane {
    Axial,
    Coronal,
    Sagittal,
}

impl Plane {
    pub const ALL: [Plane; 3] = [Plane::Axial, Plane::Coronal, Plane::Sagittal];

    pub fn name(self) -> &'static str {
        ["Axial", "Coronal", "Sagittal"][self as usize]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// The plane itself, or the average when a thickness is set.
    Slice,
    Mip,
    MinIp,
}

pub enum Pixels {
    Slice(Arc<Slice>),
    /// Rescaled values. Infinite where a rotated plane lies outside the volume.
    Values(Vec<f32>),
}

/// An image ready to be windowed and shown.
pub struct Frame {
    pub cols: usize,
    pub rows: usize,
    pub pixels: Pixels,
    pub row_spacing: f64,
    pub col_spacing: f64,
    pub center: f64,
    pub width: f64,
    pub invert: bool,
    pub voi_lut: Option<Arc<Lut>>,
    pub uncalibrated: bool,
    /// A coarser image shown during a drag: its scale, and where its corner lies in the full image.
    pub preview: Option<(f64, f64, f64)>,
}

impl Frame {
    pub fn from_slice(slice: Arc<Slice>, spacing: Option<[f64; 2]>, window: Option<(f64, f64)>) -> Frame {
        let [row_spacing, col_spacing] = spacing.unwrap_or([1.0, 1.0]);
        let fixed = window.filter(|_| slice.voi_lut.is_none() && !slice.uncalibrated && slice.kind != Kind::Rgb);
        let (center, width) = fixed.unwrap_or((slice.center, slice.width));
        Frame {
            cols: slice.cols,
            rows: slice.rows,
            row_spacing,
            col_spacing,
            center,
            width,
            invert: slice.invert,
            voi_lut: slice.voi_lut.clone(),
            uncalibrated: slice.uncalibrated,
            preview: None,
            pixels: Pixels::Slice(slice),
        }
    }

    pub fn is_color(&self) -> bool {
        matches!(&self.pixels, Pixels::Slice(slice) if slice.kind == Kind::Rgb)
    }

    /// The rescaled value of a pixel, or `None` for color and for places outside the volume.
    pub fn value(&self, col: usize, row: usize) -> Option<f64> {
        let index = row * self.cols + col;
        match &self.pixels {
            Pixels::Slice(slice) => (slice.kind != Kind::Rgb).then(|| slice.value(index)),
            Pixels::Values(values) => Some(f64::from(values[index])).filter(|value| value.is_finite()),
        }
    }
}

/// A complete stack, lowest slice first.
pub struct Volume {
    pub slices: Vec<Arc<Slice>>,
    pub geometry: Geometry,
    /// Default window for reformatted images.
    pub center: f64,
    pub width: f64,
}

impl Volume {
    pub fn new(slices: Vec<Arc<Slice>>, geometry: Geometry, window: Option<(f64, f64)>) -> Option<Volume> {
        let size = geometry.rows * geometry.cols;
        if slices.is_empty() || slices.iter().any(|s| s.rows * s.cols != size || s.kind == Kind::Rgb) {
            return None;
        }
        let middle = &slices[slices.len() / 2];
        let (center, width) = window.filter(|_| middle.voi_lut.is_none()).unwrap_or((middle.center, middle.width));
        Some(Volume { slices, geometry, center, width })
    }

    pub fn depth(&self) -> usize {
        self.slices.len()
    }

    fn invert(&self) -> bool {
        self.slices[self.depth() / 2].invert
    }

    /// Columns and rows of a plane's image.
    pub fn size(&self, plane: Plane) -> (usize, usize) {
        match plane {
            Plane::Axial => (self.geometry.cols, self.geometry.rows),
            Plane::Coronal => (self.geometry.cols, self.depth()),
            Plane::Sagittal => (self.geometry.rows, self.depth()),
        }
    }

    /// How many positions a plane can take.
    pub fn count(&self, plane: Plane) -> usize {
        match plane {
            Plane::Axial => self.depth(),
            Plane::Coronal => self.geometry.rows,
            Plane::Sagittal => self.geometry.cols,
        }
    }

    /// Row and column spacing of a plane's image.
    pub fn spacing(&self, plane: Plane) -> [f64; 2] {
        let Geometry { spacing: [row, col], dz, .. } = self.geometry;
        match plane {
            Plane::Axial => [row, col],
            Plane::Coronal => [dz, col],
            Plane::Sagittal => [dz, row],
        }
    }

    /// Distance between neighboring positions of a plane.
    pub fn step(&self, plane: Plane) -> f64 {
        match plane {
            Plane::Axial => self.geometry.dz,
            Plane::Coronal => self.geometry.spacing[0],
            Plane::Sagittal => self.geometry.spacing[1],
        }
    }

    fn frame(&self, (cols, rows): (usize, usize), [row_spacing, col_spacing]: [f64; 2], values: Vec<f32>) -> Frame {
        Frame {
            cols,
            rows,
            pixels: Pixels::Values(values),
            row_spacing,
            col_spacing,
            center: self.center,
            width: self.width,
            invert: self.invert(),
            voi_lut: None,
            uncalibrated: self.slices[self.depth() / 2].uncalibrated,
            preview: None,
        }
    }

    /// Start and stride of a cut's row within a source slice.
    fn walk(&self, plane: Plane, position: usize) -> (usize, isize) {
        let Geometry { rows, cols, flip_x, flip_y, .. } = self.geometry;
        match plane {
            Plane::Axial => (0, 1),
            Plane::Coronal if flip_x => (position * cols + cols - 1, -1),
            Plane::Coronal => (position * cols, 1),
            Plane::Sagittal if flip_y => ((rows - 1) * cols + position, -(cols as isize)),
            Plane::Sagittal => (position, cols as isize),
        }
    }

    /// A single-voxel coronal or sagittal cut.
    pub fn cut(&self, plane: Plane, position: usize) -> Frame {
        let size = self.size(plane);
        let (start, stride) = self.walk(plane, position);
        let mut values = vec![0f32; size.0 * size.1];
        values.par_chunks_mut(size.0).enumerate().for_each(|(row, line)| {
            let slice = &self.slices[self.depth() - 1 - row];
            let (gain, shift) = (slice.slope as f32, slice.intercept as f32);
            with_samples!(slice, |samples| {
                for (col, out) in line.iter_mut().enumerate() {
                    *out = samples.at((start as isize + col as isize * stride) as usize) as f32 * gain + shift;
                }
            });
        });
        self.frame(size, self.spacing(plane), values)
    }

    /// A slab around a position: average, maximum or minimum.
    pub fn slab(&self, plane: Plane, position: usize, mode: Mode, thickness: f64) -> Frame {
        let size = self.size(plane);
        let half = thickness / (2.0 * self.step(plane));
        let radius = (half - 0.5).ceil().max(0.0) as usize;
        let first = position.saturating_sub(radius);
        let last = (position + radius).min(self.count(plane) - 1);
        let weights: Vec<f32> = (first..=last)
            .map(|at| (half - (at as f64 - position as f64).abs() + 0.5).min(1.0) as f32)
            .collect();
        let total: f32 = weights.iter().sum();
        let mut values = vec![0f32; size.0 * size.1];
        values.par_chunks_mut(size.0).enumerate().for_each(|(row, line)| {
            line.fill(match mode {
                Mode::Slice => 0.0,
                Mode::Mip => f32::NEG_INFINITY,
                Mode::MinIp => f32::INFINITY,
            });
            for (at, weight) in (first..=last).zip(&weights) {
                let (slice, start, stride) = if plane == Plane::Axial {
                    (&self.slices[at], row * size.0, 1)
                } else {
                    let (start, stride) = self.walk(plane, at);
                    (&self.slices[self.depth() - 1 - row], start, stride)
                };
                let (gain, shift) = (slice.slope as f32, slice.intercept as f32);
                with_samples!(slice, |samples| {
                    let value = |col: usize| samples.at((start as isize + col as isize * stride) as usize) as f32 * gain + shift;
                    match mode {
                        Mode::Slice => line.iter_mut().enumerate().for_each(|(col, out)| *out += value(col) * weight),
                        Mode::Mip => line.iter_mut().enumerate().for_each(|(col, out)| *out = out.max(value(col))),
                        Mode::MinIp => line.iter_mut().enumerate().for_each(|(col, out)| *out = out.min(value(col))),
                    }
                });
            }
            if mode == Mode::Slice {
                line.iter_mut().for_each(|out| *out /= total);
            }
        });
        self.frame(size, self.spacing(plane), values)
    }

    fn voxel(&self) -> Vec3 {
        [self.geometry.spacing[1], self.geometry.spacing[0], self.geometry.dz]
    }

    /// Distance between voxels along a rotated plane's normal.
    pub fn oblique_step(&self, normal: Vec3) -> f64 {
        let steps = self.voxel();
        1.0 / (0..3).map(|i| (normal[i] / steps[i]).powi(2)).sum::<f64>().sqrt()
    }

    /// A rotated plane or slab. `coarse` draws at a lower resolution, for use during a drag.
    pub fn oblique(&self, oblique: &Oblique, plane: Plane, mode: Mode, thickness: f64, coarse: Option<f64>) -> Frame {
        let view = &oblique.views[plane as usize];
        let steps = self.voxel();
        let normal: Vec3 = std::array::from_fn(|i| view.n[i] / steps[i]);
        let count = if mode == Mode::Slice {
            1
        } else {
            (thickness * normal.iter().map(|v| v * v).sum::<f64>().sqrt()).round().clamp(1.0, 31.0) as usize
        };
        let (native_cols, native_rows) = self.size(plane);
        let factor = coarse.map_or(1.0, |pixels| ((native_cols * native_rows) as f64 / pixels).sqrt().max(1.0));
        let cols = ((native_cols as f64 / factor).round() as usize).max(1);
        let rows = ((native_rows as f64 / factor).round() as usize).max(1);
        let offset_x = (native_cols as f64 - cols as f64 * factor) / 2.0;
        let offset_y = (native_rows as f64 - rows as f64 * factor) / 2.0;
        let origin: Vec3 = std::array::from_fn(|i| {
            (oblique.pivot[i] + view.h[i] * (offset_x - view.x) * view.sx + view.v[i] * (offset_y - view.y) * view.sy) / steps[i]
        });
        let dx: Vec3 = std::array::from_fn(|i| view.h[i] * view.sx * factor / steps[i]);
        let dy: Vec3 = std::array::from_fn(|i| view.v[i] * view.sy * factor / steps[i]);
        // MinIP is a MIP of negated values, so one loop serves both.
        let sign = if mode == Mode::MinIp { -1f32 } else { 1f32 };
        let kind = self.slices[0].kind;
        let uniform = self.slices.iter().all(|slice| slice.kind == kind);
        let mut values = vec![f32::NEG_INFINITY; cols * rows];
        values.par_chunks_mut(cols).enumerate().for_each(|(row, line)| {
            for sample in 0..count {
                let offset = (sample as f64 - (count as f64 - 1.0) / 2.0) * (thickness / count as f64);
                let start: Vec3 = std::array::from_fn(|i| origin[i] + offset * normal[i] + dy[i] * row as f64);
                if uniform {
                    match kind {
                        Kind::I16 => self.project(start, dx, sign, line, |s| crate::slice::I16s(s.bytes().as_chunks::<2>().0)),
                        Kind::U16 => self.project(start, dx, sign, line, |s| crate::slice::U16s(s.bytes().as_chunks::<2>().0)),
                        Kind::I8 => self.project(start, dx, sign, line, |s| crate::slice::I8s(s.bytes())),
                        Kind::U8 | Kind::Rgb => self.project(start, dx, sign, line, |s| crate::slice::U8s(s.bytes())),
                    }
                } else {
                    self.project(start, dx, sign, line, Mixed);
                }
            }
            for value in line.iter_mut() {
                // Outside the volume shows black, also on inverted images.
                *value = if value.is_finite() { *value * sign } else if self.invert() { f32::INFINITY } else { f32::NEG_INFINITY };
            }
        });
        Frame {
            preview: (factor > 1.0).then_some((factor, offset_x, offset_y)),
            ..self.frame((cols, rows), [view.sy * factor, view.sx * factor], values)
        }
    }

    fn project<'a, S: Samples>(&'a self, start: Vec3, dx: Vec3, sign: f32, line: &mut [f32], open: impl Fn(&'a Slice) -> S) {
        let Geometry { rows, cols, .. } = self.geometry;
        let limits = [(cols - 1) as f64, (rows - 1) as f64, (self.depth() - 1) as f64];
        let at = |col: isize| -> Vec3 { std::array::from_fn(|i| start[i] + dx[i] * col as f64) };
        // Find the part of the row inside the volume once instead of testing every pixel.
        let (mut from, mut to) = (0isize, line.len() as isize - 1);
        for i in 0..3 {
            if dx[i] == 0.0 {
                if start[i] < 0.0 || start[i] > limits[i] {
                    return;
                }
                continue;
            }
            let (a, b) = (-start[i] / dx[i], (limits[i] - start[i]) / dx[i]);
            from = from.max(a.min(b).ceil().max(-1.0) as isize - 1);
            to = to.min(a.max(b).floor().min(1e9) as isize + 1);
        }
        let inside = |col: isize| at(col).iter().zip(limits).all(|(value, limit)| *value >= 0.0 && *value <= limit);
        while from <= to && !inside(from) {
            from += 1;
        }
        while from <= to && !inside(to) {
            to -= 1;
        }
        let mut current = usize::MAX;
        let mut pair = None;
        for col in from..=to {
            let [u, v, w] = at(col);
            let (ix, iy, iz) = (u as usize, v as usize, w as usize);
            let (fx, fy, fz) = ((u - ix as f64) as f32, (v - iy as f64) as f32, (w - iz as f64) as f32);
            if iz != current {
                current = iz;
                let load = |z: usize| {
                    let slice: &'a Slice = &self.slices[z];
                    (open(slice), slice.slope as f32, slice.intercept as f32)
                };
                pair = Some((load(iz), load((iz + 1).min(self.depth() - 1))));
            }
            let Some((lower, upper)) = pair else { continue };
            let offset = iy * cols + ix;
            let nx = usize::from(ix + 1 < cols);
            let below = if iy + 1 < rows { offset + cols } else { offset };
            let plane = |(samples, gain, shift): (S, f32, f32)| {
                let get = |index: usize| samples.at(index) as f32;
                let a = get(offset) + fx * (get(offset + nx) - get(offset));
                let b = get(below) + fx * (get(below + nx) - get(below));
                (a + fy * (b - a)) * gain + shift
            };
            let mut value = plane(lower);
            if fz > 0.0 {
                value += fz * (plane(upper) - value);
            }
            value *= sign;
            let out = &mut line[col as usize];
            if value > *out {
                *out = value;
            }
        }
    }
}

/// Samples of a slice whose type differs from its neighbors'.
#[derive(Clone, Copy)]
struct Mixed<'a>(&'a Slice);

impl Samples for Mixed<'_> {
    fn at(self, index: usize) -> i32 {
        with_samples!(self.0, |samples| samples.at(index))
    }
}

/// Millimetres along the three axes of the source volume.
pub type Vec3 = [f64; 3];

pub fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

pub fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

pub fn rotate(vector: Vec3, axis: Vec3, angle: f64) -> Vec3 {
    let (sin, cos) = angle.sin_cos();
    let turned = cross(axis, vector);
    let along = dot(axis, vector) * (1.0 - cos);
    std::array::from_fn(|i| vector[i] * cos + turned[i] * sin + axis[i] * along)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    /// Directions of the image's columns and rows, and its normal.
    pub h: Vec3,
    pub v: Vec3,
    pub n: Vec3,
    /// The pivot's place in the image, in pixels.
    pub x: f64,
    pub y: f64,
    pub sx: f64,
    pub sy: f64,
}

/// Three planes that turn together around a pivot.
#[derive(Clone, Debug, PartialEq)]
pub struct Oblique {
    pub pivot: Vec3,
    pub views: [View; 3],
}

impl Oblique {
    /// Unrotated planes through a voxel: column, row and slice.
    pub fn new(volume: &Volume, [x, y, z]: [usize; 3]) -> Oblique {
        let Geometry { rows, cols, spacing: [sy, sx], flip_x, flip_y, dz } = volume.geometry;
        let depth = volume.depth();
        let (a, b) = (if flip_x { -1.0 } else { 1.0 }, if flip_y { -1.0 } else { 1.0 });
        let up = (depth - 1 - z) as f64;
        Oblique {
            pivot: [x as f64 * sx, y as f64 * sy, z as f64 * dz],
            views: [
                View { h: [1.0, 0.0, 0.0], v: [0.0, 1.0, 0.0], n: [0.0, 0.0, 1.0], x: x as f64, y: y as f64, sx, sy },
                View { h: [a, 0.0, 0.0], v: [0.0, 0.0, -1.0], n: [0.0, 1.0, 0.0], x: if flip_x { cols - 1 - x } else { x } as f64, y: up, sx, sy: dz },
                View { h: [0.0, b, 0.0], v: [0.0, 0.0, -1.0], n: [1.0, 0.0, 0.0], x: if flip_y { rows - 1 - y } else { y } as f64, y: up, sx: sy, sy: dz },
            ],
        }
    }

    /// Moves the pivot, unless that would leave the volume.
    pub fn shift(&mut self, volume: &Volume, delta: Vec3) -> bool {
        let next: Vec3 = std::array::from_fn(|i| self.pivot[i] + delta[i]);
        let steps = volume.voxel();
        let last = [volume.geometry.cols - 1, volume.geometry.rows - 1, volume.depth() - 1];
        if dot(delta, delta).sqrt() < 0.001 || (0..3).any(|i| next[i] < 0.0 || next[i] > last[i] as f64 * steps[i]) {
            return false;
        }
        self.pivot = next;
        for view in &mut self.views {
            view.x += dot(delta, view.h) / view.sx;
            view.y += dot(delta, view.v) / view.sy;
        }
        true
    }

    /// The voxel nearest to the pivot.
    pub fn voxel(&self, volume: &Volume) -> [usize; 3] {
        let steps = volume.voxel();
        std::array::from_fn(|i| (self.pivot[i] / steps[i]).round() as usize)
    }
}
