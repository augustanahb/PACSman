"use strict";

// Rotated views are split across CPU cores. The volume is shared, not copied, which needs a
// cross-origin isolated page. Elsewhere, planSharedMpr draws on this thread only.
if (typeof document === "undefined") {
  importScripts("./mpr.js?v=average");
  let volume;
  onmessage = ({ data }) => {
    if (data.volume) volume = data.volume;
    const plan = planObliqueMpr(volume, data.frame, data.plane, data.revision, data.mode, data.thickness, data.output);
    for (let step; (step = Atomics.add(data.control, 0, 1)) < plan.steps;) {
      plan.run(step);
      Atomics.add(data.control, 1, 1);
    }
  };
}

const mprThreads = (() => {
  let workers = [], sent, idle;
  const limit = Math.min(3, (navigator.hardwareConcurrency || 2) - 1);

  // Idle workers would keep a closed series in memory.
  function release() {
    clearTimeout(idle);
    workers.forEach(worker => worker.terminate());
    workers = [];
    sent = undefined;
  }

  function post(volume, message) {
    if (!workers.length) {
      workers = Array.from({ length: limit }, () => new Worker("./viewer/mpr-threads.js?v=average"));
      for (const worker of workers) worker.onerror = release;
    }
    if (sent?.deref() !== volume) {
      const { depth, min, max, reference, geometry: { items, ...geometry } } = volume;
      const slices = volume.slices.map(({ pixels, slope, intercept }) => ({ pixels, slope, intercept }));
      message.volume = { slices, depth, min, max, reference, geometry };
      sent = new WeakRef(volume);
    }
    for (const worker of workers) worker.postMessage(message);
    clearTimeout(idle);
    idle = setTimeout(release, 5000);
  }

  // A plain slice has no slab thickness. Without the 0, the chip gets an invalid position for every pixel and draws
  // an empty image.
  function plan(volume, frame, plane, revision, moving, mode = "slice", thickness = 0) {
    const chip = typeof mprGpu === "undefined" ? undefined : mprGpu;
    const local = planObliqueMpr(volume, frame, plane, revision, mode, thickness);
    // The chip only draws while the view is moving. The image that stays on screen always comes from the processor.
    const drawn = moving ? chip?.plan(volume, local, mode, thickness) : undefined;
    if (drawn) return drawn;
    if (!globalThis.crossOriginIsolated || limit < 1 || !(local.output.buffer instanceof SharedArrayBuffer) ||
        !(volume.slices[0].pixels.buffer instanceof SharedArrayBuffer)) return local;
    const { steps, output } = local;
    // The frame keeps moving while a drawing waits its turn.
    const still = { pivot: [...frame.pivot], views: { [plane]: { ...frame.views[plane] } } };
    // Next step to claim, and steps finished.
    const control = new Int32Array(new SharedArrayBuffer(8));
    let started = false;
    function run() {
      if (!started) {
        started = true;
        post(volume, { frame: still, plane, revision, mode, thickness, output, control });
      }
      const step = Atomics.add(control, 0, 1);
      if (step >= steps) return;
      local.run(step);
      Atomics.add(control, 1, 1);
    }
    function image() {
      // Only steps already claimed by a worker can be left, a few milliseconds of work.
      const until = performance.now() + 100;
      while (Atomics.load(control, 1) < steps && performance.now() < until);
      if (Atomics.load(control, 1) < steps) for (let step = 0; step < steps; step++) local.run(step);
      return local.image();
    }
    return { ...local, run, image, stop: () => Atomics.store(control, 0, steps) };
  }
  return { plan, release };
})();
