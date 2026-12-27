//! Finds DICOM images in folders, files and ZIP archives.

use std::{
    fmt,
    fs::File,
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

use memmap2::Mmap;
use rayon::prelude::*;
use zip::ZipArchive;

use crate::{
    header::{self, Interner},
    series::{Item, Source},
    slice::Slice,
    system,
};

/// Archive bytes shared by every reader of the archive.
#[derive(Clone)]
struct Shared(Arc<Mmap>);

impl AsRef<[u8]> for Shared {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

pub struct Archive {
    entries: ZipArchive<Cursor<Shared>>,
    // Keeps a copy made from a removable or network drive until the study closes.
    _copy: Option<tempfile::NamedTempFile>,
}

impl fmt::Debug for Archive {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        write!(formatter, "Archive({})", self.entries.len())
    }
}

const LARGEST_ENTRY: u64 = 1 << 31;

impl Archive {
    pub fn open(path: &Path) -> Result<Archive, String> {
        let mut source = File::open(path).map_err(|error| error.to_string())?;
        let mut copy = None;
        if !system::is_fixed_drive(path) {
            let mut file = tempfile::NamedTempFile::new().map_err(|error| error.to_string())?;
            io::copy(&mut source, &mut file).map_err(|error| error.to_string())?;
            source = file.reopen().map_err(|error| error.to_string())?;
            copy = Some(file);
        }
        // SAFETY: the archive is only read, and it lies on a fixed drive.
        let map = unsafe { Mmap::map(&source) }.map_err(|error| error.to_string())?;
        let entries = ZipArchive::new(Cursor::new(Shared(Arc::new(map)))).map_err(|error| error.to_string())?;
        Ok(Archive { entries, _copy: copy })
    }

    pub fn read(&self, index: usize) -> Result<Vec<u8>, String> {
        // Cloning shares the directory and gives this thread its own position.
        let mut entries = self.entries.clone();
        let entry = entries.by_index(index).map_err(|error| error.to_string())?;
        if entry.size() > LARGEST_ENTRY {
            return Err("The ZIP entry is too large.".into());
        }
        let mut data = Vec::with_capacity(entry.size() as usize);
        entry.take(LARGEST_ENTRY).read_to_end(&mut data).map_err(|error| error.to_string())?;
        Ok(data)
    }
}

pub fn load(item: &Item) -> Result<Slice, String> {
    match &item.source {
        Source::File(path) => Slice::open(path, &item.header, system::is_fixed_drive(path)),
        Source::Zip(archive, index) => Slice::from_bytes(&archive.read(*index)?, &item.header),
    }
}

#[derive(Default)]
pub struct Progress {
    pub read: AtomicUsize,
    pub total: AtomicUsize,
    pub cancelled: AtomicBool,
}

#[derive(Default, Debug)]
pub struct Import {
    pub items: Vec<Arc<Item>>,
    /// Images in formats the viewer can't show, such as multiframe.
    pub unshown: usize,
    /// Files that are not DICOM images.
    pub skipped: usize,
    pub problems: Vec<String>,
}

enum Found {
    Shown(Box<Item>),
    Unshown,
    Skipped,
}

fn walk(path: &Path, files: &mut Vec<PathBuf>, problems: &mut Vec<String>, depth: usize) {
    if !path.is_dir() {
        files.push(path.to_owned());
        return;
    }
    let entries = match path.read_dir() {
        Ok(entries) if depth < 32 => entries,
        Ok(_) => return,
        Err(error) => return problems.push(format!("A folder could not be read: {error}")),
    };
    for entry in entries.flatten() {
        // Links could lead back to a parent folder.
        if !entry.file_type().is_ok_and(|kind| kind.is_symlink()) {
            walk(&entry.path(), files, problems, depth + 1);
        }
    }
}

pub fn read(paths: &[PathBuf], progress: &Progress) -> Import {
    let mut import = Import::default();
    let mut files = Vec::new();
    for path in paths {
        walk(path, &mut files, &mut import.problems, 0);
    }
    files.sort();
    let (archives, files): (Vec<_>, Vec<_>) = files
        .into_iter()
        .partition(|path| path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("zip")));
    progress.total.fetch_add(files.len(), Ordering::Relaxed);
    let shared = Interner::default();
    let classify = |header: Option<header::Header>, source: Source| {
        progress.read.fetch_add(1, Ordering::Relaxed);
        match header {
            Some(header) if header.is_displayable() => Found::Shown(Box::new(Item { header, source })),
            Some(header) if header.is_image() => Found::Unshown,
            _ => Found::Skipped,
        }
    };
    let mut found: Vec<Found> = files
        .into_par_iter()
        .map(|path| {
            if progress.cancelled.load(Ordering::Relaxed) {
                return Found::Skipped;
            }
            let header = header::read_file(&path, &shared).ok().flatten();
            classify(header, Source::File(path))
        })
        .collect();
    for path in archives {
        let archive = match Archive::open(&path) {
            Ok(archive) => Arc::new(archive),
            Err(error) => {
                import.problems.push(format!("A ZIP file could not be opened: {error}"));
                continue;
            }
        };
        let count = archive.entries.len();
        progress.total.fetch_add(count, Ordering::Relaxed);
        found.par_extend((0..count).into_par_iter().map(|index| {
            if progress.cancelled.load(Ordering::Relaxed) {
                return Found::Skipped;
            }
            let header = archive.read(index).ok().and_then(|data| header::from_bytes(&data, &shared));
            classify(header, Source::Zip(archive.clone(), index))
        }));
    }
    let mut seen = std::collections::HashSet::new();
    for item in found {
        match item {
            Found::Shown(item) if seen.insert(item.header.sop.clone()) => import.items.push(Arc::new(*item)),
            Found::Unshown => import.unshown += 1,
            _ => import.skipped += 1,
        }
    }
    import
}
