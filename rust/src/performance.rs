use serde::Serialize;
use std::sync::OnceLock;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphicsAdapter {
    name: String,
    dedicated_bytes: u64,
    shared_bytes: u64,
}

#[cfg(windows)]
fn graphics_adapters() -> Vec<GraphicsAdapter> {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIFactory1,
    };

    // DXGI owns the COM interfaces, and the descriptors are copied before returning.
    let Ok(factory): Result<IDXGIFactory1, _> = (unsafe { CreateDXGIFactory1() }) else {
        return Vec::new();
    };
    let mut adapters = Vec::new();
    for index in 0.. {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(index) }) else { break };
        let Ok(description) = (unsafe { adapter.GetDesc1() }) else { continue };
        if description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
            continue;
        }
        let name_length = description.Description.iter().position(|&unit| unit == 0)
            .unwrap_or(description.Description.len());
        adapters.push(GraphicsAdapter {
            name: String::from_utf16_lossy(&description.Description[..name_length]),
            dedicated_bytes: description.DedicatedVideoMemory as u64,
            shared_bytes: description.SharedSystemMemory as u64,
        });
    }
    adapters
}

#[cfg(not(windows))]
fn graphics_adapters() -> Vec<GraphicsAdapter> {
    Vec::new()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareSnapshot {
    total_bytes: u64,
    available_bytes: u64,
    commit_available_bytes: Option<u64>,
    logical_cores: usize,
    viewers: usize,
    adapters: &'static [GraphicsAdapter],
}

pub fn snapshot(viewers: usize) -> Result<HardwareSnapshot, String> {
    static ADAPTERS: OnceLock<Vec<GraphicsAdapter>> = OnceLock::new();
    let mut system = sysinfo::System::new().map_err(|error| error.to_string())?;
    system.refresh_memory_specifics(sysinfo::MemoryRefreshKind::nothing().with_ram().with_swap());
    let total_bytes = system.total_memory();
    if total_bytes == 0 {
        return Err("System memory information is unavailable.".into());
    }
    // On Windows, sysinfo reports the commit charge beyond physical memory as used swap.
    // The rest of the swap is then what can still be allocated before Windows refuses.
    let commit_available_bytes = (cfg!(windows) && system.used_swap() > 0).then(|| system.free_swap());
    Ok(HardwareSnapshot {
        total_bytes,
        available_bytes: system.available_memory(),
        commit_available_bytes,
        logical_cores: std::thread::available_parallelism().map_or(1, usize::from),
        viewers,
        adapters: ADAPTERS.get_or_init(graphics_adapters),
    })
}
