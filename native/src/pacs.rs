//! Finds studies on a PACS and receives them. It only queries and retrieves: nothing here can store,
//! change or delete anything on the PACS.
//!
//! The servers come from the current PACSman's settings, which are only read.

use std::{
    collections::HashSet,
    fs::{self, File},
    io::Write,
    net::{IpAddr, Shutdown, TcpListener, TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use dicom_core::Tag;
use dicom_object::InMemDicomObject;
use dicom_ul::{
    ClientAssociation, ClientAssociationOptions, Pdu, ServerAssociation, ServerAssociationOptions,
    pdu::{PDataValue, PDataValueType, PresentationContextResultReason},
};
use serde_json::Value;

use crate::{
    cached,
    header::{self, EXPLICIT_LE, IMPLICIT_LE, Interner},
    series::{Item, Source},
};

/// Image classes, and the reports often filed with a study. The PACS is offered no way to send others.
const STORAGE: [&str; 39] = [
    "1.2.840.10008.5.1.4.1.1.2",
    "1.2.840.10008.5.1.4.1.1.2.1",
    "1.2.840.10008.5.1.4.1.1.4",
    "1.2.840.10008.5.1.4.1.1.4.1",
    "1.2.840.10008.5.1.4.1.1.1",
    "1.2.840.10008.5.1.4.1.1.1.1",
    "1.2.840.10008.5.1.4.1.1.1.1.1",
    "1.2.840.10008.5.1.4.1.1.1.2",
    "1.2.840.10008.5.1.4.1.1.1.2.1",
    "1.2.840.10008.5.1.4.1.1.6.1",
    "1.2.840.10008.5.1.4.1.1.3.1",
    "1.2.840.10008.5.1.4.1.1.7",
    "1.2.840.10008.5.1.4.1.1.7.2",
    "1.2.840.10008.5.1.4.1.1.7.3",
    "1.2.840.10008.5.1.4.1.1.7.4",
    "1.2.840.10008.5.1.4.1.1.12.1",
    "1.2.840.10008.5.1.4.1.1.12.2",
    "1.2.840.10008.5.1.4.1.1.13.1.3",
    "1.2.840.10008.5.1.4.1.1.20",
    "1.2.840.10008.5.1.4.1.1.128",
    "1.2.840.10008.5.1.4.1.1.88.11",
    "1.2.840.10008.5.1.4.1.1.88.22",
    "1.2.840.10008.5.1.4.1.1.88.33",
    "1.2.840.10008.5.1.4.1.1.88.67",
    "1.2.840.10008.5.1.4.1.1.4.2",
    "1.2.840.10008.5.1.4.1.1.4.3",
    "1.2.840.10008.5.1.4.1.1.11.1",
    "1.2.840.10008.5.1.4.1.1.11.2",
    "1.2.840.10008.5.1.4.1.1.66",
    "1.2.840.10008.5.1.4.1.1.66.1",
    "1.2.840.10008.5.1.4.1.1.66.4",
    "1.2.840.10008.5.1.4.1.1.88.34",
    "1.2.840.10008.5.1.4.1.1.88.59",
    "1.2.840.10008.5.1.4.1.1.104.1",
    "1.2.840.10008.5.1.4.1.1.130",
    "1.2.840.10008.5.1.4.1.1.481.1",
    "1.2.840.10008.5.1.4.1.1.481.2",
    "1.2.840.10008.5.1.4.1.1.481.3",
    "1.2.840.10008.5.1.4.1.1.481.5",
];
const VERIFICATION: &str = "1.2.840.10008.1.1";

const STORE: u16 = 0x0001;
const GET: u16 = 0x0010;
const MOVE: u16 = 0x0021;
const FIND: u16 = 0x0020;
const CANCEL: u16 = 0x0fff;
const RESPONSE: u16 = 0x8000;
const NO_DATA: u16 = 0x0101;
const PENDING: [u16; 2] = [0xff00, 0xff01];

type Failure = String;

// -------------------------------------------------------------------- settings

#[derive(Clone, Debug, PartialEq)]
pub struct Server {
    pub name: String,
    host: String,
    port: u16,
    ae_title: String,
    by_move: bool,
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub servers: Vec<Server>,
    pub selected: usize,
    ae_title: String,
    listener_port: u16,
    patient_root: bool,
}

impl Settings {
    /// Reads the servers set up in the current PACSman.
    pub fn load() -> Result<Settings, Failure> {
        let missing = "No PACS is set up. Add it in the current PACSman first: this preview uses the same settings.";
        let folder = cached::settings_folder().ok_or(missing)?;
        let bytes = fs::read(folder.join("pacs.json")).map_err(|_| missing)?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "PACSman's settings file could not be read.")?;
        Self::parse(&value).ok_or_else(|| missing.into())
    }

    fn parse(value: &Value) -> Option<Settings> {
        let text = |value: &Value| value.as_str().unwrap_or("").trim().to_owned();
        let mut selected = 0;
        let mut servers = Vec::new();
        for server in value["servers"].as_array()? {
            if server["id"] == value["selected"] {
                selected = servers.len();
            }
            let (description, ae_title) = (text(&server["description"]), text(&server["ae_title"]));
            servers.push(Server {
                name: if description.is_empty() { ae_title.clone() } else { description },
                host: text(&server["host"]),
                port: u16::try_from(server["port"].as_u64()?).ok()?,
                ae_title,
                by_move: server["retrieve"] == "C-MOVE",
            });
        }
        (!servers.is_empty()).then(|| Settings {
            servers,
            selected,
            ae_title: text(&value["local"]["ae_title"]),
            listener_port: value["local"]["listener_port"].as_u64().and_then(|port| port.try_into().ok()).unwrap_or(0),
            patient_root: value["model"] == "patient",
        })
    }

    /// The selected server, if it is a simulated one on this computer. Automatic tests may use no other.
    pub fn simulated(&self) -> Option<&Server> {
        self.servers.get(self.selected).filter(|server| server.host == "127.0.0.1")
    }

    fn model(&self, command: u16) -> &'static str {
        match (self.patient_root, command) {
            (false, FIND) => "1.2.840.10008.5.1.4.1.2.2.1",
            (false, MOVE) => "1.2.840.10008.5.1.4.1.2.2.2",
            (false, _) => "1.2.840.10008.5.1.4.1.2.2.3",
            (true, FIND) => "1.2.840.10008.5.1.4.1.2.1.1",
            (true, MOVE) => "1.2.840.10008.5.1.4.1.2.1.2",
            (true, _) => "1.2.840.10008.5.1.4.1.2.1.3",
        }
    }
}

// -------------------------------------------------------------------- messages

/// Either end of a connection.
trait Wire {
    fn put(&mut self, pdu: &Pdu) -> Result<(), Failure>;
    fn take(&mut self) -> Result<Pdu, Failure>;
    fn largest(&self) -> u32;
}

const LOST: &str = "The connection to the PACS was lost.";

impl Wire for ClientAssociation<TcpStream> {
    fn put(&mut self, pdu: &Pdu) -> Result<(), Failure> {
        self.send(pdu).map_err(|_| LOST.into())
    }
    fn take(&mut self) -> Result<Pdu, Failure> {
        self.receive().map_err(|_| LOST.into())
    }
    fn largest(&self) -> u32 {
        self.acceptor_max_pdu_length()
    }
}

impl Wire for ServerAssociation<TcpStream> {
    fn put(&mut self, pdu: &Pdu) -> Result<(), Failure> {
        self.send(pdu).map_err(|_| LOST.into())
    }
    fn take(&mut self) -> Result<Pdu, Failure> {
        self.receive().map_err(|_| LOST.into())
    }
    fn largest(&self) -> u32 {
        self.requestor_max_pdu_length()
    }
}

/// Elements in implicit little endian, the encoding of all commands and of our queries.
#[derive(Default)]
struct Writer(Vec<u8>);

impl Writer {
    fn bytes(&mut self, group: u16, element: u16, value: &[u8], padding: u8) {
        self.0.extend(group.to_le_bytes());
        self.0.extend(element.to_le_bytes());
        self.0.extend((value.len().next_multiple_of(2) as u32).to_le_bytes());
        self.0.extend(value);
        if value.len() % 2 == 1 {
            self.0.push(padding);
        }
    }
    fn uid(&mut self, group: u16, element: u16, value: &str) {
        self.bytes(group, element, value.as_bytes(), 0);
    }
    fn number(&mut self, element: u16, value: u16) {
        self.bytes(0, element, &value.to_le_bytes(), 0);
    }
    /// Puts the group length in front of a finished command.
    fn command(self) -> Vec<u8> {
        let mut whole = Writer::default();
        whole.bytes(0, 0, &(self.0.len() as u32).to_le_bytes(), 0);
        whole.0.extend(self.0);
        whole.0
    }
}

struct Command(Vec<(u16, Vec<u8>)>);

impl Command {
    fn parse(mut data: &[u8]) -> Option<Command> {
        let mut fields = Vec::new();
        while !data.is_empty() {
            let (head, rest) = data.split_at_checked(8)?;
            let length = u32::from_le_bytes(head[4..].try_into().ok()?) as usize;
            let (value, rest) = rest.split_at_checked(length)?;
            fields.push((u16::from_le_bytes([head[2], head[3]]), value.to_vec()));
            data = rest;
        }
        Some(Command(fields))
    }
    fn bytes(&self, element: u16) -> Option<&[u8]> {
        self.0.iter().find(|(other, _)| *other == element).map(|(_, value)| value.as_slice())
    }
    fn number(&self, element: u16) -> Option<u16> {
        Some(u16::from_le_bytes(self.bytes(element)?.get(..2)?.try_into().ok()?))
    }
    fn uid(&self, element: u16) -> Option<&str> {
        let text = std::str::from_utf8(self.bytes(element)?).ok()?.trim_end_matches(['\0', ' ']);
        (!text.is_empty() && text.len() <= 64 && text.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')).then_some(text)
    }
}

struct Message {
    context: u8,
    command: Command,
    data: Vec<u8>,
}

/// Objects larger than this are refused rather than filling the memory of a small PC.
const LARGEST_OBJECT: usize = 1 << 30;

/// Puts the pieces of messages together.
#[derive(Default)]
struct Reader {
    waiting: std::collections::VecDeque<PDataValue>,
    /// Room for the next object, from the size of the last one.
    expected: usize,
}

impl Reader {
    /// The next message, or `None` when the other side ends the connection properly.
    fn next(&mut self, wire: &mut impl Wire) -> Result<Option<Message>, Failure> {
        let (mut command, mut data) = (Vec::new(), Vec::new());
        let mut parsed: Option<Command> = None;
        loop {
            let Some(piece) = self.waiting.pop_front() else {
                match wire.take()? {
                    Pdu::PData { data } => self.waiting.extend(data),
                    Pdu::ReleaseRQ => {
                        let _ = wire.put(&Pdu::ReleaseRP);
                        return Ok(None);
                    }
                    Pdu::ReleaseRP => return Ok(None),
                    Pdu::AbortRQ { .. } => return Err("The PACS ended the connection.".into()),
                    _ => return Err("The PACS sent something unexpected.".into()),
                }
                continue;
            };
            match piece.value_type {
                PDataValueType::Command => {
                    command.extend(&piece.data);
                    if piece.is_last {
                        let complete = Command::parse(&command).ok_or("The PACS sent a damaged message.")?;
                        if complete.number(0x0800) == Some(NO_DATA) {
                            return Ok(Some(Message { context: piece.presentation_context_id, command: complete, data }));
                        }
                        data.reserve(self.expected);
                        parsed = Some(complete);
                    }
                }
                PDataValueType::Data => {
                    if data.len() + piece.data.len() > LARGEST_OBJECT {
                        return Err("The PACS sent an image that is too large.".into());
                    }
                    data.extend(&piece.data);
                    if piece.is_last {
                        self.expected = data.len();
                        let command = parsed.take().ok_or("The PACS sent a damaged message.")?;
                        return Ok(Some(Message { context: piece.presentation_context_id, command, data }));
                    }
                }
            }
        }
    }
}

fn send(wire: &mut impl Wire, context: u8, command: Vec<u8>, data: Option<Vec<u8>>) -> Result<(), Failure> {
    // Zero means no limit.
    let room = match wire.largest() {
        0 => 16 * 1024,
        limit => (limit as usize).saturating_sub(6).clamp(128, 64 * 1024),
    };
    for (kind, bytes) in [(PDataValueType::Command, Some(command)), (PDataValueType::Data, data)] {
        let Some(bytes) = bytes else { continue };
        let count = bytes.len().div_ceil(room).max(1);
        for (at, chunk) in bytes.chunks(room).enumerate() {
            let piece = PDataValue { presentation_context_id: context, value_type: kind.clone(), is_last: at + 1 == count, data: chunk.to_vec() };
            wire.put(&Pdu::PData { data: vec![piece] })?;
        }
    }
    Ok(())
}

fn status_text(status: u16) -> String {
    match status {
        0xa801 => "the PACS does not know this computer's AE Title as a destination".into(),
        0xa701 | 0xa702 => "the PACS is out of resources".into(),
        status => format!("status 0x{status:04X}"),
    }
}

// -------------------------------------------------------------------- queries

fn connect(settings: &Settings, server: &Server, model: &'static str, storage: bool) -> Result<ClientAssociation<TcpStream>, Failure> {
    let mut options = ClientAssociationOptions::new()
        .calling_ae_title(settings.ae_title.clone())
        .called_ae_title(server.ae_title.clone())
        .max_pdu_length(128 * 1024)
        .connection_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(if storage { 120 } else { 30 }))
        .write_timeout(Duration::from_secs(30))
        .with_presentation_context(model, vec![IMPLICIT_LE]);
    if storage {
        for class in STORAGE {
            options = options.with_presentation_context(class, vec![EXPLICIT_LE, IMPLICIT_LE]).with_role_selection(class, false, true);
        }
    }
    let association = options.establish((server.host.as_str(), server.port)).map_err(|_| {
        format!("Could not connect to {}. Check that the PACS is on and accepts this computer.", server.name)
    })?;
    Ok(association)
}

fn context_for(association: &ClientAssociation<TcpStream>, class: &str) -> Option<u8> {
    association.presentation_contexts().iter()
        .find(|context| context.abstract_syntax == class && context.reason == PresentationContextResultReason::Acceptance)
        .map(|context| context.id)
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Filters {
    pub patient: String,
    pub accession: String,
    pub modality: String,
    /// `YYYYMMDD`, `YYYYMMDD-YYYYMMDD` or empty.
    pub date: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Found {
    pub study: String,
    pub patient: String,
    pub patient_id: String,
    pub accession: String,
    pub description: String,
    pub date: String,
    pub time: String,
    pub modalities: String,
    pub images: Option<u64>,
}

/// Results past this number are dropped, oldest first.
pub const MOST_RESULTS: usize = 500;

fn request(filters: &Filters) -> Vec<u8> {
    let patient = filters.patient.trim();
    let looks_like_id = patient.bytes().any(|byte| byte.is_ascii_digit())
        && patient.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte));
    let (name, id) = match patient {
        "" => (String::new(), ""),
        patient if looks_like_id => (String::new(), patient),
        patient if patient.contains(['*', '?', '^']) => (patient.to_owned(), ""),
        patient => (patient.to_uppercase().chars().take(63).collect::<String>() + "*", ""),
    };
    let mut query = Writer::default();
    let mut text = |group, element, value: &str| query.bytes(group, element, value.as_bytes(), b' ');
    if !name.is_ascii() {
        text(0x0008, 0x0005, "ISO_IR 192");
    }
    text(0x0008, 0x0020, &filters.date);
    text(0x0008, 0x0030, "");
    text(0x0008, 0x0050, filters.accession.trim());
    text(0x0008, 0x0052, "STUDY");
    text(0x0008, 0x0061, &filters.modality);
    text(0x0008, 0x1030, "");
    text(0x0010, 0x0010, &name);
    text(0x0010, 0x0020, id);
    text(0x0020, 0x000d, "");
    text(0x0020, 0x1208, "");
    query.0
}

fn study(data: &[u8]) -> Option<Found> {
    let syntax = dicom_transfer_syntax_registry::entries::IMPLICIT_VR_LITTLE_ENDIAN.erased();
    let object = InMemDicomObject::read_dataset_with_ts(data, &syntax).ok()?;
    let text = |group, element| {
        let value = object.element(Tag(group, element)).ok().and_then(|element| element.to_str().ok());
        value.map(|text| text.trim_matches([' ', '\0']).to_owned()).unwrap_or_default()
    };
    let found = Found {
        study: text(0x0020, 0x000d),
        patient: cached::person(&text(0x0010, 0x0010)),
        patient_id: text(0x0010, 0x0020),
        accession: text(0x0008, 0x0050),
        description: text(0x0008, 0x1030),
        date: text(0x0008, 0x0020),
        time: text(0x0008, 0x0030),
        modalities: text(0x0008, 0x0061).replace('\\', ", "),
        images: text(0x0020, 0x1208).parse().ok(),
    };
    (!found.study.is_empty()).then_some(found)
}

/// Studies that match, newest first.
pub fn search(settings: &Settings, server: &Server, filters: &Filters) -> Result<Vec<Found>, Failure> {
    let model = settings.model(FIND);
    let mut association = connect(settings, server, model, false)?;
    let context = context_for(&association, model).ok_or("The PACS does not accept searches from this computer.")?;
    let mut command = Writer::default();
    command.uid(0, 0x0002, model);
    command.number(0x0100, FIND);
    command.number(0x0110, 1);
    command.number(0x0700, 0);
    command.number(0x0800, 1);
    send(&mut association, context, command.command(), Some(request(filters)))?;
    let mut reader = Reader::default();
    let mut found: Vec<Found> = Vec::new();
    let mut cancelled = false;
    let status = loop {
        let message = reader.next(&mut association)?.ok_or(LOST)?;
        let status = message.command.number(0x0900).ok_or("The PACS sent a damaged message.")?;
        if !PENDING.contains(&status) {
            break status;
        }
        found.extend(study(&message.data));
        // Results come in any order, so go on well past the limit before stopping the PACS.
        if found.len() >= MOST_RESULTS * 10 && !cancelled {
            let mut cancel = Writer::default();
            cancel.number(0x0100, CANCEL);
            cancel.number(0x0120, 1);
            cancel.number(0x0800, NO_DATA);
            send(&mut association, context, cancel.command(), None)?;
            cancelled = true;
        }
    };
    let _ = association.release();
    if status != 0 && !(cancelled && status == 0xfe00) {
        return Err(format!("The PACS could not search: {}.", status_text(status)));
    }
    found.sort_by(|a, b| (&b.date, &b.time, &b.study).cmp(&(&a.date, &a.time, &a.study)));
    found.dedup_by(|a, b| a.study == b.study);
    found.truncate(MOST_RESULTS);
    Ok(found)
}

// -------------------------------------------------------------------- receiving

fn hold<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A folder in the user's temporary files for images on view. It is removed when the study closes, or,
/// after a crash, the next time this program starts.
mod scratch {
    use super::*;
    use std::sync::OnceLock;

    fn base() -> PathBuf {
        std::env::temp_dir().join("PACSman Native Preview")
    }

    fn create(path: &Path) -> std::io::Result<()> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(path)
    }

    /// This process's folder, with a lock file that shows it is in use.
    fn own() -> Option<&'static Path> {
        static OWN: OnceLock<Option<(PathBuf, File)>> = OnceLock::new();
        OWN.get_or_init(|| {
            let folder = base().join(std::process::id().to_string());
            create(&folder).ok()?;
            let lock = File::create(folder.join("in-use")).ok()?;
            lock.try_lock().ok()?;
            Some((folder, lock))
        }).as_ref().map(|(folder, _)| folder.as_path())
    }

    pub fn folder() -> Result<PathBuf, Failure> {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let folder = own().map(|own| own.join(NEXT.fetch_add(1, Ordering::Relaxed).to_string()));
        folder.filter(|folder| create(folder).is_ok()).ok_or_else(|| "The temporary folder can't be written to.".into())
    }

    /// Windows can't delete files that are still mapped, so this goes on until the last image is gone.
    pub fn remove(folder: PathBuf) {
        thread::spawn(move || {
            for _ in 0..120 {
                if fs::remove_dir_all(&folder).is_ok() || !folder.exists() {
                    break;
                }
                thread::sleep(Duration::from_millis(500));
            }
        });
    }

    pub fn remove_unused() {
        for entry in fs::read_dir(base()).into_iter().flatten().flatten() {
            let free = match File::open(entry.path().join("in-use")) {
                Ok(lock) => lock.try_lock().is_ok(),
                Err(_) => entry.metadata().and_then(|data| data.modified()).ok()
                    .and_then(|time| time.elapsed().ok()).is_some_and(|age| age.as_secs() > 3600),
            };
            if free {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }

    pub fn remove_own() {
        if let Some(own) = own() {
            let _ = fs::remove_dir_all(own);
        }
    }
}

pub use scratch::{remove_own, remove_unused};

/// A study on its way from the PACS. Images can be viewed as soon as they are here.
pub struct Retrieval {
    pub found: Found,
    folder: PathBuf,
    items: Mutex<Vec<Arc<Item>>>,
    known: Mutex<HashSet<String>>,
    shared: Interner,
    pub received: AtomicUsize,
    pub unshown: AtomicUsize,
    /// Images still to come, as far as the PACS tells.
    pub expected: AtomicUsize,
    stopped: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
    outcome: Mutex<Option<Result<(), Failure>>>,
}

impl Retrieval {
    pub fn start(settings: Settings, server: Server, found: Found, wake: impl Fn() + Clone + Send + Sync + 'static) -> Result<Arc<Retrieval>, Failure> {
        let retrieval = Arc::new(Retrieval {
            folder: scratch::folder()?,
            items: Mutex::default(),
            known: Mutex::default(),
            shared: Interner::default(),
            received: AtomicUsize::new(0),
            unshown: AtomicUsize::new(0),
            expected: AtomicUsize::new(found.images.unwrap_or(0) as usize),
            stopped: AtomicBool::new(false),
            socket: Mutex::default(),
            outcome: Mutex::default(),
            found,
        });
        let run = retrieval.clone();
        thread::spawn(move || {
            let by_move = server.by_move;
            let result = if by_move { run.by_move(&settings, &server, &wake) } else { run.by_get(&settings, &server, &wake) };
            let result = result.and_then(|status| match (status, run.received.load(Ordering::Relaxed)) {
                (0, 0) if by_move => Err(format!("The PACS sent no images. It must be able to reach this computer on port {}.", settings.listener_port)),
                (0, 0) => Err("The PACS sent no images.".into()),
                (0, _) => Ok(()),
                (status, _) => Err(format!("Not all images arrived: {}.", status_text(status))),
            });
            *hold(&run.outcome) = Some(result);
            wake();
        });
        Ok(retrieval)
    }

    pub fn items(&self) -> Vec<Arc<Item>> {
        hold(&self.items).clone()
    }

    pub fn outcome(&self) -> Option<Result<(), Failure>> {
        hold(&self.outcome).clone()
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        if let Some(socket) = hold(&self.socket).take() {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }

    /// Writes one object as it came, after the header every DICOM file starts with.
    fn write(&self, message: &Message, syntax: &str) -> Option<()> {
        let (class, instance) = (message.command.uid(0x0002)?, message.command.uid(0x1000)?);
        let mut meta = Writer::default();
        // Explicit little endian: a tag, two letters, and a length.
        let mut element = |element: u16, vr: &[u8; 2], value: &[u8]| {
            meta.0.extend([2, 0]);
            meta.0.extend(element.to_le_bytes());
            meta.0.extend(vr);
            let length = value.len().next_multiple_of(2);
            if vr == b"OB" {
                meta.0.extend([0, 0]);
                meta.0.extend((length as u32).to_le_bytes());
            } else {
                meta.0.extend((length as u16).to_le_bytes());
            }
            meta.0.extend(value);
            meta.0.resize(meta.0.len() + length - value.len(), 0);
        };
        element(0x0001, b"OB", &[0, 1]);
        element(0x0002, b"UI", class.as_bytes());
        element(0x0003, b"UI", instance.as_bytes());
        element(0x0010, b"UI", syntax.as_bytes());
        element(0x0012, b"UI", b"2.25.129083467012398471203984712309847");
        let mut file = Vec::with_capacity(160 + meta.0.len() + message.data.len());
        file.resize(128, 0);
        file.extend(b"DICM\x02\0\0\0UL\x04\0");
        file.extend((meta.0.len() as u32).to_le_bytes());
        file.extend(&meta.0);
        file.extend(&message.data);

        let header = header::from_bytes(&file, &self.shared);
        if header.as_ref().is_some_and(|header| *header.study != *self.found.study) {
            return None;
        }
        // A repeated image replaces nothing: what is on screen may still read the first copy.
        let number = {
            let mut known = hold(&self.known);
            if !known.insert(instance.to_owned()) {
                return Some(());
            }
            known.len()
        };
        let Some(header) = header else {
            // A report or another object without an image.
            return Some(());
        };
        let path = self.folder.join(format!("{number}.dcm"));
        let written = File::create(&path).and_then(|mut target| target.write_all(&file));
        if written.is_err() {
            hold(&self.known).remove(instance);
            return None;
        }
        self.received.fetch_add(1, Ordering::Relaxed);
        if header.is_displayable() {
            hold(&self.items).push(Arc::new(Item { header, source: Source::File(path) }));
        } else {
            self.unshown.fetch_add(1, Ordering::Relaxed);
        }
        Some(())
    }

    /// Takes one image in and answers. Returns whether it was one.
    fn store(&self, wire: &mut impl Wire, message: &Message, syntax: Option<&str>) -> Result<bool, Failure> {
        if message.command.number(0x0100) != Some(STORE) {
            return Ok(false);
        }
        let stored = !self.stopped.load(Ordering::Relaxed) && syntax.and_then(|syntax| self.write(message, syntax)).is_some();
        let mut answer = Writer::default();
        answer.bytes(0, 0x0002, message.command.bytes(0x0002).unwrap_or(b""), 0);
        answer.number(0x0100, STORE | RESPONSE);
        answer.number(0x0120, message.command.number(0x0110).unwrap_or(0));
        answer.number(0x0800, NO_DATA);
        answer.number(0x0900, if stored { 0 } else { 0xa700 });
        answer.bytes(0, 0x1000, message.command.bytes(0x1000).unwrap_or(b""), 0);
        send(wire, message.context, answer.command(), None)?;
        Ok(true)
    }

    /// Asks for the study, and follows the PACS's answers up to the last one.
    fn follow(&self, settings: &Settings, server: &Server, command: u16, wake: &impl Fn()) -> Result<u16, Failure> {
        let model = settings.model(command);
        let mut association = connect(settings, server, model, command == GET)?;
        *hold(&self.socket) = association.inner_stream().try_clone().ok();
        let context = context_for(&association, model).ok_or("The PACS does not let this computer load studies this way.")?;
        let contexts: Vec<(u8, String)> = association.presentation_contexts().iter()
            .filter(|context| context.reason == PresentationContextResultReason::Acceptance && context.id != 1)
            .map(|context| (context.id, context.transfer_syntax.trim_end_matches('\0').to_owned())).collect();
        if command == GET && contexts.is_empty() {
            return Err("The PACS does not send images over C-GET. Try C-MOVE in the current PACSman's settings.".into());
        }
        let mut query = Writer::default();
        query.bytes(0x0008, 0x0052, b"STUDY", b' ');
        if settings.patient_root {
            query.bytes(0x0010, 0x0020, self.found.patient_id.as_bytes(), b' ');
        }
        query.uid(0x0020, 0x000d, &self.found.study);
        let mut ask = Writer::default();
        ask.uid(0, 0x0002, model);
        ask.number(0x0100, command);
        ask.number(0x0110, 1);
        if command == MOVE {
            ask.bytes(0, 0x0600, settings.ae_title.as_bytes(), b' ');
        }
        ask.number(0x0700, 0);
        ask.number(0x0800, 1);
        send(&mut association, context, ask.command(), Some(query.0))?;
        let mut reader = Reader::default();
        loop {
            let message = match reader.next(&mut association) {
                _ if self.stopped.load(Ordering::Relaxed) => return Err("Stopped.".into()),
                message => message?.ok_or(LOST)?,
            };
            let syntax = contexts.iter().find(|(id, _)| *id == message.context).map(|(_, syntax)| syntax.as_str());
            if self.store(&mut association, &message, syntax)? {
                wake();
                continue;
            }
            let count = |element| usize::from(message.command.number(element).unwrap_or(0));
            let status = message.command.number(0x0900).ok_or("The PACS sent a damaged message.")?;
            if PENDING.contains(&status) {
                let total = count(0x1020) + count(0x1021) + count(0x1022) + count(0x1023);
                self.expected.fetch_max(total, Ordering::Relaxed);
                continue;
            }
            let _ = association.release();
            return Ok(status);
        }
    }

    fn by_get(&self, settings: &Settings, server: &Server, wake: &impl Fn()) -> Result<u16, Failure> {
        self.follow(settings, server, GET, wake)
    }

    /// The PACS connects back to this computer to deliver the images.
    fn by_move(&self, settings: &Settings, server: &Server, wake: &(impl Fn() + Sync)) -> Result<u16, Failure> {
        let port = settings.listener_port;
        let listener = TcpListener::bind(("0.0.0.0", port))
            .map_err(|_| format!("Port {port} is in use. Close the current PACSman first: it receives images on the same port."))?;
        listener.set_nonblocking(true).map_err(|error| error.to_string())?;
        // Only the PACS systems in the settings may deliver.
        let trusted: Vec<IpAddr> = settings.servers.iter()
            .filter_map(|server| (server.host.as_str(), server.port).to_socket_addrs().ok()).flatten().map(|address| address.ip()).collect();
        let done = AtomicBool::new(false);
        thread::scope(|scope| {
            scope.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    let Ok((socket, address)) = listener.accept() else {
                        thread::sleep(Duration::from_millis(20));
                        continue;
                    };
                    if trusted.contains(&address.ip()) && socket.set_nonblocking(false).is_ok() {
                        scope.spawn(|| self.deliver(settings, socket, wake));
                    }
                }
            });
            let status = self.follow(settings, server, MOVE, wake);
            // The last image can still be on its way when the PACS says it is finished.
            let started = Instant::now();
            while matches!(status, Ok(0)) && self.received.load(Ordering::Relaxed) == 0 && started.elapsed() < Duration::from_secs(5)
                && !self.stopped.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(100));
            }
            done.store(true, Ordering::Relaxed);
            status
        })
    }

    fn deliver(&self, settings: &Settings, socket: TcpStream, wake: &impl Fn()) -> Option<()> {
        let mut options = ServerAssociationOptions::new().accept_called_ae_title().ae_title(settings.ae_title.clone())
            .max_pdu_length(128 * 1024).read_timeout(Duration::from_secs(30)).write_timeout(Duration::from_secs(30))
            .with_transfer_syntax(EXPLICIT_LE).with_transfer_syntax(IMPLICIT_LE).with_abstract_syntax(VERIFICATION);
        for class in STORAGE {
            options = options.with_abstract_syntax(class);
        }
        let mut association = options.establish(socket).ok()?;
        let contexts: Vec<(u8, String)> = association.presentation_contexts().iter()
            .map(|context| (context.id, context.transfer_syntax.trim_end_matches('\0').to_owned())).collect();
        let mut reader = Reader::default();
        while let Some(message) = reader.next(&mut association).ok()? {
            let syntax = contexts.iter().find(|(id, _)| *id == message.context).map(|(_, syntax)| syntax.as_str());
            if self.store(&mut association, &message, syntax).ok()? {
                wake();
                continue;
            }
            let mut answer = Writer::default();
            answer.uid(0, 0x0002, VERIFICATION);
            answer.number(0x0100, message.command.number(0x0100)? | RESPONSE);
            answer.number(0x0120, message.command.number(0x0110)?);
            answer.number(0x0800, NO_DATA);
            answer.number(0x0900, 0);
            send(&mut association, message.context, answer.command(), None).ok()?;
        }
        Some(())
    }
}

impl Drop for Retrieval {
    fn drop(&mut self) {
        scratch::remove(std::mem::take(&mut self.folder));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_current_apps_settings() {
        let settings = Settings::parse(&serde_json::json!({
            "local": { "ae_title": "VIEWER", "listener_port": 11112 }, "model": "study", "selected": "b",
            "servers": [
                { "id": "a", "description": "", "host": "127.0.0.1", "port": 104, "ae_title": "FIRST", "retrieve": "C-GET" },
                { "id": "b", "description": "Second", "host": "127.0.0.1", "port": 105, "ae_title": "B", "retrieve": "C-MOVE" },
            ],
        })).unwrap();
        assert_eq!((settings.selected, settings.listener_port), (1, 11112));
        assert_eq!((settings.servers[0].name.as_str(), settings.servers[1].by_move), ("FIRST", true));
        assert!(Settings::parse(&serde_json::json!({ "servers": [] })).is_none());
    }

    #[test]
    fn damaged_commands_are_refused() {
        let mut command = Writer::default();
        command.uid(0, 0x0002, "1.2.3");
        command.number(0x0100, STORE);
        let bytes = command.command();
        let parsed = Command::parse(&bytes).unwrap();
        assert_eq!((parsed.uid(0x0002), parsed.number(0x0100)), (Some("1.2.3"), Some(STORE)));
        assert!(Command::parse(&bytes[..bytes.len() - 1]).is_none());
    }
}
