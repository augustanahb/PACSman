//! Reads the header fields the viewer needs, without loading pixel data.
//!
//! A small walker handles the little-endian transfer syntaxes. It also reports where the pixel data
//! lies in the file, so that uncompressed slices can be shown straight from disk. Anything else goes
//! through dicom-rs.

use std::{
    collections::HashSet,
    fs::File,
    io::Read,
    ops::Range,
    path::Path,
    sync::{Arc, Mutex},
};

use dicom_encoding::text::{SpecificCharacterSet, TextCodec};

pub type Tag = (u16, u16);

pub const IMPLICIT_LE: &str = "1.2.840.10008.1.2";
pub const EXPLICIT_LE: &str = "1.2.840.10008.1.2.1";
const DEFLATED: &str = "1.2.840.10008.1.2.1.99";
const EXPLICIT_BE: &str = "1.2.840.10008.1.2.2";
pub const CT_IMAGE: &str = "1.2.840.10008.5.1.4.1.1.2";
const PIXEL_DATA: Tag = (0x7fe0, 0x0010);

/// One image's header. Text that repeats across a series is shared.
#[derive(Clone, Debug, Default)]
pub struct Header {
    pub transfer_syntax: Arc<str>,
    pub sop_class: Arc<str>,
    pub sop: Box<str>,
    pub study: Arc<str>,
    pub series: Arc<str>,
    pub modality: Arc<str>,
    pub study_date: Arc<str>,
    pub study_time: Arc<str>,
    pub accession: Arc<str>,
    pub institution: Arc<str>,
    pub study_description: Arc<str>,
    pub series_description: Arc<str>,
    pub protocol: Arc<str>,
    pub body_part: Arc<str>,
    pub image_type: Arc<str>,
    pub patient_name: Arc<str>,
    pub patient_id: Arc<str>,
    pub birth_date: Arc<str>,
    pub sex: Arc<str>,
    pub age: Arc<str>,
    pub frame_of_reference: Arc<str>,
    pub photometric: Arc<str>,
    pub series_number: Option<f64>,
    pub instance_number: Option<f64>,
    pub series_images: Option<u32>,
    pub slice_thickness: Option<f64>,
    pub position: Option<[f64; 3]>,
    pub orientation: Option<[f64; 6]>,
    /// Row spacing, then column spacing.
    pub spacing: Option<[f64; 2]>,
    pub frames: u32,
    pub samples: u16,
    pub rows: u32,
    pub cols: u32,
    pub bits_allocated: u16,
    pub center: Option<f64>,
    pub width: Option<f64>,
    pub slope: Option<f64>,
    pub intercept: Option<f64>,
}

impl Header {
    pub fn is_grayscale(&self) -> bool {
        matches!(&*self.photometric, "MONOCHROME1" | "MONOCHROME2")
    }

    pub fn is_image(&self) -> bool {
        self.rows > 0 && self.cols > 0 && !self.photometric.is_empty()
    }

    /// Images the viewer can show. The others are counted and reported.
    pub fn is_displayable(&self) -> bool {
        self.is_image()
            && !self.series.is_empty()
            && self.frames == 1
            && (self.is_grayscale() || matches!(&*self.photometric, "RGB" | "PALETTE COLOR" | "YBR_FULL" | "YBR_FULL_422" | "YBR_RCT" | "YBR_ICT"))
    }

    pub fn window(&self) -> Option<(f64, f64)> {
        match (self.center, self.width) {
            (Some(center), Some(width)) if width > 0.0 => Some((center, width)),
            _ => None,
        }
    }

    /// CT values without a usable rescale are not Hounsfield units.
    pub fn missing_ct_rescale(&self) -> bool {
        &*self.sop_class == CT_IMAGE && (self.intercept.is_none() || self.slope.is_none_or(|slope| slope == 0.0))
    }
}

/// Shares repeated text, which would otherwise dominate memory in a study of thousands of images.
#[derive(Default)]
pub struct Interner(Mutex<HashSet<Arc<str>>>);

impl Interner {
    pub fn get(&self, text: &str) -> Arc<str> {
        let mut known = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = known.get(text) {
            return existing.clone();
        }
        let shared: Arc<str> = text.into();
        known.insert(shared.clone());
        shared
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Encoding {
    Implicit,
    Explicit,
}

/// Where an element's value lies. `end` is `None` when the length is undefined.
struct Element {
    tag: Tag,
    start: usize,
    end: Option<usize>,
}

struct Walker<'a> {
    data: &'a [u8],
    at: usize,
    encoding: Encoding,
}

impl<'a> Walker<'a> {
    fn u16(&self, at: usize) -> Option<u16> {
        Some(u16::from_le_bytes(self.data.get(at..at + 2)?.try_into().ok()?))
    }

    fn u32(&self, at: usize) -> Option<u32> {
        Some(u32::from_le_bytes(self.data.get(at..at + 4)?.try_into().ok()?))
    }

    /// Reads one element header and leaves the position at its value.
    fn element(&mut self) -> Option<Element> {
        let tag = (self.u16(self.at)?, self.u16(self.at + 2)?);
        let (length, start) = if tag.0 == 0xfffe || self.encoding == Encoding::Implicit {
            (self.u32(self.at + 4)?, self.at + 8)
        } else {
            let vr = self.data.get(self.at + 4..self.at + 6)?;
            match vr {
                b"OB" | b"OW" | b"OF" | b"OD" | b"OL" | b"OV" | b"SQ" | b"UC" | b"UR" | b"UT" | b"UN" | b"SV" | b"UV" => {
                    (self.u32(self.at + 8)?, self.at + 12)
                }
                _ if vr.iter().all(u8::is_ascii_uppercase) => (u32::from(self.u16(self.at + 6)?), self.at + 8),
                _ => return None,
            }
        };
        self.at = start;
        let end = if length == u32::MAX { None } else { Some(start.checked_add(length as usize)?) };
        Some(Element { tag, start, end })
    }

    /// Skips the items of a sequence or fragment list of undefined length.
    fn skip_undefined(&mut self, depth: usize) -> Option<()> {
        if depth > 16 {
            return None;
        }
        loop {
            let item = self.element()?;
            match item.tag {
                (0xfffe, 0xe0dd) => return Some(()),
                (0xfffe, 0xe000) => match item.end {
                    Some(end) => self.at = end,
                    None => loop {
                        let inner = self.element()?;
                        match (inner.tag, inner.end) {
                            ((0xfffe, 0xe00d), _) => break,
                            (_, Some(end)) => self.at = end,
                            (_, None) => self.skip_undefined(depth + 1)?,
                        }
                    },
                },
                _ => return None,
            }
        }
    }
}

/// The top-level elements of a file up to its pixel data.
pub struct Elements<'a> {
    data: &'a [u8],
    encoding: Encoding,
    pub transfer_syntax: &'a str,
    found: Vec<(Tag, Range<usize>)>,
    /// Pixel data range for uncompressed files. Encapsulated files have none.
    pub pixels: Option<Range<usize>>,
    pub has_pixel_data: bool,
}

pub enum Parsed<'a> {
    Done(Elements<'a>),
    /// The header goes on past the bytes given.
    NeedMore,
    /// Not a syntax this reader handles.
    Other,
    NotDicom,
}

fn trimmed(bytes: &[u8]) -> &[u8] {
    let end = bytes.iter().rposition(|b| !matches!(b, 0 | b' ')).map_or(0, |i| i + 1);
    let start = bytes[..end].iter().position(|b| *b != b' ').unwrap_or(end);
    &bytes[start..end]
}

fn ascii(bytes: &[u8]) -> &str {
    std::str::from_utf8(trimmed(bytes)).unwrap_or("")
}

/// `complete` says that `data` is the whole file, so running off its end is an error.
pub fn parse(data: &[u8], complete: bool) -> Parsed<'_> {
    let short = || if complete { Parsed::NotDicom } else { Parsed::NeedMore };
    if data.len() < 132 {
        return short();
    }
    if &data[128..132] != b"DICM" {
        return Parsed::NotDicom;
    }
    let mut walker = Walker { data, at: 132, encoding: Encoding::Explicit };
    let mut syntax = "";
    while walker.u16(walker.at) == Some(2) {
        let Some(Element { tag, start, end: Some(end) }) = walker.element() else { return short() };
        let Some(value) = data.get(start..end) else { return short() };
        if tag == (2, 0x10) {
            syntax = ascii(value);
        }
        walker.at = end;
    }
    match syntax {
        "" => return short(),
        DEFLATED | EXPLICIT_BE => return Parsed::Other,
        IMPLICIT_LE => walker.encoding = Encoding::Implicit,
        _ => {}
    }
    let mut elements = Elements {
        data,
        encoding: walker.encoding,
        transfer_syntax: syntax,
        found: Vec::with_capacity(96),
        pixels: None,
        has_pixel_data: false,
    };
    while walker.at < data.len() {
        let Some(element) = walker.element() else { return short() };
        if element.tag == PIXEL_DATA {
            elements.has_pixel_data = true;
            elements.pixels = element.end.map(|end| element.start..end);
            return elements.done();
        }
        // Everything the viewer needs comes before the pixel data.
        if element.tag > PIXEL_DATA {
            return elements.done();
        }
        match element.end {
            Some(end) => {
                elements.found.push((element.tag, element.start..end));
                walker.at = end;
            }
            None => {
                if walker.skip_undefined(0).is_none() {
                    return short();
                }
                elements.found.push((element.tag, element.start..walker.at));
            }
        }
    }
    if complete && walker.at == data.len() { elements.done() } else { short() }
}

/// A lookup table from the modality or VOI LUT sequence.
#[derive(Clone, Debug, PartialEq)]
pub struct Lut {
    pub first: i32,
    pub values: Box<[u16]>,
    /// The number of bits to drop to reach 8, from the largest entry as the current viewer does.
    pub shift: u32,
}

impl<'a> Elements<'a> {
    fn done(mut self) -> Parsed<'a> {
        // Elements must be in order, but not every device writes them so.
        self.found.sort_by_key(|(tag, _)| *tag);
        Parsed::Done(self)
    }

    pub fn get(&self, tag: Tag) -> Option<&'a [u8]> {
        let at = self.found.binary_search_by(|(other, _)| other.cmp(&tag)).ok()?;
        self.data.get(self.found[at].1.clone())
    }

    /// The first item of a LUT sequence.
    pub fn lut(&self, tag: Tag, signed: bool) -> Option<Lut> {
        let bytes = self.get(tag)?;
        let mut walker = Walker { data: bytes, at: 0, encoding: self.encoding };
        let item = walker.element()?;
        if item.tag != (0xfffe, 0xe000) {
            return None;
        }
        let limit = item.end.unwrap_or(bytes.len());
        let (mut descriptor, mut table) = (None, None);
        while walker.at < limit {
            let element = walker.element()?;
            let Some(end) = element.end else {
                if element.tag.0 == 0xfffe {
                    break;
                }
                walker.skip_undefined(0)?;
                continue;
            };
            match element.tag {
                (0x0028, 0x3002) => descriptor = bytes.get(element.start..end),
                (0x0028, 0x3006) => table = bytes.get(element.start..end),
                (0xfffe, _) => break,
                _ => {}
            }
            walker.at = end;
        }
        let descriptor: Vec<u16> = descriptor?.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
        let [entries, first, bits] = descriptor[..] else { return None };
        let entries = if entries == 0 { 65536 } else { usize::from(entries) };
        let table = table?;
        let values: Box<[u16]> = if table.len() >= entries * 2 {
            table.chunks_exact(2).take(entries).map(|b| u16::from_le_bytes([b[0], b[1]])).collect()
        } else if bits <= 8 && table.len() >= entries {
            table[..entries].iter().map(|b| u16::from(*b)).collect()
        } else {
            return None;
        };
        let largest = values.iter().copied().max()?;
        Some(Lut {
            first: if signed { i32::from(first as i16) } else { i32::from(first) },
            shift: (16 - largest.leading_zeros()).saturating_sub(8),
            values,
        })
    }
}

fn numbers<const N: usize>(bytes: Option<&[u8]>) -> Option<[f64; N]> {
    let text = std::str::from_utf8(bytes?).ok()?;
    let mut parts = text.split('\\').map(|part| part.trim_matches([' ', '\0']).parse::<f64>().ok().filter(|v| v.is_finite()));
    let mut out = [0.0; N];
    for slot in &mut out {
        *slot = parts.next()??;
    }
    // Vectors with extra components are malformed rather than usable.
    (N == 1 || parts.next().is_none()).then_some(out)
}

fn number(bytes: Option<&[u8]>) -> Option<f64> {
    numbers::<1>(bytes).map(|[value]| value)
}

pub fn build<'a>(get: impl Fn(Tag) -> Option<&'a [u8]>, syntax: &str, shared: &Interner) -> Header {
    let u16_of = |tag| get(tag).and_then(|b| Some(u16::from_le_bytes(b.get(..2)?.try_into().ok()?))).unwrap_or(0);
    let code = |tag| shared.get(ascii(get(tag).unwrap_or_default()));
    let charset = get((0x0008, 0x0005))
        .and_then(|bytes| ascii(bytes).split('\\').map(str::trim).rfind(|name| !name.is_empty()))
        .and_then(SpecificCharacterSet::from_code)
        .unwrap_or_default();
    let text = |tag| {
        let bytes = trimmed(get(tag).unwrap_or_default());
        if bytes.is_ascii() && !bytes.contains(&0x1b) {
            shared.get(std::str::from_utf8(bytes).unwrap_or(""))
        } else {
            let decoded = charset.decode(bytes).unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned());
            shared.get(decoded.trim())
        }
    };
    let samples = u16_of((0x0028, 0x0002));
    Header {
        transfer_syntax: shared.get(syntax),
        sop_class: code((0x0008, 0x0016)),
        sop: ascii(get((0x0008, 0x0018)).unwrap_or_default()).into(),
        study: code((0x0020, 0x000d)),
        series: code((0x0020, 0x000e)),
        modality: code((0x0008, 0x0060)),
        study_date: code((0x0008, 0x0020)),
        study_time: code((0x0008, 0x0030)),
        accession: text((0x0008, 0x0050)),
        institution: text((0x0008, 0x0080)),
        study_description: text((0x0008, 0x1030)),
        series_description: text((0x0008, 0x103e)),
        protocol: text((0x0018, 0x1030)),
        body_part: text((0x0018, 0x0015)),
        image_type: code((0x0008, 0x0008)),
        patient_name: text((0x0010, 0x0010)),
        patient_id: text((0x0010, 0x0020)),
        birth_date: code((0x0010, 0x0030)),
        sex: code((0x0010, 0x0040)),
        age: code((0x0010, 0x1010)),
        frame_of_reference: code((0x0020, 0x0052)),
        photometric: code((0x0028, 0x0004)),
        series_number: number(get((0x0020, 0x0011))),
        instance_number: number(get((0x0020, 0x0013))),
        series_images: number(get((0x0020, 0x1209))).map(|v| v as u32).filter(|v| *v > 0),
        slice_thickness: number(get((0x0018, 0x0050))).filter(|v| *v > 0.0),
        position: numbers(get((0x0020, 0x0032))),
        orientation: numbers(get((0x0020, 0x0037))),
        spacing: numbers(get((0x0028, 0x0030))).filter(|s: &[f64; 2]| s.iter().all(|v| *v > 0.0)),
        frames: number(get((0x0028, 0x0008))).map_or(1, |v| v.max(0.0) as u32),
        samples: samples.max(1),
        rows: u32::from(u16_of((0x0028, 0x0010))),
        cols: u32::from(u16_of((0x0028, 0x0011))),
        bits_allocated: u16_of((0x0028, 0x0100)),
        center: number(get((0x0028, 0x1050))),
        width: number(get((0x0028, 0x1051))),
        slope: number(get((0x0028, 0x1053))),
        intercept: number(get((0x0028, 0x1052))),
    }
}

/// The header of a file held in memory, or `None` when it is not a DICOM image.
pub fn from_bytes(data: &[u8], shared: &Interner) -> Option<Header> {
    match parse(data, true) {
        Parsed::Done(elements) if elements.has_pixel_data => {
            Some(build(|tag| elements.get(tag), elements.transfer_syntax, shared))
        }
        Parsed::Other => from_dicom_rs(data, shared),
        _ => None,
    }
}

fn from_dicom_rs(data: &[u8], shared: &Interner) -> Option<Header> {
    let object = dicom_object::from_reader(data).ok()?;
    object.get(dicom_core::Tag(PIXEL_DATA.0, PIXEL_DATA.1))?;
    let values: std::collections::HashMap<Tag, Vec<u8>> = object
        .iter()
        .filter(|element| element.header().tag.0 < PIXEL_DATA.0)
        .filter_map(|element| {
            let tag = element.header().tag;
            Some(((tag.0, tag.1), element.value().to_bytes().ok()?.into_owned()))
        })
        .collect();
    let syntax = object.meta().transfer_syntax().to_owned();
    Some(build(|tag| values.get(&tag).map(Vec::as_slice), &syntax, shared))
}

/// Reads only as much of the file as its header takes.
pub fn read_file(path: &Path, shared: &Interner) -> std::io::Result<Option<Header>> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let mut data = Vec::new();
    let mut want = 16 * 1024u64;
    loop {
        file.by_ref().take(want).read_to_end(&mut data)?;
        let complete = data.len() as u64 >= size;
        match parse(&data, complete) {
            Parsed::Done(elements) => {
                return Ok(elements.has_pixel_data.then(|| build(|tag| elements.get(tag), elements.transfer_syntax, shared)));
            }
            Parsed::NeedMore if !complete => want = data.len() as u64 * 3,
            Parsed::NotDicom | Parsed::NeedMore => return Ok(None),
            Parsed::Other => {
                file.read_to_end(&mut data)?;
                return Ok(from_dicom_rs(&data, shared));
            }
        }
    }
}
