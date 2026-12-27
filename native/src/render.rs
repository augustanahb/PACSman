//! Turns an image into gray levels. Window arithmetic and rounding match the current viewer.

use rayon::prelude::*;

use crate::{
    mpr::{Frame, Pixels},
    slice::{Kind, Samples},
    with_samples,
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Window {
    pub center: f64,
    pub width: f64,
    pub invert: bool,
    /// Use the image's own lookup table instead of center and width.
    pub table: bool,
}

/// The part of the image to draw and how many source pixels go into each output pixel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Region {
    pub x: usize,
    pub y: usize,
    pub cols: usize,
    pub rows: usize,
    pub reduce: usize,
}

impl Region {
    pub fn output(&self) -> (usize, usize) {
        (self.cols.div_ceil(self.reduce), self.rows.div_ceil(self.reduce))
    }
}

fn gray(value: f64, window: Window) -> u8 {
    let level = 255.0 * ((value - window.center) / window.width + 0.5);
    let level = if window.invert { 255.0 - level } else { level };
    level.round_ties_even().clamp(0.0, 255.0) as u8
}

const PARALLEL: usize = 300_000;

/// Draws the region as opaque RGBA.
pub fn draw(frame: &Frame, window: Window, region: Region, out: &mut Vec<[u8; 4]>) {
    let (cols, rows) = region.output();
    out.clear();
    out.resize(cols * rows, [0, 0, 0, 255]);
    match &frame.pixels {
        Pixels::Values(values) => {
            // The window as one multiplication and one addition per pixel.
            let mut gain = (255.0 / window.width) as f32;
            let mut shift = (127.5 - window.center * 255.0 / window.width) as f32;
            if window.invert {
                (gain, shift) = (-gain, 255.0 - shift);
            }
            fill(out, cols, region, frame.cols, |index| {
                let level = values[index] * gain + shift;
                // Conversion clamps, and turns the infinities outside a rotated volume into black or white.
                (level + 0.5) as u8
            });
        }
        Pixels::Slice(slice) if slice.kind == Kind::Rgb => {
            let bytes = slice.bytes();
            let level: [u8; 256] = std::array::from_fn(|value| gray(value as f64, window));
            fill_rgb(out, cols, region, frame.cols, |index| {
                std::array::from_fn(|channel| level[usize::from(bytes[index * 3 + channel])])
            });
        }
        Pixels::Slice(slice) => {
            let low = slice.min;
            let table: Vec<u8> = (low..=slice.max.max(low)).map(|raw| {
                let value = f64::from(raw) * slice.slope + slice.intercept;
                match slice.voi_lut.as_ref().filter(|_| window.table) {
                    Some(lut) => {
                        let at = (value.round() as i32 - lut.first).clamp(0, lut.values.len() as i32 - 1);
                        let level = (lut.values[at as usize] >> lut.shift).min(255) as u8;
                        if window.invert { 255 - level } else { level }
                    }
                    None => gray(value, window),
                }
            }).collect();
            with_samples!(slice, |samples| fill(out, cols, region, frame.cols, |index| table[(samples.at(index) - low) as usize]));
        }
    }
}

fn fill(out: &mut [[u8; 4]], width: usize, region: Region, stride: usize, level: impl Fn(usize) -> u8 + Sync) {
    fill_rows(out, width, |row, line| {
        if region.reduce == 1 {
            let start = (region.y + row) * stride + region.x;
            for (col, pixel) in line.iter_mut().enumerate() {
                let gray = level(start + col);
                *pixel = [gray, gray, gray, 255];
            }
        } else {
            average(region, row, line, stride, |index| {
                let gray = u32::from(level(index));
                [gray, gray, gray]
            });
        }
    });
}

fn fill_rgb(out: &mut [[u8; 4]], width: usize, region: Region, stride: usize, color: impl Fn(usize) -> [u8; 3] + Sync) {
    fill_rows(out, width, |row, line| average(region, row, line, stride, |index| color(index).map(u32::from)));
}

fn fill_rows(out: &mut [[u8; 4]], width: usize, draw: impl Fn(usize, &mut [[u8; 4]]) + Sync) {
    if out.len() > PARALLEL {
        out.par_chunks_mut(width).enumerate().for_each(|(row, line)| draw(row, line));
    } else {
        out.chunks_mut(width).enumerate().for_each(|(row, line)| draw(row, line));
    }
}

fn average(region: Region, row: usize, line: &mut [[u8; 4]], stride: usize, color: impl Fn(usize) -> [u32; 3]) {
    let reduce = region.reduce;
    let rows = row * reduce..((row + 1) * reduce).min(region.rows);
    for (col, pixel) in line.iter_mut().enumerate() {
        let cols = col * reduce..((col + 1) * reduce).min(region.cols);
        let count = (rows.len() * cols.len()) as u32;
        let mut sum = [0u32; 3];
        for y in rows.clone() {
            for x in cols.clone() {
                let value = color((region.y + y) * stride + region.x + x);
                (0..3).for_each(|channel| sum[channel] += value[channel]);
            }
        }
        let [r, g, b] = sum.map(|total| ((total + count / 2) / count) as u8);
        *pixel = [r, g, b, 255];
    }
}
