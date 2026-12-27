//! Rulers and ellipses. They belong to one image and are kept in its pixel coordinates.

use std::collections::HashMap;

use crate::{
    mpr::{Frame, Plane, dot},
    view::Doc,
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shape {
    Ruler,
    Ellipse,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stats {
    pub mean: f64,
    pub min: f64,
    pub max: f64,
}

#[derive(Clone, Debug)]
pub struct Mark {
    pub id: u64,
    pub shape: Shape,
    pub ends: [[f64; 2]; 2],
    /// Row and column spacing. Rulers need it.
    pub spacing: Option<[f64; 2]>,
    pub stats: Option<Stats>,
    pub ct: bool,
}

pub type Marks = HashMap<String, Vec<Mark>>;

impl Mark {
    pub fn centimetres(&self) -> Option<f64> {
        let [row, col] = self.spacing?;
        let [a, b] = self.ends;
        Some(((b[0] - a[0]) * col).hypot((b[1] - a[1]) * row) / 10.0)
    }

    pub fn is_large_enough(&self) -> bool {
        let [a, b] = self.ends;
        match self.shape {
            Shape::Ruler => (a[0] - b[0]).hypot(a[1] - b[1]) >= 0.5,
            Shape::Ellipse => (a[0] - b[0]).abs() >= 1.0 && (a[1] - b[1]).abs() >= 1.0,
        }
    }

    /// Center and radii.
    pub fn ellipse(&self) -> [f64; 4] {
        let [a, b] = self.ends;
        [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0, (a[0] - b[0]).abs() / 2.0, (a[1] - b[1]).abs() / 2.0]
    }

    pub fn label(&self) -> String {
        match (self.shape, self.stats) {
            (Shape::Ruler, _) => self.centimetres().map_or("No scale".into(), |cm| format!("{cm:.2} cm")),
            (Shape::Ellipse, None) => "Ellipse".into(),
            (Shape::Ellipse, Some(Stats { mean, min, max })) => {
                format!("Mean {mean:.1}  Max {max:.0}  Min {min:.0}{}", if self.ct { " HU" } else { "" })
            }
        }
    }

    pub fn measure(&mut self, frame: &Frame) {
        self.stats = if self.shape == Shape::Ellipse && !frame.uncalibrated { stats(frame, self.ellipse()) } else { None };
    }
}

fn stats(frame: &Frame, [x, y, rx, ry]: [f64; 4]) -> Option<Stats> {
    let (factor, left, top) = frame.preview.unwrap_or((1.0, 0.0, 0.0));
    let (x, y, rx, ry) = ((x - left) / factor, (y - top) / factor, rx / factor, ry / factor);
    if rx <= 0.0 || ry <= 0.0 {
        return None;
    }
    let (mut sum, mut count, mut min, mut max) = (0.0, 0u32, f64::INFINITY, f64::NEG_INFINITY);
    let span = |center: f64, radius: f64, limit: usize| {
        let last = (center + radius).floor().min(limit as f64 - 1.0);
        ((center - radius).ceil().max(0.0) as usize)..(last.max(-1.0) + 1.0) as usize
    };
    for row in span(y, ry, frame.rows) {
        for col in span(x, rx, frame.cols) {
            if ((col as f64 - x) / rx).powi(2) + ((row as f64 - y) / ry).powi(2) > 1.0 {
                continue;
            }
            let Some(value) = frame.value(col, row) else { continue };
            sum += value;
            count += 1;
            min = min.min(value);
            max = max.max(value);
        }
    }
    (count > 0).then(|| Stats { mean: sum / f64::from(count), min, max })
}

/// Names the image a mark belongs to. A rotated plane is named by its orientation and place, so that
/// marks return when the plane does.
pub fn key(doc: &Doc, plane: Plane) -> Option<String> {
    // By identifier, because places in the list move while a study is still arriving.
    let items = &doc.stack.as_ref()?.items;
    let series = &items[0].header.series;
    let at = plane as usize;
    Some(match &doc.oblique {
        Some(oblique) => {
            let view = &oblique.views[at];
            let parts: Vec<String> = view.h.iter().chain(&view.v).chain(&[dot(oblique.pivot, view.n), view.x, view.y])
                .map(|value| format!("{:.4}", value + 0.0)).collect();
            format!("{series}:{at}:oblique:{}", parts.join(":"))
        }
        None if at == 0 => items.get(doc.at[0])?.header.sop.to_string(),
        None => format!("{series}:{at}:{}", doc.at[at]),
    })
}
