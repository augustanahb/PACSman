//! An open series. Background threads load its images, nearest to the one on screen first.

use std::{
    collections::HashMap,
    fs::File,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicIsize, AtomicU64, AtomicUsize, Ordering},
    },
    thread,
};

use crate::{
    import,
    mpr::Volume,
    series::{Geometry, Item, Series, series_window},
    slice::Slice,
    system,
};

/// Memory held by decoded images across all open series.
static DECODED: AtomicU64 = AtomicU64::new(0);
/// Mapped regions must start at a multiple of this on Windows.
const ALIGNMENT: u64 = 64 * 1024;

pub fn decoded_bytes() -> u64 {
    DECODED.load(Ordering::Relaxed)
}

type Loaded = Result<Arc<Slice>, String>;

pub struct Stack {
    pub items: Vec<Arc<Item>>,
    pub geometry: Option<Geometry>,
    pub window: Option<(f64, f64)>,
    slots: Vec<OnceLock<Loaded>>,
    claimed: Vec<AtomicBool>,
    finished: AtomicUsize,
    failed: AtomicUsize,
    wanted: AtomicUsize,
    direction: AtomicIsize,
    closed: AtomicBool,
    owned: AtomicU64,
    /// Decoded images that don't fit in the memory allowance go to this file, which Windows and Linux
    /// delete when it closes.
    scratch: Mutex<Option<(File, u64)>>,
    volume: OnceLock<Option<Arc<Volume>>>,
    allowance: u64,
}

impl Stack {
    /// Starts loading. `wake` runs whenever an image that may be on screen arrives.
    pub fn open(series: &Series, start: usize, known: &HashMap<Box<str>, Arc<Slice>>, wake: impl Fn() + Clone + Send + 'static) -> Arc<Stack> {
        let count = series.items.len();
        let stack = Arc::new(Stack {
            items: series.items.clone(),
            geometry: series.geometry.clone(),
            window: series_window(&series.items),
            slots: (0..count).map(|_| OnceLock::new()).collect(),
            claimed: (0..count).map(|_| AtomicBool::new(false)).collect(),
            finished: AtomicUsize::new(0),
            failed: AtomicUsize::new(0),
            wanted: AtomicUsize::new(start),
            direction: AtomicIsize::new(1),
            closed: AtomicBool::new(false),
            owned: AtomicU64::new(0),
            scratch: Mutex::new(None),
            volume: OnceLock::new(),
            // Leave most free memory to Windows, which also uses it to keep mapped files at hand.
            allowance: (system::available_memory() / 4).clamp(96 << 20, 1 << 30),
        });
        if !known.is_empty() {
            for (at, item) in stack.items.iter().enumerate() {
                if let Some(slice) = known.get(&item.header.sop) {
                    stack.claimed[at].store(true, Ordering::Relaxed);
                    let _ = stack.slots[at].set(Ok(slice.clone()));
                    stack.finished.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
        // One core stays free for the interface.
        let cores = thread::available_parallelism().map_or(2, usize::from);
        for _ in 0..(cores - 1).clamp(1, 4).min(count) {
            let (stack, wake) = (stack.clone(), wake.clone());
            thread::Builder::new()
                .name("images".into())
                .stack_size(1 << 20)
                .spawn(move || stack.work(wake))
                .ok();
        }
        stack
    }

    fn work(&self, wake: impl Fn()) {
        while !self.closed.load(Ordering::Relaxed) {
            let Some(at) = self.claim() else { break };
            let loaded = std::panic::catch_unwind(|| import::load(&self.items[at]))
                .unwrap_or_else(|_| Err("The image decoder failed.".into()))
                .map(|slice| Arc::new(self.keep(slice)));
            if loaded.is_err() {
                self.failed.fetch_add(1, Ordering::Relaxed);
            }
            let _ = self.slots[at].set(loaded);
            let finished = self.finished.fetch_add(1, Ordering::AcqRel) + 1;
            if at == self.wanted.load(Ordering::Relaxed) || finished == self.items.len() || finished % 64 == 0 {
                wake();
            }
        }
    }

    /// The nearest image nobody has started on, preferring the direction of travel.
    fn claim(&self) -> Option<usize> {
        let count = self.items.len();
        let claim = |at: usize| !self.claimed[at].load(Ordering::Relaxed) && !self.claimed[at].swap(true, Ordering::Relaxed);
        let wanted = self.wanted.load(Ordering::Relaxed).min(count - 1);
        let forward = self.direction.load(Ordering::Relaxed) >= 0;
        // Three images ahead for each one behind.
        let (mut ahead, mut behind) = (0, 1);
        while ahead < count || behind < count {
            for _ in 0..3 {
                let at = if forward { wanted.checked_add(ahead) } else { wanted.checked_sub(ahead) };
                ahead += 1;
                if let Some(at) = at.filter(|at| *at < count) && claim(at) {
                    return Some(at);
                }
            }
            let at = if forward { wanted.checked_sub(behind) } else { wanted.checked_add(behind) };
            behind += 1;
            if let Some(at) = at.filter(|at| *at < count) && claim(at) {
                return Some(at);
            }
        }
        None
    }

    fn keep(&self, mut slice: Slice) -> Slice {
        let bytes = slice.owned_bytes() as u64;
        if bytes == 0 {
            return slice;
        }
        if decoded_bytes() + bytes > self.allowance {
            let mut scratch = self.scratch.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if scratch.is_none() {
                *scratch = tempfile::tempfile().ok().map(|file| (file, 0));
            }
            if let Some((file, end)) = scratch.as_mut() {
                // Without room on the disk, the image stays in memory.
                if slice.spill(file, *end).is_ok() {
                    *end = (*end + bytes).next_multiple_of(ALIGNMENT);
                    return slice;
                }
            }
        }
        DECODED.fetch_add(bytes, Ordering::Relaxed);
        self.owned.fetch_add(bytes, Ordering::Relaxed);
        slice
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// Tells the loaders which image is on screen.
    pub fn want(&self, at: usize) {
        let before = self.wanted.swap(at, Ordering::Relaxed);
        if at != before {
            self.direction.store(if at > before { 1 } else { -1 }, Ordering::Relaxed);
        }
    }

    pub fn get(&self, at: usize) -> Option<&Loaded> {
        self.slots.get(at)?.get()
    }

    pub fn finished(&self) -> usize {
        self.finished.load(Ordering::Acquire)
    }

    pub fn failed(&self) -> usize {
        self.failed.load(Ordering::Relaxed)
    }

    pub fn is_complete(&self) -> bool {
        self.finished() >= self.len()
    }

    /// The whole series, for the other planes. Needs every image.
    pub fn volume(&self) -> Option<&Arc<Volume>> {
        let geometry = self.geometry.as_ref()?;
        if !self.is_complete() {
            return None;
        }
        self.volume.get_or_init(|| {
            let slices = (0..self.len()).map(|at| self.get(at)?.as_ref().ok().cloned()).collect::<Option<Vec<_>>>()?;
            Volume::new(slices, geometry.clone(), self.window).map(Arc::new)
        }).as_ref()
    }

    /// Images already loaded, to carry over when a growing series is rebuilt.
    pub fn loaded(&self) -> impl Iterator<Item = (Box<str>, Arc<Slice>)> + '_ {
        self.items.iter().enumerate().filter_map(|(at, item)| Some((item.header.sop.clone(), self.get(at)?.as_ref().ok()?.clone())))
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
    }
}

impl Drop for Stack {
    fn drop(&mut self) {
        DECODED.fetch_sub(self.owned.load(Ordering::Relaxed), Ordering::Relaxed);
    }
}
