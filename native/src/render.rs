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

/// The grid of output pixels, in image coordinates where a pixel spans one unit. On screen each output
/// pixel is one screen pixel, so the graphics chip only copies and never changes a value.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Region {
    /// The outer corner of the first output pixel.
    pub left: f64,
    pub top: f64,
    /// Image pixels per output pixel.
    pub step: [f64; 2],
    pub cols: usize,
    pub rows: usize,
}

fn gray(value: f64, window: Window) -> u8 {
    let level = 255.0 * ((value - window.center) / window.width + 0.5);
    let level = if window.invert { 255.0 - level } else { level };
    level.round_ties_even().clamp(0.0, 255.0) as u8
}

/// Draws the region as opaque RGBA.
pub fn draw(frame: &Frame, window: Window, region: Region, out: &mut Vec<[u8; 4]>) {
    out.clear();
    out.resize(region.cols * region.rows, [0, 0, 0, 255]);
    let source = (frame.cols, frame.rows);
    let one = |[gray]: [u8; 1]| [gray, gray, gray, 255];
    match &frame.pixels {
        Pixels::Values(values) => {
            // The window as one multiplication and one addition per pixel.
            let mut gain = (255.0 / window.width) as f32;
            let mut shift = (127.5 - window.center * 255.0 / window.width) as f32;
            if window.invert {
                (gain, shift) = (-gain, 255.0 - shift);
            }
            // Conversion clamps, and turns the infinities outside a rotated volume into black or white.
            resample(source, region, out, |index| [(values[index] * gain + shift + 0.5) as u8], one);
        }
        Pixels::Slice(slice) if slice.kind == Kind::Rgb => {
            let bytes = slice.bytes();
            let level: [u8; 256] = std::array::from_fn(|value| gray(value as f64, window));
            let color = |index: usize| std::array::from_fn(|channel| level[usize::from(bytes[index * 3 + channel])]);
            resample(source, region, out, color, |[r, g, b]| [r, g, b, 255]);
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
            with_samples!(slice, |samples| resample(source, region, out, |index| [table[(samples.at(index) - low) as usize]], one));
        }
    }
}

/// The source pixels one output pixel is made of.
struct Taps {
    first: usize,
    weights: Vec<f32>,
    /// The nearest ones, whose range the result must stay within.
    near: std::ops::Range<usize>,
}

/// Lanczos weights. They keep more of a finding one or two pixels wide than the usual linear blending does,
/// at any size and wherever it falls between screen pixels. Their one flaw, false dark or bright rims along
/// edges, is prevented by keeping every result within the range of the nearest source pixels.
fn taps(start: f64, step: f64, count: usize, limit: usize) -> Vec<Taps> {
    const LOBES: f64 = 3.0;
    let stretch = step.max(1.0);
    let sinc = |x: f64| if x.abs() < 1e-9 { 1.0 } else { (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x) };
    let inside = |low: f64, high: f64| {
        let first = low.ceil().clamp(0.0, (limit - 1) as f64) as usize;
        first..(high.floor().clamp(first as f64, (limit - 1) as f64) as usize + 1)
    };
    (0..count).map(|at| {
        let center = start + (at as f64 + 0.5) * step - 0.5;
        let all = inside(center - LOBES * stretch, center + LOBES * stretch);
        let near = inside(center - stretch, center + stretch);
        let weights: Vec<f64> = all.clone().map(|pixel| {
            let distance = (pixel as f64 - center) / stretch;
            if distance.abs() < LOBES { sinc(distance) * sinc(distance / LOBES) } else { 0.0 }
        }).collect();
        let total: f64 = weights.iter().sum();
        Taps {
            first: all.start,
            weights: weights.iter().map(|weight| (weight / total) as f32).collect(),
            near: near.start - all.start..near.end - all.start,
        }
    }).collect()
}

fn resample<const N: usize>((width, height): (usize, usize), region: Region, out: &mut [[u8; 4]],
    color: impl Fn(usize) -> [u8; N] + Sync, pack: impl Fn([u8; N]) -> [u8; 4] + Sync) {
    if out.is_empty() {
        return;
    }
    let across = taps(region.left, region.step[0], region.cols, width);
    let down = taps(region.top, region.step[1], region.rows, height);
    let top = down.iter().map(|taps| taps.first).min().unwrap_or(0);
    let bottom = down.iter().map(|taps| taps.first + taps.weights.len()).max().unwrap_or(1);
    let left = across.iter().map(|taps| taps.first).min().unwrap_or(0);
    let right = across.iter().map(|taps| taps.first + taps.weights.len()).max().unwrap_or(1);
    let mut between = vec![[0f32; N]; region.cols * (bottom - top)];
    between.par_chunks_mut(region.cols).enumerate().for_each_init(|| vec![[0f32; N]; right - left], |levels, (row, line)| {
        let start = (top + row) * width + left;
        for (at, level) in levels.iter_mut().enumerate() {
            *level = color(start + at).map(f32::from);
        }
        for (pixel, taps) in line.iter_mut().zip(&across) {
            let levels = &levels[taps.first - left..][..taps.weights.len()];
            for channel in 0..N {
                let sum: f32 = levels.iter().zip(&taps.weights).map(|(level, weight)| level[channel] * weight).sum();
                let (low, high) = levels[taps.near.clone()].iter()
                    .fold((f32::MAX, f32::MIN), |(low, high), level| (low.min(level[channel]), high.max(level[channel])));
                pixel[channel] = sum.max(low).min(high);
            }
        }
    });
    let empty = || (vec![[0f32; N]; region.cols], vec![[f32::MAX; N]; region.cols], vec![[f32::MIN; N]; region.cols]);
    out.par_chunks_mut(region.cols).zip(&down).for_each_init(empty, |(sum, low, high), (line, taps)| {
        sum.fill([0.0; N]);
        low.fill([f32::MAX; N]);
        high.fill([f32::MIN; N]);
        for (at, weight) in taps.weights.iter().enumerate() {
            let source = &between[(taps.first + at - top) * region.cols..][..region.cols];
            for (sum, value) in sum.iter_mut().zip(source) {
                (0..N).for_each(|channel| sum[channel] += value[channel] * weight);
            }
            if taps.near.contains(&at) {
                for ((low, high), value) in low.iter_mut().zip(high.iter_mut()).zip(source) {
                    for channel in 0..N {
                        low[channel] = low[channel].min(value[channel]);
                        high[channel] = high[channel].max(value[channel]);
                    }
                }
            }
        }
        for (at, pixel) in line.iter_mut().enumerate() {
            *pixel = pack(std::array::from_fn(|channel| (sum[at][channel].max(low[at][channel]).min(high[at][channel]) + 0.5) as u8));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scaled(width: usize, pixels: &[u8], step: f64, shift: f64) -> Vec<u8> {
        let size = (width as f64 / step) as usize;
        let region = Region { left: shift, top: shift, step: [step; 2], cols: size, rows: size };
        let mut out = vec![[0; 4]; size * size];
        resample((width, width), region, &mut out, |at| [pixels[at]], |[gray]| [gray; 4]);
        out.iter().map(|pixel| pixel[0]).collect()
    }

    #[test]
    fn full_size_copies_every_pixel() {
        let pixels: Vec<u8> = (0..32 * 32).map(|at| (at * 37 % 251) as u8).collect();
        assert_eq!(scaled(32, &pixels, 1.0, 0.0), pixels);
    }

    #[test]
    fn small_findings_stay_at_least_as_strong_as_with_linear_blending() {
        // One bright pixel, at many places between screen pixels.
        for step in [0.4, 0.74, 1.1, 1.56, 2.5] {
            for place in 0..10 {
                let shift = f64::from(place) * step / 10.0;
                let mut pixels = [100; 32 * 32];
                pixels[16 * 32 + 16] = 200;
                let strongest = i32::from(scaled(32, &pixels, step, shift).into_iter().max().unwrap()) - 100;
                let nearest = (0..64).map(|at| (shift + (f64::from(at) + 0.5) * step - 16.5).abs()).fold(f64::MAX, f64::min);
                let linear = 100.0 * (1.0 - nearest / step.max(1.0)).powi(2) / step.max(1.0).powi(2);
                assert!(f64::from(strongest) >= linear.floor() - 1.0, "step {step}, shift {shift}: {strongest} below {linear}");
            }
        }
    }

    #[test]
    fn edges_get_no_false_rims() {
        let pixels: Vec<u8> = (0..32 * 32).map(|at| if at % 32 < 16 { 60 } else { 220 }).collect();
        for step in [0.4, 0.74, 1.56, 2.5] {
            assert!(scaled(32, &pixels, step, 0.3).into_iter().all(|gray| (60..=220).contains(&gray)));
        }
        // A narrow bright band must not darken the tissue next to it.
        let pixels: Vec<u8> = (0..32 * 32).map(|at| if (15..18).contains(&(at % 32)) { 250 } else { 100 }).collect();
        for step in [0.4, 0.74, 1.56, 2.5] {
            assert!(scaled(32, &pixels, step, 0.3).into_iter().all(|gray| gray >= 100));
        }
    }
}
