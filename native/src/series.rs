//! Groups images into series and puts them in reading order, with the same rules as the current viewer.

use std::{collections::HashMap, path::PathBuf, sync::Arc};

use crate::import::Archive;

use crate::header::Header;

#[derive(Clone, Debug)]
pub enum Source {
    File(PathBuf),
    /// An entry of a ZIP archive.
    Zip(Arc<Archive>, usize),
}

#[derive(Clone, Debug)]
pub struct Item {
    pub header: Header,
    pub source: Source,
}

/// Patient-space layout of a regular, untilted axial CT stack. Only such stacks can be reformatted.
#[derive(Clone, Debug, PartialEq)]
pub struct Geometry {
    pub rows: usize,
    pub cols: usize,
    /// Row spacing, then column spacing.
    pub spacing: [f64; 2],
    /// Direction of increasing columns along patient X, and of increasing rows along patient Y.
    pub flip_x: bool,
    pub flip_y: bool,
    pub dz: f64,
}

#[derive(Debug)]
pub struct Series {
    pub items: Vec<Arc<Item>>,
    pub geometry: Option<Geometry>,
    pub hidden: bool,
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

pub fn axial_geometry(items: &[Arc<Item>]) -> Option<(Vec<Arc<Item>>, Geometry)> {
    if items.len() < 3 {
        return None;
    }
    let first = &items[0].header;
    let (spacing, axes) = (first.spacing?, first.orientation?);
    let close = |a: f64, b: f64, tolerance: f64| (a - b).abs() <= tolerance;
    let matching = |a: &[f64], b: &[f64]| a.iter().zip(b).all(|(a, b)| close(*a, *b, 0.001));
    if axes[0] == 0.0 || axes[4] == 0.0 || !matching(&axes, &[axes[0].signum(), 0.0, 0.0, 0.0, axes[4].signum(), 0.0]) {
        return None;
    }
    let mut slices = Vec::with_capacity(items.len());
    for item in items {
        let header = &item.header;
        if !header.is_grayscale() || header.rows != first.rows || header.cols != first.cols
            || !matching(&header.spacing?, &spacing) || !matching(&header.orientation?, &axes) {
            return None;
        }
        slices.push((header.position?, item));
    }
    slices.sort_by(|a, b| a.0[2].total_cmp(&b.0[2]));
    let origin = slices[0].0;
    let dz = (slices[slices.len() - 1].0[2] - origin[2]) / (slices.len() - 1) as f64;
    let regular = dz > 0.001 && slices.iter().enumerate().all(|(i, (position, _))| {
        close(position[0], origin[0], 0.1) && close(position[1], origin[1], 0.1)
            && close(position[2], origin[2] + i as f64 * dz, (dz * 0.03).max(0.05))
    });
    regular.then(|| {
        let geometry = Geometry {
            rows: first.rows as usize,
            cols: first.cols as usize,
            spacing,
            flip_x: axes[0] < 0.0,
            flip_y: axes[4] < 0.0,
            dz,
        };
        (slices.into_iter().map(|(_, item)| item.clone()).collect(), geometry)
    })
}

/// Tells whether an orientation is closer to axial than to the other planes.
fn is_axial(axes: [f64; 6]) -> bool {
    (axes[0] * axes[4] - axes[1] * axes[3]).abs() >= 0.5
}

/// Axial position order, which also works for tilted or unevenly spaced stacks.
pub fn axial_position_order(items: &[Arc<Item>]) -> Option<Vec<Arc<Item>>> {
    let axes = items.first()?.header.orientation?;
    if items.len() < 2 || !is_axial(axes) {
        return None;
    }
    let mut slices = Vec::with_capacity(items.len());
    for item in items {
        let other = item.header.orientation?;
        if axes.iter().zip(other).any(|(a, b)| (a - b).abs() >= 0.001) {
            return None;
        }
        slices.push((item.header.position?[2], item));
    }
    slices.sort_by(|a, b| a.0.total_cmp(&b.0));
    slices.windows(2).all(|pair| pair[1].0 - pair[0].0 > 0.001).then(|| slices.into_iter().map(|(_, item)| item.clone()).collect())
}

fn order_mr_axial(mut items: Vec<Arc<Item>>) -> Vec<Arc<Item>> {
    let first = &items[0].header;
    if &*first.modality != "MR" || !first.orientation.is_some_and(is_axial) || items.iter().any(|item| item.header.position.is_none()) {
        return items;
    }
    // Stable, so repeated positions keep their acquisition order.
    items.sort_by(|a, b| a.header.position.unwrap()[2].total_cmp(&b.header.position.unwrap()[2]));
    items
}

pub fn order(group: Vec<Arc<Item>>) -> (Vec<Arc<Item>>, Option<Geometry>) {
    let ct = group.iter().all(|item| &*item.header.modality == "CT");
    if let Some((items, geometry)) = axial_geometry(&group) {
        return (order_mr_axial(items), ct.then_some(geometry));
    }
    if &*group[0].header.modality == "CT" && let Some(items) = axial_position_order(&group) {
        return (items, None);
    }
    let mut items = group;
    items.sort_by(|a, b| {
        let number = |item: &Item| item.header.instance_number.unwrap_or(0.0);
        number(a).total_cmp(&number(b)).then_with(|| a.header.sop.cmp(&b.header.sop))
    });
    (order_mr_axial(items), None)
}

fn words(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').filter(|word| !word.is_empty()).map(str::to_ascii_lowercase)
}

pub fn is_exam_summary(header: &Header) -> bool {
    [&header.series_description, &header.protocol].iter().any(|text| {
        let words: Vec<String> = words(text).collect();
        words.windows(2).any(|pair| pair[0] == "exam" && pair[1] == "summary")
    })
}

fn is_scout(header: &Header) -> bool {
    header.image_type.split('\\').any(|kind| kind.eq_ignore_ascii_case("localizer") || kind.eq_ignore_ascii_case("scout"))
        || [&header.series_description, &header.protocol].iter().any(|text| {
            let text = text.trim().to_ascii_lowercase();
            let scout = ["surview", "survey", "scout", "topogram", "localizer", "locator"].iter().any(|name| {
                text.strip_prefix(name).is_some_and(|rest| rest.is_empty() || rest.starts_with([' ', '_', '-']))
            });
            let packed: Vec<&str> = text.split([' ', '_', '-']).filter(|part| !part.is_empty()).collect();
            scout || matches!(packed[..], ["tracker"] | ["tracker", "graph"] | ["trackergraph"] | ["dose", "info"] | ["doseinfo"])
        })
}

pub fn is_cranial(header: &Header) -> bool {
    [&header.body_part, &header.study_description, &header.series_description, &header.protocol].iter().any(|text| {
        words(text).any(|word| matches!(word.as_str(), "head" | "brain" | "cranial" | "cranium" | "skull"))
    })
}

/// CR, DX and US series scroll as one stack.
pub fn is_joined(header: &Header) -> bool {
    matches!(&*header.modality, "CR" | "DX" | "US")
}

/// Splits images into series. Color images each get a row of their own, as in the current viewer.
pub fn group(items: Vec<Arc<Item>>) -> Vec<Series> {
    let mut by_key: HashMap<(Arc<str>, Arc<str>), Vec<Arc<Item>>> = HashMap::new();
    let mut studies: Vec<Arc<str>> = Vec::new();
    for item in items {
        let header = &item.header;
        let key = if header.is_grayscale() { header.series.clone() } else { Arc::from(&*header.sop) };
        if !studies.contains(&header.study) {
            studies.push(header.study.clone());
        }
        by_key.entry((header.study.clone(), key)).or_default().push(item);
    }
    let mut groups: Vec<Vec<Arc<Item>>> = by_key.into_values().collect();
    let rank = |item: &Item| studies.iter().position(|study| *study == item.header.study);
    for group in &mut groups {
        group.sort_by(|a, b| a.header.sop.cmp(&b.header.sop));
        group.sort_by(|a, b| a.header.instance_number.unwrap_or(0.0).total_cmp(&b.header.instance_number.unwrap_or(0.0)));
    }
    groups.sort_by(|a, b| {
        let (first, second) = (&a[0], &b[0]);
        let number = |value: Option<f64>| value.unwrap_or(0.0);
        rank(first).cmp(&rank(second))
            .then_with(|| number(first.header.series_number).total_cmp(&number(second.header.series_number)))
            .then_with(|| number(first.header.instance_number).total_cmp(&number(second.header.instance_number)))
            .then_with(|| first.header.sop.cmp(&second.header.sop))
    });
    // A single CT image that opens a study with real stacks is a scout.
    let mut inferred = Vec::new();
    for study in &studies {
        let mut entries = groups.iter().enumerate().filter(|(_, group)| group[0].header.study == *study);
        if let Some((at, first)) = entries.next()
            && first.len() == 1 && &*first[0].header.modality == "CT" {
            let rest: Vec<_> = entries.map(|(_, group)| group).collect();
            if rest.iter().any(|group| group.len() > 1 && &*group[0].header.modality == "CT")
                && rest.iter().all(|group| group[0].header.series != first[0].header.series) {
                inferred.push(at);
            }
        }
    }
    groups.into_iter().enumerate().map(|(at, group)| {
        let hidden = inferred.contains(&at) || is_scout(&group[0].header) || is_exam_summary(&group[0].header);
        let (items, geometry) = order(group);
        Series { items, geometry, hidden }
    }).collect()
}

/// The slice nearest to another image's level in the patient, when both share a frame of reference and
/// orientation and the stack reaches that level.
pub fn matching_slice(items: &[Arc<Item>], from: &Header) -> Option<usize> {
    let frame = &from.frame_of_reference;
    if frame.is_empty() || items.len() < 2 {
        return None;
    }
    let normal = |axes: [f64; 6]| cross([axes[0], axes[1], axes[2]], [axes[3], axes[4], axes[5]]);
    let axes = from.orientation?;
    let source = normal(axes);
    let mut center = from.position?;
    if let Some(spacing) = from.spacing {
        let across = (f64::from(from.cols) - 1.0) * spacing[1] / 2.0;
        let down = (f64::from(from.rows) - 1.0) * spacing[0] / 2.0;
        for (i, value) in center.iter_mut().enumerate() {
            *value += axes[i] * across + axes[i + 3] * down;
        }
    }
    let (mut nearest, mut low, mut high) = ((0, f64::INFINITY), f64::INFINITY, f64::NEG_INFINITY);
    for (index, item) in items.iter().enumerate() {
        let header = &item.header;
        let target = normal(header.orientation?);
        // Within about 5 degrees counts as the same orientation.
        if header.frame_of_reference != *frame || dot(target, source).abs() < 0.996 {
            return None;
        }
        let offset = dot(target, header.position?) - dot(target, center);
        low = low.min(offset);
        high = high.max(offset);
        if offset.abs() < nearest.1 - 0.001 {
            nearest = (index, offset.abs());
        }
    }
    let gap = (high - low) / (items.len() - 1) as f64;
    (low <= gap && high >= -gap).then_some(nearest.0)
}

/// Where a stack opens when nothing else decides it.
pub fn initial_index(items: &[Arc<Item>], center: bool) -> usize {
    let first = &items[0].header;
    if is_joined(first) {
        0
    } else if &*first.modality == "CT" && is_cranial(first) && axial_position_order(items).is_some() {
        items.len() - 1
    } else if center || &*first.modality == "MR" {
        items.len() / 2
    } else {
        0
    }
}

/// The window most of a CT series uses, so that it does not change from slice to slice.
pub fn series_window(items: &[Arc<Item>]) -> Option<(f64, f64)> {
    if &*items.first()?.header.modality != "CT" {
        return None;
    }
    let mut counts: Vec<((f64, f64), usize)> = Vec::new();
    for item in items.iter().filter(|item| !item.header.missing_ct_rescale()) {
        let Some(window) = item.header.window() else { continue };
        match counts.iter_mut().find(|(other, _)| *other == window) {
            Some((_, count)) => *count += 1,
            None => counts.push((window, 1)),
        }
    }
    let best = counts.iter().map(|(_, count)| *count).max()?;
    counts.into_iter().find(|(_, count)| *count == best).map(|(window, _)| window)
}
