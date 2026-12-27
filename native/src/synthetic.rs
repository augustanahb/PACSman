//! Writes made-up studies for tests and measurements. No patient data is involved.

use std::{fs, io, path::Path};

#[derive(Clone)]
pub struct Image {
    pub modality: &'static str,
    pub sop_class: &'static str,
    pub series: u32,
    pub instance: u32,
    pub description: String,
    pub rows: u16,
    pub cols: u16,
    pub spacing: [f64; 2],
    pub position: [f64; 3],
    pub orientation: [f64; 6],
    pub stored: u16,
    pub signed: bool,
    pub slope: f64,
    pub intercept: f64,
    pub window: Option<(f64, f64)>,
    pub photometric: &'static str,
    pub pixels: Vec<u16>,
}

impl Default for Image {
    fn default() -> Self {
        Image {
            modality: "CT",
            sop_class: crate::header::CT_IMAGE,
            series: 1,
            instance: 1,
            description: "Synthetic".into(),
            rows: 0,
            cols: 0,
            spacing: [0.7, 0.7],
            position: [0.0; 3],
            orientation: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            stored: 16,
            signed: true,
            slope: 1.0,
            intercept: 0.0,
            window: Some((40.0, 400.0)),
            photometric: "MONOCHROME2",
            pixels: Vec::new(),
        }
    }
}

fn element(out: &mut Vec<u8>, tag: (u16, u16), vr: &str, value: &[u8]) {
    out.extend(tag.0.to_le_bytes());
    out.extend(tag.1.to_le_bytes());
    out.extend(vr.as_bytes());
    let length = value.len().next_multiple_of(2);
    if matches!(vr, "OB" | "OW") {
        out.extend([0, 0]);
        out.extend((length as u32).to_le_bytes());
    } else {
        out.extend((length as u16).to_le_bytes());
    }
    out.extend(value);
    if value.len() % 2 == 1 {
        out.push(if matches!(vr, "UI" | "OB") { 0 } else { b' ' });
    }
}

fn list(values: &[f64]) -> String {
    values.iter().map(f64::to_string).collect::<Vec<_>>().join("\\")
}

impl Image {
    pub fn sop(&self) -> String {
        format!("1.2.826.0.1.3680043.10.9999.1.{}.{}", self.series, self.instance)
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut meta = Vec::new();
        element(&mut meta, (2, 1), "OB", &[0, 1]);
        element(&mut meta, (2, 2), "UI", self.sop_class.as_bytes());
        element(&mut meta, (2, 3), "UI", self.sop().as_bytes());
        element(&mut meta, (2, 0x10), "UI", crate::header::EXPLICIT_LE.as_bytes());
        element(&mut meta, (2, 0x12), "UI", b"1.2.826.0.1.3680043.10.9999");
        let mut out = vec![0; 128];
        out.extend(b"DICM");
        element(&mut out, (2, 0), "UL", &(meta.len() as u32).to_le_bytes());
        out.extend(meta);
        let mut text = |tag, vr, value: &str| element(&mut out, tag, vr, value.as_bytes());
        text((8, 0x16), "UI", self.sop_class);
        text((8, 0x18), "UI", &self.sop());
        text((8, 0x20), "DA", "20260101");
        text((8, 0x30), "TM", "120000");
        text((8, 0x60), "CS", self.modality);
        text((8, 0x1030), "LO", "Synthetic study");
        text((8, 0x103e), "LO", &self.description);
        text((0x10, 0x10), "PN", "SYNTHETIC^PHANTOM");
        text((0x10, 0x20), "LO", "SYNTH");
        text((0x18, 0x50), "DS", "1");
        text((0x20, 0xd), "UI", "1.2.826.0.1.3680043.10.9999.1");
        text((0x20, 0xe), "UI", &format!("1.2.826.0.1.3680043.10.9999.1.{}", self.series));
        text((0x20, 0x11), "IS", &self.series.to_string());
        text((0x20, 0x13), "IS", &self.instance.to_string());
        text((0x20, 0x32), "DS", &list(&self.position));
        text((0x20, 0x37), "DS", &list(&self.orientation));
        text((0x20, 0x52), "UI", "1.2.826.0.1.3680043.10.9999.2");
        let short = |out: &mut Vec<u8>, tag, value: u16| element(out, tag, "US", &value.to_le_bytes());
        short(&mut out, (0x28, 2), 1);
        element(&mut out, (0x28, 4), "CS", self.photometric.as_bytes());
        short(&mut out, (0x28, 0x10), self.rows);
        short(&mut out, (0x28, 0x11), self.cols);
        element(&mut out, (0x28, 0x30), "DS", list(&self.spacing).as_bytes());
        short(&mut out, (0x28, 0x100), 16);
        short(&mut out, (0x28, 0x101), self.stored);
        short(&mut out, (0x28, 0x102), self.stored - 1);
        short(&mut out, (0x28, 0x103), u16::from(self.signed));
        if let Some((center, width)) = self.window {
            element(&mut out, (0x28, 0x1050), "DS", center.to_string().as_bytes());
            element(&mut out, (0x28, 0x1051), "DS", width.to_string().as_bytes());
        }
        element(&mut out, (0x28, 0x1052), "DS", self.intercept.to_string().as_bytes());
        element(&mut out, (0x28, 0x1053), "DS", self.slope.to_string().as_bytes());
        let pixels: Vec<u8> = self.pixels.iter().flat_map(|v| v.to_le_bytes()).collect();
        element(&mut out, (0x7fe0, 0x10), "OW", &pixels);
        out
    }

    pub fn write(&self, folder: &Path) -> io::Result<()> {
        fs::create_dir_all(folder)?;
        fs::write(folder.join(format!("{}-{:05}.dcm", self.series, self.instance)), self.encode())
    }
}

/// A body-like phantom: an ellipse of soft tissue with lungs, a spine, vessels and noise.
pub fn ct_slice(size: u16, depth: u32, z: u32, noise: &mut u32) -> Vec<u16> {
    let half = f64::from(size) / 2.0;
    let level = f64::from(z) / f64::from(depth);
    let turn = level * 12.0;
    (0..usize::from(size) * usize::from(size)).map(|index| {
        let x = ((index % usize::from(size)) as f64 - half) / half;
        let y = ((index / usize::from(size)) as f64 - half) / half;
        let within = |cx: f64, cy: f64, rx: f64, ry: f64| ((x - cx) / rx).powi(2) + ((y - cy) / ry).powi(2) < 1.0;
        let mut value = -1000.0;
        if within(0.0, 0.0, 0.85, 0.6) {
            value = 45.0;
            let lung = 0.32 * (level * std::f64::consts::PI).sin();
            if within(-0.38, -0.05, lung, lung * 1.2) || within(0.38, -0.05, lung, lung * 1.2) {
                value = -820.0;
            }
            if within(0.0, 0.38, 0.13, 0.12) {
                value = 700.0;
            }
            if within(0.1 * turn.cos(), 0.1 * turn.sin(), 0.05, 0.05) {
                value = 320.0;
            }
        }
        *noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (value + f64::from(*noise >> 28) * 2.0 - 15.0) as i16 as u16
    }).collect()
}
