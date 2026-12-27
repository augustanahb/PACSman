//! One decoded image. Uncompressed pixels stay in the file and are mapped into memory, so Windows can
//! drop and re-read them when memory runs short. Only images that need decoding take memory of their own.

use std::{fs::File, path::Path, sync::Arc};

use dicom_core::Tag;
use dicom_object::InMemDicomObject;
use dicom_pixeldata::PixelDecoder;
use memmap2::{Mmap, MmapOptions};

use crate::header::{CT_IMAGE, EXPLICIT_LE, Elements, Header, IMPLICIT_LE, Lut, Parsed, parse};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    U8,
    I8,
    U16,
    I16,
    /// Three bytes per pixel.
    Rgb,
}

impl Kind {
    pub fn bytes(self) -> usize {
        match self {
            Kind::U8 | Kind::I8 => 1,
            Kind::U16 | Kind::I16 => 2,
            Kind::Rgb => 3,
        }
    }
}

enum Store {
    File { map: Mmap, start: usize },
    Memory(Box<[u8]>),
}

pub struct Slice {
    store: Store,
    length: usize,
    pub kind: Kind,
    pub rows: usize,
    pub cols: usize,
    pub slope: f64,
    pub intercept: f64,
    pub min: i32,
    pub max: i32,
    pub center: f64,
    pub width: f64,
    pub invert: bool,
    pub voi_lut: Option<Arc<Lut>>,
    /// CT without a usable rescale: its values are not Hounsfield units.
    pub uncalibrated: bool,
}

/// Random access to stored samples of one type, so that loops are compiled for each.
pub trait Samples: Copy + Send + Sync {
    fn at(self, index: usize) -> i32;
}

#[derive(Clone, Copy)]
pub struct U8s<'a>(pub &'a [u8]);
#[derive(Clone, Copy)]
pub struct I8s<'a>(pub &'a [u8]);
#[derive(Clone, Copy)]
pub struct U16s<'a>(pub &'a [[u8; 2]]);
#[derive(Clone, Copy)]
pub struct I16s<'a>(pub &'a [[u8; 2]]);

impl Samples for U8s<'_> {
    #[inline(always)]
    fn at(self, index: usize) -> i32 {
        i32::from(self.0[index])
    }
}
impl Samples for I8s<'_> {
    #[inline(always)]
    fn at(self, index: usize) -> i32 {
        i32::from(self.0[index] as i8)
    }
}
impl Samples for U16s<'_> {
    #[inline(always)]
    fn at(self, index: usize) -> i32 {
        i32::from(u16::from_le_bytes(self.0[index]))
    }
}
impl Samples for I16s<'_> {
    #[inline(always)]
    fn at(self, index: usize) -> i32 {
        i32::from(i16::from_le_bytes(self.0[index]))
    }
}

/// Runs an expression with the slice's samples as a concrete type.
#[macro_export]
macro_rules! with_samples {
    ($slice:expr, |$samples:ident| $body:expr) => {{
        let bytes = $slice.bytes();
        match $slice.kind {
            $crate::slice::Kind::U8 | $crate::slice::Kind::Rgb => {
                let $samples = $crate::slice::U8s(bytes);
                $body
            }
            $crate::slice::Kind::I8 => {
                let $samples = $crate::slice::I8s(bytes);
                $body
            }
            $crate::slice::Kind::U16 => {
                let $samples = $crate::slice::U16s(bytes.as_chunks::<2>().0);
                $body
            }
            $crate::slice::Kind::I16 => {
                let $samples = $crate::slice::I16s(bytes.as_chunks::<2>().0);
                $body
            }
        }
    }};
}

fn range(kind: Kind, bytes: &[u8]) -> (i32, i32) {
    fn fold(values: impl Iterator<Item = i32>) -> (i32, i32) {
        values.fold((i32::MAX, i32::MIN), |(low, high), v| (low.min(v), high.max(v)))
    }
    match kind {
        Kind::U8 | Kind::Rgb => fold(bytes.iter().map(|b| i32::from(*b))),
        Kind::I8 => fold(bytes.iter().map(|b| i32::from(*b as i8))),
        Kind::U16 => fold(bytes.as_chunks::<2>().0.iter().map(|b| i32::from(u16::from_le_bytes(*b)))),
        Kind::I16 => fold(bytes.as_chunks::<2>().0.iter().map(|b| i32::from(i16::from_le_bytes(*b)))),
    }
}

/// Clears bits outside the stored range and extends the sign.
fn normalize(raw: &[u8], allocated: u16, stored: u16, signed: bool) -> Box<[u8]> {
    let unused = 32 - u32::from(stored);
    let fix = |sample: u32| {
        if signed { ((sample << unused) as i32 >> unused) as u32 } else { sample << unused >> unused }
    };
    if allocated == 8 {
        raw.iter().map(|b| fix(u32::from(*b)) as u8).collect()
    } else {
        raw.as_chunks::<2>().0.iter().flat_map(|b| (fix(u32::from(u16::from_le_bytes(*b))) as u16).to_le_bytes()).collect()
    }
}

fn kind_of(allocated: u16, signed: bool) -> Kind {
    match (allocated, signed) {
        (8, false) => Kind::U8,
        (8, true) => Kind::I8,
        (_, false) => Kind::U16,
        (_, true) => Kind::I16,
    }
}

pub type Failure = String;

struct Format {
    allocated: u16,
    stored: u16,
    signed: bool,
}

struct Extras {
    modality_lut: Option<Lut>,
    voi_lut: Option<Lut>,
}

fn extras(elements: &Elements, header: &Header, signed: bool) -> Extras {
    // Angiography stores a modality LUT that is not meant for display.
    let angiography = matches!(&*header.sop_class, "1.2.840.10008.5.1.4.1.1.12.1" | "1.2.840.10008.5.1.4.1.1.12.2");
    Extras {
        modality_lut: if angiography { None } else { elements.lut((0x0028, 0x3000), signed) },
        voi_lut: elements.lut((0x0028, 0x3010), signed),
    }
}

impl Slice {
    pub fn bytes(&self) -> &[u8] {
        match &self.store {
            Store::File { map, start } => &map[*start..*start + self.length],
            Store::Memory(bytes) => bytes,
        }
    }

    /// Bytes this slice holds in memory of its own.
    pub fn owned_bytes(&self) -> usize {
        match &self.store {
            Store::File { .. } => 0,
            Store::Memory(bytes) => bytes.len(),
        }
    }

    /// Moves decoded pixels to a scratch file and maps them from there.
    pub fn spill(&mut self, file: &File, offset: u64) -> std::io::Result<()> {
        let Store::Memory(bytes) = &self.store else { return Ok(()) };
        write_at(file, bytes, offset)?;
        // SAFETY: the scratch file is private to this process and each region is written only once.
        let map = unsafe { MmapOptions::new().offset(offset).len(bytes.len()).map(file)? };
        self.store = Store::File { map, start: 0 };
        Ok(())
    }

    /// Opens an image file. `map` allows its pixels to stay on disk.
    pub fn open(path: &Path, header: &Header, map: bool) -> Result<Slice, Failure> {
        if map {
            let file = File::open(path).map_err(|error| error.to_string())?;
            // SAFETY: study files are written once and then only read. PACSman replaces files rather than
            // changing them in place.
            let mapped = unsafe { Mmap::map(&file).map_err(|error| error.to_string())? };
            let Some((start, mut slice)) = Self::uncompressed(&mapped, header) else {
                return Self::decode(&mapped, header);
            };
            if slice.owned_bytes() == 0 {
                slice.store = Store::File { map: mapped, start };
            }
            return Ok(slice);
        }
        Self::from_bytes(&std::fs::read(path).map_err(|error| error.to_string())?, header)
    }

    pub fn from_bytes(data: &[u8], header: &Header) -> Result<Slice, Failure> {
        match Self::uncompressed(data, header) {
            Some((start, mut slice)) => {
                if slice.owned_bytes() == 0 {
                    slice.store = Store::Memory(data[start..start + slice.length].into());
                }
                Ok(slice)
            }
            None => Self::decode(data, header),
        }
    }

    /// Finds plain grayscale pixels. The slice comes back without them when they can be used as they lie.
    fn uncompressed(data: &[u8], header: &Header) -> Option<(usize, Slice)> {
        let Parsed::Done(elements) = parse(data, true) else { return None };
        if !matches!(elements.transfer_syntax, IMPLICIT_LE | EXPLICIT_LE) || !header.is_grayscale() || header.samples != 1 {
            return None;
        }
        let field = |tag| elements.get(tag).and_then(|b| Some(u16::from_le_bytes(b.get(..2)?.try_into().ok()?)));
        let format = Format {
            allocated: field((0x0028, 0x0100))?,
            stored: field((0x0028, 0x0101))?,
            signed: field((0x0028, 0x0103))? == 1,
        };
        if !matches!(format.allocated, 8 | 16) || format.stored == 0 || format.stored > format.allocated
            || field((0x0028, 0x0102)) != Some(format.stored - 1) || header.frames != 1 {
            return None;
        }
        let pixels = elements.pixels.clone()?;
        let length = header.rows as usize * header.cols as usize * usize::from(format.allocated / 8);
        if length == 0 || (pixels.len() != length && pixels.len() != length + length % 2) {
            return None;
        }
        let raw = data.get(pixels.start..pixels.start + length)?;
        let kind = kind_of(format.allocated, format.signed);
        let (mut min, mut max) = range(kind, raw);
        let limit = 1i32 << (format.stored - u16::from(format.signed));
        let lowest = if format.signed { -limit } else { 0 };
        let mut own: Box<[u8]> = Box::default();
        if min < lowest || max > limit - 1 {
            own = normalize(raw, format.allocated, format.stored, format.signed);
            (min, max) = range(kind, &own);
        }
        let extras = extras(&elements, header, format.signed);
        let slice = Self::build(kind, own, length, (min, max), header, extras, raw);
        Some((pixels.start, slice))
    }

    fn decode(data: &[u8], header: &Header) -> Result<Slice, Failure> {
        let object = dicom_object::from_reader(data).map_err(|error| error.to_string())?;
        let decoded = object.decode_pixel_data_frame(0).map_err(|error| chain(&error))?;
        let (rows, cols) = (header.rows as usize, header.cols as usize);
        if decoded.rows() as usize != rows || decoded.columns() as usize != cols {
            return Err("The decoded image has unexpected dimensions.".into());
        }
        let samples = usize::from(decoded.samples_per_pixel());
        let allocated = decoded.bits_allocated();
        let raw = decoded.data();
        if !matches!(allocated, 8 | 16) || raw.len() < rows * cols * samples * usize::from(allocated / 8) {
            return Err("This pixel format is not supported.".into());
        }
        if samples == 3 {
            if allocated != 8 {
                return Err("Color images with more than 8 bits per channel are not supported.".into());
            }
            let count = rows * cols;
            let planar = decoded.planar_configuration() as u16 == 1;
            let mut rgb = vec![0; count * 3];
            for (i, pixel) in rgb.chunks_exact_mut(3).enumerate() {
                for (channel, value) in pixel.iter_mut().enumerate() {
                    *value = raw[if planar { channel * count + i } else { i * 3 + channel }];
                }
            }
            if decoded.photometric_interpretation().as_str().starts_with("YBR_FULL") {
                for pixel in rgb.chunks_exact_mut(3) {
                    let [y, cb, cr] = [f32::from(pixel[0]), f32::from(pixel[1]) - 128.0, f32::from(pixel[2]) - 128.0];
                    pixel[0] = (y + 1.402 * cr).round() as u8;
                    pixel[1] = (y - 0.344_136 * cb - 0.714_136 * cr).round() as u8;
                    pixel[2] = (y + 1.772 * cb).round() as u8;
                }
            }
            let none = Extras { modality_lut: None, voi_lut: None };
            return Ok(Self::build(Kind::Rgb, rgb.into(), count * 3, (0, 255), header, none, &[]));
        }
        if samples == 1 && &*header.photometric == "PALETTE COLOR" && decoded.pixel_representation() as u16 == 0 {
            let rgb = palette(&object, raw, allocated, rows * cols).ok_or("The palette of this image is damaged.")?;
            let none = Extras { modality_lut: None, voi_lut: None };
            return Ok(Self::build(Kind::Rgb, rgb.into(), rows * cols * 3, (0, 255), header, none, &[]));
        }
        if samples != 1 || !header.is_grayscale() {
            return Err("This color format is not supported.".into());
        }
        let raw = &raw[..rows * cols * usize::from(allocated / 8)];
        let signed = decoded.pixel_representation() as u16 == 1;
        let kind = kind_of(allocated, signed);
        let own = normalize(raw, allocated, decoded.bits_stored().clamp(1, allocated), signed);
        let span = range(kind, &own);
        // The two sequences are read from the original header.
        let extras = match parse(data, true) {
            Parsed::Done(elements) => extras(&elements, header, signed),
            _ => Extras { modality_lut: None, voi_lut: None },
        };
        let length = own.len();
        Ok(Self::build(kind, own, length, span, header, extras, &[]))
    }

    fn build(kind: Kind, own: Box<[u8]>, length: usize, (min, max): (i32, i32), header: &Header, extras: Extras, raw: &[u8]) -> Slice {
        let mut slice = Slice {
            store: Store::Memory(own),
            length,
            kind,
            rows: header.rows as usize,
            cols: header.cols as usize,
            slope: header.slope.filter(|slope| *slope != 0.0).unwrap_or(1.0),
            intercept: header.intercept.unwrap_or(0.0),
            min,
            max,
            center: 0.0,
            width: 0.0,
            invert: &*header.photometric == "MONOCHROME1",
            voi_lut: extras.voi_lut.map(Arc::new),
            uncalibrated: header.missing_ct_rescale(),
        };
        // CT values come from the rescale, never from a table.
        if let Some(lut) = extras.modality_lut.filter(|_| &*header.sop_class != CT_IMAGE) {
            let source = Slice { store: Store::Memory(if slice.owned_bytes() > 0 { slice.bytes().into() } else { raw.into() }), voi_lut: None, ..slice };
            let last = lut.values.len() as i32 - 1;
            let values: Box<[u8]> = with_samples!(source, |s| (0..source.rows * source.cols)
                .flat_map(|i| lut.values[(s.at(i) - lut.first).clamp(0, last) as usize].to_le_bytes())
                .collect());
            let (low, high) = range(Kind::U16, &values);
            slice = Slice {
                length: values.len(),
                store: Store::Memory(values),
                kind: Kind::U16,
                slope: 1.0,
                intercept: 0.0,
                min: low,
                max: high,
                voi_lut: slice.voi_lut,
                ..source
            };
        }
        let (low, high) = (f64::from(slice.min), f64::from(slice.max));
        (slice.center, slice.width) = match header.window() {
            _ if kind == Kind::Rgb => (127.5, 255.0),
            Some(window) => window,
            None => ((low + high) * slice.slope / 2.0 + slice.intercept, ((high - low) * slice.slope).abs().max(1.0)),
        };
        slice
    }

    #[inline]
    pub fn value(&self, index: usize) -> f64 {
        f64::from(with_samples!(self, |s| s.at(index))) * self.slope + self.intercept
    }
}

/// Looks up the red, green and blue tables of an indexed image.
fn palette(object: &InMemDicomObject, raw: &[u8], allocated: u16, count: usize) -> Option<Vec<u8>> {
    let mut tables = Vec::with_capacity(3);
    for channel in 0..3 {
        let descriptor = object.element(Tag(0x0028, 0x1101 + channel)).ok()?.to_multi_int::<i32>().ok()?;
        let [entries, first, bits] = descriptor[..] else { return None };
        let entries = if entries == 0 { 65536 } else { (entries & 0xffff) as usize };
        let data = object.element(Tag(0x0028, 0x1201 + channel)).ok()?.to_bytes().ok()?;
        // Tables are 16 bits wide, except for some older files that pack 8-bit entries.
        let table: Vec<u8> = if data.len() >= entries * 2 {
            let shift = if bits > 8 { 8 } else { 0 };
            data.as_chunks::<2>().0.iter().take(entries).map(|value| (u16::from_le_bytes(*value) >> shift) as u8).collect()
        } else if data.len() >= entries {
            data[..entries].to_vec()
        } else {
            return None;
        };
        tables.push((first & 0xffff, table));
    }
    let index = |i: usize| if allocated == 8 { i32::from(raw[i]) } else { i32::from(u16::from_le_bytes([raw[i * 2], raw[i * 2 + 1]])) };
    Some((0..count).flat_map(|i| {
        let value = index(i);
        [0, 1, 2].map(|channel| {
            let (first, table) = &tables[channel];
            table[(value - first).clamp(0, table.len() as i32 - 1) as usize]
        })
    }).collect())
}

fn chain(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(inner) = source {
        text = format!("{text}: {inner}");
        source = inner.source();
    }
    text
}

#[cfg(unix)]
fn write_at(file: &File, bytes: &[u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, bytes, offset)
}

#[cfg(windows)]
fn write_at(file: &File, mut bytes: &[u8], mut offset: u64) -> std::io::Result<()> {
    while !bytes.is_empty() {
        let written = std::os::windows::fs::FileExt::seek_write(file, bytes, offset)?;
        if written == 0 {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[written..];
        offset += written as u64;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{header::{Interner, from_bytes}, synthetic};

    #[test]
    fn pixels_survive_the_move_to_a_scratch_file() {
        let file = tempfile::tempfile().unwrap();
        let mut noise = 1;
        let slices: Vec<(Slice, Vec<u8>)> = (0..3u32).map(|z| {
            let image = synthetic::Image { rows: 96, cols: 96, pixels: synthetic::ct_slice(96, 3, z, &mut noise), ..Default::default() };
            let data = image.encode();
            let mut slice = Slice::from_bytes(&data, &from_bytes(&data, &Interner::default()).unwrap()).unwrap();
            let before = slice.bytes().to_vec();
            assert_eq!(slice.owned_bytes(), before.len());
            // Mapped places start at multiples of 64 KB on Windows.
            slice.spill(&file, u64::from(2 - z) << 16).unwrap();
            assert_eq!(slice.owned_bytes(), 0);
            (slice, before)
        }).collect();
        for (slice, before) in &slices {
            assert!(slice.bytes() == before);
        }
    }
}
