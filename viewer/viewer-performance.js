"use strict";

const viewerPerformance = (() => {
  const mib = 1024 ** 2;
  const profiles = {
    low: { ramMiB: 384, gpuMiB: 64, workers: 2, lookahead: 3, retained: 4, frameMs: 26 },
    medium: { ramMiB: 1200, gpuMiB: 144, workers: 4, lookahead: 8, retained: 8, frameMs: 16 },
    high: { ramMiB: 2800, gpuMiB: 320, workers: 6, lookahead: 16, retained: 16, frameMs: 16 },
  };
  const levels = Object.keys(profiles);

  function probeGraphics() {
    const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    if (!gl) return { renderer: "", available: false };
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return { renderer, available: true };
  }

  function choose(snapshot, graphics, override, previous, fasterMpr = false) {
    const { totalBytes, availableBytes, commitAvailableBytes, logicalCores, viewers, adapters } = snapshot;
    const renderer = graphics.renderer.toLowerCase();
    const adapter = adapters.find(item => renderer.includes(item.name.toLowerCase())) ??
      (adapters.length === 1 ? adapters[0] : undefined);
    const vram = adapter?.dedicatedBytes || 0;
    const desktopVram = vram >= 1024 * mib ? vram : 0;
    let tier = "low";
    if (graphics.available && totalBytes >= 12 * 1024 * mib && logicalCores >= 4 &&
        (!desktopVram || desktopVram > 2 * 1024 * mib)) tier = "medium";
    if (tier === "medium" && totalBytes >= 24 * 1024 * mib && logicalCores >= 8 &&
        desktopVram >= 4 * 1024 * mib) tier = "high";
    const requested = profiles[override] ? override : tier;
    const ratio = availableBytes / totalBytes;
    const critical = availableBytes < 768 * mib || ratio < .08;
    const pressure = critical ? 2 : availableBytes < 1536 * mib || ratio < .15 ? 1 : 0;
    // What finished MPR volumes can take and still leave memory for Windows and other programs.
    const spare = (availableBytes - Math.max(1024 * mib, totalBytes * .1)) / Math.max(viewers, 1);
    // Recover only after three consecutive healthy samples, to avoid resizing under fluctuating load.
    const healthy = pressure ? 0 : (previous?.healthy ?? 0) + 1;
    const effectivePressure = pressure || (healthy < 3 ? previous?.pressure ?? 0 : 0);
    tier = levels[Math.max(0, levels.indexOf(requested) - effectivePressure)];
    const profile = profiles[tier];
    const availableBudget = Math.floor(availableBytes / Math.max(viewers, 1) / (128 * mib)) * 32;
    const ram = Math.min(profile.ramMiB, Math.max(64, availableBudget)) * mib;
    // The reformat volume holds original pixels. Its limit is independent of the
    // cache tier when the machine has enough memory for a full-size volume.
    const availablePerViewer = availableBytes / Math.max(viewers, 1);
    // A small volume still fits on a nearly full PC, and is far smoother than decoding every
    // slice while scrolling. Leave 384 MiB free and take at most 512 MiB in that case.
    const availableForVolume = Math.max(
      Math.min(availablePerViewer * .4, (availableBytes - 768 * mib) / Math.max(viewers, 1)),
      Math.min(512 * mib, (availableBytes - 384 * mib) / Math.max(viewers, 1)));
    // Windows can refuse allocations while RAM is still free, so keep 1 GiB of commit in reserve.
    const commitForVolume = commitAvailableBytes == null ? Infinity
      : (commitAvailableBytes - 1024 * mib) / Math.max(viewers, 1);
    const mpr = Math.max(0, Math.min(1280 * mib, availableForVolume - ram / 4, commitForVolume));
    const gpu = graphics.available ? Math.min(profile.gpuMiB * mib,
      desktopVram ? Math.floor(desktopVram / Math.max(viewers, 1) / 8) : profile.gpuMiB * mib) : 0;
    // Stronger PCs read a series in more parts at once and prepare the whole list. The setting asks for the same on a
    // slower one, which then still holds back as soon as memory is short.
    const prepareAll = tier !== "low" || (fasterMpr && !effectivePressure);
    const retained = prepareAll ? Math.max(profile.retained, profiles.medium.retained) : profile.retained;
    const readers = effectivePressure ? 1
      : Math.max(1, Math.min(3, fasterMpr ? logicalCores : Math.floor(logicalCores / 4)));
    return { ...profile, retained, prepareAll, readers, requested, tier, pressure: effectivePressure, healthy, ram, mpr, gpu, adapter, logicalCores, spare };
  }

  return { probeGraphics, choose };
})();
