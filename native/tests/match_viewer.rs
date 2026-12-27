//! Compares every kind of image with the output of the current viewer's own code, run in Node.js.

use std::{fs, path::Path, process::Command, sync::Arc};

use pacsman_native::{
    header::{self, Interner, Lut},
    mpr::{Frame, Mode, Oblique, Pixels, Plane, Volume, rotate},
    render::{self, Region, Window},
    series::{self, Item, Source},
    slice::Slice,
    synthetic::Image,
};
use serde_json::{Value, json};

const COLS: usize = 37;
const ROWS: usize = 29;
const DEPTH: usize = 17;

fn random(seed: &mut u64) -> u64 {
    *seed = *seed * 48271 % 2147483647;
    *seed
}

fn volume(folder: &Path, axes: [f64; 6], signed: impl Fn(usize) -> bool) -> (Volume, Vec<Value>) {
    let mut seed = 7;
    let shared = Interner::default();
    let mut items = Vec::new();
    let mut slices = Vec::new();
    for z in 0..DEPTH {
        let signed = signed(z);
        let pixels: Vec<u16> = (0..COLS * ROWS)
            .map(|_| (random(&mut seed) % 4000) as i32 - if signed { 1000 } else { 0 })
            .map(|value| value as i16 as u16).collect();
        let slope = if z % 3 == 0 { 1.5 } else { 1.0 };
        let intercept = if z % 2 == 0 { -24.0 } else { -1024.0 };
        fs::write(folder.join(format!("slice{z}")), pixels.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<_>>()).unwrap();
        slices.push(json!({ "file": format!("slice{z}"), "signed": signed, "slope": slope, "intercept": intercept }));
        let image = Image {
            // Instance numbers run against position, so ordering is tested too.
            instance: (DEPTH - z) as u32, rows: ROWS as u16, cols: COLS as u16, spacing: [0.7, 0.8],
            position: [3.0, 4.0, 10.0 + 1.3 * z as f64], orientation: axes, signed, slope, intercept, pixels, ..Image::default()
        };
        image.write(&folder.join("study")).unwrap();
        let path = folder.join("study").join(format!("1-{:05}.dcm", image.instance));
        items.push(Arc::new(Item { header: header::read_file(&path, &shared).unwrap().unwrap(), source: Source::File(path) }));
    }
    let series = series::group(items).remove(0);
    let loaded = series.items.iter().enumerate().map(|(i, item)| {
        // Half stay on disk and half are held in memory.
        let Source::File(path) = &item.source else { unreachable!() };
        let slice = Slice::open(path, &item.header, i % 2 == 0).unwrap();
        assert_eq!(slice.owned_bytes() == 0, i % 2 == 0);
        Arc::new(slice)
    }).collect();
    (Volume::new(loaded, series.geometry.unwrap(), None).unwrap(), slices)
}

fn compare(name: &str, folder: &Path, expected: &Value, frame: &Frame, slack: f64) {
    let Pixels::Values(values) = &frame.pixels else { panic!("{name}: not values") };
    assert_eq!((expected["cols"].as_u64(), expected["rows"].as_u64()), (Some(frame.cols as u64), Some(frame.rows as u64)), "{name}");
    assert_eq!(expected["spacing"], json!([frame.row_spacing, frame.col_spacing]), "{name}");
    let bytes = fs::read(folder.join(name)).unwrap();
    // The current viewer stores reformatted values in 65,536 steps, so it can be half a step off.
    let allowed = expected["quantum"].as_f64().unwrap() / 2.0 + slack;
    assert!(values.iter().filter(|value| value.is_finite()).count() * 10 > values.len(), "{name}: mostly outside the volume");
    for (i, (bytes, value)) in bytes.as_chunks::<4>().0.iter().zip(values).enumerate() {
        if !value.is_finite() {
            continue;
        }
        let reference = f32::from_le_bytes(*bytes);
        assert!(f64::from((reference - value).abs()) <= allowed, "{name} pixel {i}: viewer {reference}, native {value}");
    }
}

fn check(axes: [f64; 6], signed: impl Fn(usize) -> bool) {
    let folder = tempfile::tempdir().unwrap();
    let folder = folder.path();
    let (volume, slices) = volume(folder, axes, signed);
    let cuts = [(1, 0), (1, 11), (1, ROWS - 1), (2, 0), (2, 20), (2, COLS - 1)];
    let mut slabs = Vec::new();
    for plane in 0..3 {
        for mode in ["slice", "mip", "minip"] {
            for (position, thickness) in [(5, 0.5), (5, 4.0), (0, 6.3), (12, 9.1)] {
                slabs.push((plane, position, mode, thickness));
            }
        }
    }
    let mut obliques = Vec::new();
    for plane in 0..3 {
        for (mode, thickness) in [("slice", 0.0), ("mip", 6.0), ("minip", 5.0)] {
            for turns in [vec![], vec![([0.0, 0.0, 1.0], 0.4)], vec![([1.0, 0.0, 0.0], -0.7), ([0.0, 0.6, 0.8], 1.1)]] {
                obliques.push((plane, mode, thickness, turns));
            }
        }
    }
    let point = [15, 12, 7];
    let lut = Lut { first: -5, values: (0..200u16).map(|i| i * i / 10).collect(), shift: 4 };
    let windows = [
        json!({ "slope": 1, "intercept": -1024, "low": 0, "high": 4095, "center": 40, "width": 400, "invert": false }),
        json!({ "slope": 1.5, "intercept": -24, "low": -1000, "high": 3000, "center": 47.5, "width": 351, "invert": true }),
        json!({ "slope": 0.37, "intercept": 3.2, "low": 5, "high": 900, "center": 101.3, "width": 77.7, "invert": false }),
        json!({ "slope": 1, "intercept": 0, "low": -20, "high": 300, "center": 0, "width": 1, "invert": true,
            "lut": { "first": lut.first, "values": lut.values } }),
    ];
    let input = json!({
        "cols": COLS, "rows": ROWS, "depth": DEPTH, "spacing": [0.7, 0.8], "axes": axes, "dz": volume.geometry.dz,
        "slices": slices, "cuts": cuts, "slabs": slabs, "windows": windows,
        "obliques": obliques.iter().map(|(plane, mode, thickness, turns)| json!({ "point": point, "plane": plane, "mode": mode,
            "thickness": thickness, "turns": turns.iter().map(|(axis, angle)| json!({ "axis": axis, "angle": angle })).collect::<Vec<_>>() })).collect::<Vec<_>>(),
    });
    fs::write(folder.join("input.json"), input.to_string()).unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/viewer_reference.cjs");
    let status = Command::new("node").arg(script).arg(folder).status().expect("Node.js runs the current viewer's code");
    assert!(status.success());
    let output: Value = serde_json::from_slice(&fs::read(folder.join("output.json")).unwrap()).unwrap();
    let mode = |name: &str| match name { "mip" => Mode::Mip, "minip" => Mode::MinIp, _ => Mode::Slice };

    for (i, (plane, position)) in cuts.into_iter().enumerate() {
        compare(&format!("cut{i}"), folder, &output["cuts"][i], &volume.cut(Plane::ALL[plane], position), 1e-3);
    }
    for (i, (plane, position, kind, thickness)) in slabs.into_iter().enumerate() {
        compare(&format!("slab{i}"), folder, &output["slabs"][i], &volume.slab(Plane::ALL[plane], position, mode(kind), thickness), 1e-2);
    }
    for (i, (plane, kind, thickness, turns)) in obliques.into_iter().enumerate() {
        let mut oblique = Oblique::new(&volume, point);
        for (axis, angle) in turns {
            for view in &mut oblique.views {
                view.h = rotate(view.h, axis, angle);
                view.v = rotate(view.v, axis, angle);
                view.n = rotate(view.n, axis, angle);
            }
        }
        let frame = volume.oblique(&oblique, Plane::ALL[plane], mode(kind), thickness);
        compare(&format!("oblique{i}"), folder, &output["obliques"][i], &frame, 0.05);
        // Places outside the volume must be the same ones, where the viewer shows its lowest value.
        let Pixels::Values(values) = &frame.pixels else { unreachable!() };
        let bytes = fs::read(folder.join(format!("oblique{i}"))).unwrap();
        let outside = output["outside"].as_f64().unwrap() as f32;
        for (value, bytes) in values.iter().zip(bytes.as_chunks::<4>().0) {
            assert!(value.is_finite() || (f32::from_le_bytes(*bytes) - outside).abs() < 0.1);
        }
    }

    for (i, window) in windows.iter().enumerate() {
        let number = |key: &str| window[key].as_f64().unwrap();
        let (low, high) = (number("low") as i32, number("high") as i32);
        let image = Image {
            rows: 1, cols: (high - low + 1) as u16, slope: number("slope"), intercept: number("intercept"),
            // Not CT, so that a table applies.
            modality: "DX", sop_class: "1.2.840.10008.5.1.4.1.1.1.1",
            pixels: (low..=high).map(|v| v as i16 as u16).collect(), ..Image::default()
        };
        let data = image.encode();
        let mut slice = Slice::from_bytes(&data, &header::from_bytes(&data, &Interner::default()).unwrap()).unwrap();
        let table = window.get("lut").is_some();
        slice.voi_lut = table.then(|| Arc::new(lut.clone()));
        let frame = Frame::from_slice(Arc::new(slice), None, None);
        let mut drawn = Vec::new();
        let settings = Window { center: number("center"), width: number("width"), invert: window["invert"] == true, table };
        render::draw(&frame, settings, Region { left: 0.0, top: 0.0, step: [1.0; 2], cols: frame.cols, rows: 1 }, &mut drawn);
        for (at, (pixel, expected)) in drawn.iter().zip(output["luts"][i].as_array().unwrap()).enumerate() {
            assert_eq!(u64::from(pixel[0]), expected.as_u64().unwrap(), "window {i}, value {}", low + at as i32);
        }
    }
}

#[test]
fn reformats_and_windows_match_the_current_viewer() {
    check([1.0, 0.0, 0.0, 0.0, 1.0, 0.0], |_| true);
}

#[test]
fn flipped_axes_and_mixed_sample_types_match_too() {
    check([-1.0, 0.0, 0.0, 0.0, -1.0, 0.0], |z| z % 4 != 0);
}
