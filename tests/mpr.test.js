// Check MPR output against a plain per-voxel reference. Synthetic data only.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({ Math, Int16Array, Uint16Array, Uint8Array, Int8Array, Int32Array, Float32Array, Float64Array,
  Array, Map, Promise, performance, setTimeout, dicomValue: (item, tag) => item?.[tag]?.Value?.[0] ?? "", seriesDicomWindow: () => undefined, isGrayscaleImage: () => true });
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "viewer", "mpr.js"), "utf8"), context);

const cols = 23, rows = 19, depth = 11;
function volume(axes) {
  let seed = 1;
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  const slices = Array.from({ length: depth }, (_, z) => ({
    pixels: Int16Array.from({ length: cols * rows }, () => Math.floor(random() * 4000) - 1000),
    slope: z % 3 ? 1 : 1.5, intercept: z % 2 ? 0 : -24
  }));
  return { slices, depth, min: -1600, max: 4500, reformats: new Map(),
    geometry: { cols, rows, spacing: [0.7, 0.8], axes, dz: 1.3 },
    reference: { windowCenter: 40, windowWidth: 400, invert: false } };
}

test("single-voxel slabs match the source voxels in all three planes", () => {
  for (const axes of [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, -1, 0]]) {
    const source = volume(axes);
    for (const plane of ["axial", "coronal", "sagittal"]) {
      const position = 4;
      const image = context.mprSlabImage(source, plane, position, "mip", 0.01);
      const pixels = image.getPixelData();
      const slope = image.slope, width = image.width;
      for (let row = 0; row < image.height; row++) {
        for (let col = 0; col < width; col++) {
          const z = plane === "axial" ? position : depth - 1 - row;
          const x = plane === "axial" ? col : plane === "coronal" ? (axes[0] < 0 ? cols - 1 - col : col) : position;
          const y = plane === "axial" ? row : plane === "coronal" ? position : (axes[4] < 0 ? rows - 1 - col : col);
          const slice = source.slices[z];
          const expected = Math.round((slice.pixels[y * cols + x] * slice.slope + slice.intercept - source.min) / slope);
          assert.strictEqual(pixels[row * width + col], expected, `${plane} ${row},${col}`);
        }
      }
    }
  }
});

test("maximum, minimum and average slabs are ordered", () => {
  for (const plane of ["axial", "coronal", "sagittal"]) {
    const source = volume([1, 0, 0, 0, 1, 0]);
    const [low, mean, high] = ["minip", "slice", "mip"].map(mode => {
      source.reformats.clear();
      return context.mprSlabImage(source, plane, 5, mode, 6).getPixelData();
    });
    assert.ok(low.every((value, i) => value <= mean[i] && mean[i] <= high[i]), plane);
    assert.ok(low.some((value, i) => value < high[i]), plane);
  }
});

test("an unrotated oblique plane through a slice returns that slice", () => {
  const source = volume([1, 0, 0, 0, 1, 0]);
  const frame = context.makeObliqueMpr(source, { x: (cols - 1) / 2, y: (rows - 1) / 2, z: 5 });
  const image = context.obliqueMprImage(source, frame, "axial", 1, "slice", 0);
  const pixels = image.getPixelData();
  assert.ok(pixels.length > 0);
  const seen = new Set();
  const slice = source.slices[5];
  for (const value of slice.pixels) seen.add(Math.round((value * slice.slope + slice.intercept - source.min) / image.slope));
  const inside = [...pixels].filter(value => seen.has(value)).length;
  assert.ok(inside > pixels.length * 0.5, `${inside} of ${pixels.length}`);
});

test("rotated MIP, MinIP, averages and slices match a plain per-voxel projection", () => {
  for (const axes of [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, -1, 0]]) {
    const source = volume(axes);
    for (const [axis, angle] of [[[0.6, 0, 0.8], 0], [[0.6, 0, 0.8], 0.4], [[0, 1, 0], -1.1], [[0.48, 0.6, 0.64], 2.3]]) {
      const frame = context.makeObliqueMpr(source, { x: 11, y: 9, z: 5 });
      for (const plane of ["axial", "coronal", "sagittal"]) {
        const view = frame.views[plane];
        for (const key of ["h", "v", "n"]) view[key] = context.rotateMprVector(view[key], axis, angle);
        const spacing = [0.8, 0.7, 1.3], limits = [cols - 1, rows - 1, depth - 1];
        const count = Math.round(6 * Math.hypot(...view.n.map((value, i) => value / spacing[i])));
        for (const mode of ["plain", "slice", "mip", "minip"]) {
          const image = context.obliqueMprImage(source, frame, plane, 1, mode === "plain" ? "slice" : mode, mode === "plain" ? 0 : 6);
          const pixels = image.getPixelData();
          let checked = 0;
          for (let row = 0; row < image.height; row++) {
            for (let col = 0; col < image.width; col++) {
              const values = [];
              let nearEdge = false;
              for (let s = 0; s < (mode === "plain" ? 1 : count); s++) {
                const along = mode === "plain" ? 0 : (s - (count - 1) / 2) * 6 / count;
                const at = frame.pivot.map((value, i) => (value + view.h[i] * (col - view.x) * view.sx +
                  view.v[i] * (row - view.y) * view.sy + view.n[i] * along) / spacing[i]);
                // Rounding decides whether a point exactly on the surface counts.
                nearEdge ||= at.some((value, i) => Math.abs(value) < 1e-9 || Math.abs(value - limits[i]) < 1e-9);
                if (at.some((value, i) => value < 0 || value > limits[i])) continue;
                const base = at.map(Math.floor);
                let sum = 0;
                for (let corner = 0; corner < 8; corner++) {
                  const near = base.map((value, i) => value + (corner >> i & 1));
                  const weight = near.reduce((w, value, i) => w * (1 - Math.abs(at[i] - value)), 1);
                  if (weight <= 0) continue;
                  const slice = source.slices[near[2]];
                  sum += weight * (slice.pixels[near[1] * cols + near[0]] * slice.slope + slice.intercept);
                }
                values.push(sum);
              }
              if (nearEdge) continue;
              const value = mode === "minip" ? Math.min(...values) : mode === "slice" ? values.reduce((a, b) => a + b, 0) / values.length
                : Math.max(...values);
              const expected = values.length ? Math.round((value - source.min) / image.slope) : 0;
              const shown = pixels[row * image.width + col];
              assert.ok(Math.abs(shown - expected) <= 1, `${mode} ${plane} ${angle} ${row},${col}: ${shown} vs ${expected}`);
              if (values.length) checked++;
            }
          }
          assert.ok(checked > 20, `${mode} ${plane} ${angle}: ${checked}`);
        }
      }
    }
  }
});

test("coronal and sagittal cuts match the source voxels", () => {
  for (const axes of [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, -1, 0]]) {
    const source = { ...volume(axes), complete: true };
    for (const plane of ["coronal", "sagittal"]) {
      const image = context.mprImage(source, plane, 7);
      const pixels = image.getPixelData();
      for (let row = 0; row < depth; row++) {
        for (let col = 0; col < image.width; col++) {
          const x = plane === "coronal" ? (axes[0] < 0 ? cols - 1 - col : col) : 7;
          const y = plane === "coronal" ? 7 : (axes[4] < 0 ? rows - 1 - col : col);
          const slice = source.slices[depth - 1 - row];
          const expected = slice.pixels[y * cols + x] * slice.slope + slice.intercept;
          const shown = pixels[row * image.width + col] * image.slope + image.intercept;
          assert.ok(Math.abs(shown - expected) <= image.slope, `${plane} ${row},${col}: ${shown} vs ${expected}`);
        }
      }
    }
  }
});

test("a 1 mm finding keeps its full contrast in a rotated view, also while it moves", () => {
  const size = 256, slices = Array.from({ length: 40 }, () => ({ pixels: new Int16Array(size * size).fill(40), slope: 1, intercept: 0 }));
  const source = { slices, depth: 40, min: 40, max: 340, reformats: new Map(), reference: { windowCenter: 190, windowWidth: 300, invert: false },
    geometry: { rows: size, cols: size, spacing: [1, 1], axes: [1, 0, 0, 0, 1, 0], dz: 1 } };
  const threads = vm.createContext({ performance, setTimeout, clearTimeout, crossOriginIsolated: false, navigator: {}, document: {} });
  for (const file of ["mpr.js", "mpr-threads.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "viewer", file), "utf8") +
      "\nthis.threads = typeof mprThreads === 'object' && mprThreads;", threads);
  }
  // A faint and a dense finding.
  for (const [x, y, z, density] of [[60, 71, 12, 100], [131, 90, 20, 340], [177, 154, 31, 100], [98, 201, 25, 340]]) {
    slices[z].pixels[y * size + x] = density;
    const frame = context.makeObliqueMpr(source, { x, y, z });
    const view = frame.views.axial;
    for (const key of ["h", "v", "n"]) view[key] = context.rotateMprVector(context.rotateMprVector(view[key], [1, 0, 0], .35), [0, 0, 1], .26);
    for (const moving of [false, true]) for (const [mode, slab] of [["slice", 0], ["mip", 5]]) {
      const plan = threads.threads.plan(source, frame, "axial", 1, moving, mode, slab);
      for (let step = 0; step < plan.steps; step++) plan.run(step);
      const image = plan.image();
      assert.strictEqual(image.width * image.height, size * size);
      const shown = image.getPixelData()[y * size + x] * image.slope + image.intercept;
      assert.ok(Math.abs(shown - density) < .1, `${mode} moving ${moving}: ${shown} instead of ${density}`);
    }
  }
});

test("a rotated view is complete even when its worker threads never answer", () => {
  let posted = 0, stopped = 0;
  class Worker { postMessage() { posted++; } terminate() { stopped++; } }
  const shared = vm.createContext({ performance, setTimeout, clearTimeout, Worker, crossOriginIsolated: true, document: {},
    navigator: { hardwareConcurrency: 8 } });
  for (const file of ["mpr.js", "mpr-threads.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "viewer", file), "utf8") + "\nthis.threads = globalThis.document && (typeof mprThreads === 'object' && mprThreads);", shared);
  }
  const source = volume([1, 0, 0, 0, 1, 0]);
  const frame = context.makeObliqueMpr(source, { x: 11, y: 9, z: 5 });
  const expected = context.obliqueMprImage(source, frame, "coronal", 1, "mip", 6).getPixelData();
  source.slices = source.slices.map(slice => {
    const pixels = shared.mprArray(vm.runInContext("Int16Array", shared), slice.pixels.length);
    pixels.set(slice.pixels);
    return { ...slice, pixels };
  });
  const plan = shared.threads.plan(source, frame, "coronal", 1, false, "mip", 6);
  for (let step = 0; step < plan.steps; step++) plan.run(step);
  assert.deepStrictEqual([...plan.image().getPixelData()], [...expected]);
  assert.strictEqual(posted, 3);

  // A thread that claims a step and then dies must not leave a gap.
  const broken = shared.threads.plan(source, frame, "coronal", 1, false, "mip", 6);
  Worker.prototype.postMessage = ({ control }) => Atomics.add(control, 0, 1);
  for (let step = 0; step < broken.steps; step++) broken.run(step);
  assert.deepStrictEqual([...broken.image().getPixelData()], [...expected]);
  shared.threads.release();
  assert.strictEqual(stopped, 3);
});

test("the processor draws a rotated view when the graphics chip is not ready, not suitable, or fails", async () => {
  let failing = false, reads = 0, lost = 0;
  const numbers = [];
  // A stand-in for WebGL that fills each image with 7.
  const gl = new Proxy({}, { get: (_, name) => ({
    getError: () => failing ? 1 : undefined, isContextLost: () => false, getParameter: () => 2048, getProgramParameter: () => true,
    getExtension: () => ({ loseContext: () => lost++ }), canvas: { removeEventListener() {} },
    uniform1f: (_, value) => numbers.push(value), uniform3fv: (_, value) => numbers.push(...value),
    readPixels: (...args) => { reads++; args.at(-1).fill(7); },
  })[name] ?? (/^[A-Z]/.test(name) ? undefined : () => ({})) });
  const shared = vm.createContext({ performance, setTimeout, clearTimeout, crossOriginIsolated: false, navigator: { hardwareConcurrency: 8 },
    document: { createElement: () => ({ addEventListener() {}, getContext: () => gl }) } });
  for (const file of ["mpr.js", "mpr-gpu.js", "mpr-threads.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "viewer", file), "utf8") +
      "\nthis.chip = typeof mprGpu === 'object' && mprGpu; this.threads = typeof mprThreads === 'object' && mprThreads;", shared);
  }
  const Pixels = vm.runInContext("Int16Array", shared);
  const source = volume([1, 0, 0, 0, 1, 0]);
  source.complete = true;
  source.slices = source.slices.map(({ pixels }) => ({ pixels: Pixels.from(pixels), slope: 1, intercept: 0 }));
  const frame = context.makeObliqueMpr(source, { x: 11, y: 9, z: 5 });
  const expected = [...context.obliqueMprImage(source, frame, "coronal", 1, "mip", 6).getPixelData()];
  const draw = (from, preview = true) => {
    const plan = shared.threads.plan(from, frame, "coronal", 1, preview, "mip", 6);
    for (let step = 0; step < plan.steps; step++) plan.run(step);
    return [...plan.image().getPixelData()];
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));

  assert.deepStrictEqual(draw(source), expected, "no memory for the chip");
  await settle();
  assert.strictEqual(shared.chip.ready, false);
  shared.chip.setLimit(1e9);
  assert.deepStrictEqual(draw(source), expected, "still copying the series");
  await settle();
  assert.strictEqual(shared.chip.ready, true);
  assert.ok(draw(source).every(value => value === 7));
  assert.strictEqual(reads, 1);
  assert.deepStrictEqual(draw(source, false), expected, "a still image never comes from the chip");
  assert.strictEqual(reads, 1);
  // The viewer passes no thickness for a plain slice. An invalid number here makes the moving image black.
  numbers.length = 0;
  shared.threads.plan(source, frame, "coronal", 1, true, "slice", undefined).run(0);
  assert.strictEqual(reads, 2);
  assert.ok(numbers.length > 0 && numbers.every(Number.isFinite), String(numbers));
  // One scale for the whole volume is a condition for the chip.
  const mixed = { ...source, slices: source.slices.map((slice, z) => ({ ...slice, slope: z % 2 ? 1 : 1.5 })) };
  assert.deepStrictEqual(draw(mixed), [...context.obliqueMprImage(mixed, frame, "coronal", 1, "mip", 6).getPixelData()]);
  assert.strictEqual(reads, 2);
  failing = true;
  assert.deepStrictEqual(draw(source), expected, "the chip failed");
  assert.strictEqual(shared.chip.ready, false);
  assert.ok(lost > 0);
  assert.deepStrictEqual(draw(source), expected, "and is not tried again");
  assert.strictEqual(reads, 3);
});

test("the first and last slices of a rotated layout are drawn at any slice spacing", () => {
  const cols = 6, rows = 5, axis = [0, 0, 1];
  let overshoots = 0;
  for (const dz of [0.6, 0.625, 0.7, 1, 1.25, 3]) {
    for (let depth = 50; depth < 130; depth++) {
      if ((depth - 1) * dz / dz > depth - 1) overshoots++;
      const slices = Array.from({ length: depth }, (_, z) => ({ pixels: new Int16Array(cols * rows).fill(z + 1), slope: 1, intercept: 0 }));
      const source = { slices, depth, min: 0, max: depth, reference: {}, geometry: { cols, rows, spacing: [1, 1], axes: [1, 0, 0, 0, 1, 0], dz } };
      for (const z of [0, depth - 1]) {
        const frame = context.makeObliqueMpr(source, { x: 2, y: 2, z });
        for (const plane of ["coronal", "sagittal"]) {
          for (const key of ["h", "v", "n"]) frame.views[plane][key] = context.rotateMprVector(frame.views[plane][key], axis, 0.3);
        }
        const image = context.obliqueMprImage(source, frame, "axial", 1);
        const expected = Math.round((z + 1) / image.slope);
        assert.ok(image.getPixelData().every(value => value === expected), `spacing ${dz}, slice ${z + 1} of ${depth}`);
        // The coronal image's row through the crosshair is that same slice.
        const coronal = context.obliqueMprImage(source, frame, "coronal", 1);
        assert.strictEqual(coronal.getPixelData()[(depth - 1 - z) * cols + 2], expected);
      }
    }
  }
  assert.ok(overshoots > 0);
});

test("drawing a rotated slab in steps gives the same pixels as drawing it at once", () => {
  const source = volume([1, 0, 0, 0, 1, 0]);
  const frame = context.makeObliqueMpr(source, { x: 11, y: 9, z: 5 });
  const view = frame.views.coronal, axis = [0.6, 0, 0.8];
  for (const key of ["h", "v", "n"]) view[key] = context.rotateMprVector(view[key], axis, 0.4);
  for (const mode of ["mip", "minip", "slice"]) {
    const whole = context.obliqueMprImage(source, frame, "coronal", 1, mode, 6).getPixelData();
    const draw = context.planObliqueMpr(source, frame, "coronal", 1, mode, 6);
    assert.ok(draw.steps > 1 && draw.cost > whole.length);
    for (let step = 0; step < draw.steps; step++) draw.run(step);
    assert.deepStrictEqual([...draw.image().getPixelData()], [...whole]);
  }
});

test("cuts read on demand match the source voxels", async () => {
  for (const axes of [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, -1, 0]]) {
    const source = volume(axes);
    // Decoders can return a different sample type for each slice.
    source.slices[2].pixels = Uint16Array.from({ length: cols * rows }, (_, i) => 60000 + i);
    source.slices[3].pixels = Uint8Array.from({ length: cols * rows }, (_, i) => i % 256);
    const planes = [{ plane: "coronal", index: 6 }, { plane: "sagittal", index: 9 }, { plane: "coronal", index: 0 }];
    let released = 0;
    const load = z => ({
      promise: Promise.resolve({ ...source.slices[z], getPixelData: () => source.slices[z].pixels }),
      decache: () => released++,
    });
    const geometry = { ...source.geometry, items: source.slices.map(() => ({})) };
    for (const concurrency of [1, 4]) {
      released = 0;
      const cuts = await context.readComparisonCuts(load, geometry, source.slices.map((_, z) => z), planes,
        () => true, () => {}, concurrency);
      assert.strictEqual(released, depth);
      for (const { plane, index, image } of cuts) {
        const pixels = image.getPixelData();
        assert.strictEqual(image.sizeInBytes, image.width * depth * 2);
        for (let row = 0; row < depth; row++) {
          for (let col = 0; col < image.width; col++) {
            const x = plane === "coronal" ? (axes[0] < 0 ? cols - 1 - col : col) : index;
            const y = plane === "coronal" ? index : (axes[4] < 0 ? rows - 1 - col : col);
            const slice = source.slices[depth - 1 - row];
            const expected = slice.pixels[y * cols + x] * slice.slope + slice.intercept;
            const shown = pixels[row * image.width + col] * image.slope + image.intercept;
            assert.ok(Math.abs(shown - expected) <= image.slope, `${plane} ${row},${col}: ${shown} vs ${expected}`);
          }
        }
      }
    }
  }
});

test("slices kept while a study arrives give the same volume without loading them again", async () => {
  const source = volume([1, 0, 0, 0, 1, 0]);
  const items = source.slices.map((_, z) => ({ z, "00280010": { Value: [rows] }, "00280011": { Value: [cols] } }));
  const image = z => {
    const { pixels, slope, intercept } = source.slices[z];
    return { slope, intercept, minPixelValue: Math.min(...pixels), maxPixelValue: Math.max(...pixels), windowCenter: 40,
      windowWidth: 400, invert: false, getPixelData: () => pixels };
  };
  const build = async kept => {
    const loads = [];
    const built = await context.readMprVolume(z => (loads.push(z), { promise: Promise.resolve(image(z)) }),
      { ...source.geometry, items }, items.map(({ z }) => z), () => true, () => {}, undefined, 2, undefined, kept);
    return { built, loads };
  };
  const plain = await build();
  assert.strictEqual(plain.loads.length, depth);
  const some = new Map(items.filter(({ z }) => z % 3).map(item => [item, context.keepMprSlice(image(item.z), item)]));
  const reused = await build(item => some.get(item));
  assert.deepStrictEqual(reused.loads.sort((a, b) => a - b), items.map(({ z }) => z).filter(z => z % 3 === 0));
  assert.deepStrictEqual([reused.built.min, reused.built.max], [plain.built.min, plain.built.max]);
  for (let z = 0; z < depth; z++) {
    assert.deepStrictEqual([...reused.built.slices[z].pixels], [...source.slices[z].pixels]);
    assert.strictEqual(reused.built.slices[z].slope, plain.built.slices[z].slope);
  }
  // A colour image or an unexpected size is not kept.
  assert.strictEqual(context.keepMprSlice({ ...image(0), color: true }, items[0]), undefined);
  assert.strictEqual(context.keepMprSlice(image(0), { "00280010": { Value: [rows + 1] }, "00280011": { Value: [cols] } }), undefined);
});

test("a cancelled on-demand read returns nothing and stops loading", async () => {
  const source = volume([1, 0, 0, 0, 1, 0]);
  let loads = 0;
  const load = z => (loads++, { promise: Promise.resolve({ ...source.slices[z], getPixelData: () => source.slices[z].pixels }) });
  const cuts = await context.readComparisonCuts(load, { ...source.geometry, items: source.slices.map(() => ({})) },
    source.slices.map((_, z) => z), [{ plane: "coronal", index: 1 }], () => loads < 4, () => {}, 2);
  assert.strictEqual(cuts, null);
  assert.strictEqual(loads, 4);
});

test("on-demand passes stay inside their memory budget and lead the scroll direction", () => {
  const view = (plane, position, direction) => ({ plane, position, direction, length: 512, cutBytes: 1000 });
  const indices = (cuts, plane) => [...cuts].filter(cut => cut.plane === plane).map(cut => cut.index);
  const first = context.planMprCuts([view("coronal", 256, 0), view("sagittal", 0, 0)], new Map(), 40000);
  assert.strictEqual(first.length, 40);
  assert.ok(indices(first, "coronal").includes(256) && indices(first, "sagittal").includes(0));

  const cached = new Map(first.map(({ plane, index }) => [plane + ":" + index, true]));
  assert.strictEqual(context.planMprCuts([view("coronal", 256, 1), view("sagittal", 0, 0)], cached, 40000).length, 0);
  const last = Math.max(...indices(first, "coronal"));
  const ahead = context.planMprCuts([view("coronal", last - 1, 1), view("sagittal", 0, 0)], cached, 40000);
  assert.deepStrictEqual(indices(ahead, "coronal"), Array.from({ length: 20 }, (_, i) => last + 1 + i));

  // A plane that is missing on screen is read before any look-ahead.
  const jump = context.planMprCuts([view("coronal", last - 1, 1), view("sagittal", 400, -1)], cached, 40000);
  assert.deepStrictEqual(indices(jump, "coronal"), []);
  assert.ok(Math.min(...indices(jump, "sagittal")) < 390 && indices(jump, "sagittal").includes(400));
});

test("a thin series still fits in memory on a nearly full 8 GB PC", () => {
  const mib = 1024 ** 2;
  const performanceContext = vm.createContext({ Math });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "viewer", "viewer-performance.js"), "utf8") +
    "\nthis.choose = viewerPerformance.choose;", performanceContext);
  const budget = (availableMiB, viewers = 1, commitAvailableBytes = null) => performanceContext.choose(
    { totalBytes: 7975 * mib, availableBytes: availableMiB * mib, commitAvailableBytes, logicalCores: 8, viewers, adapters: [] },
    { available: true, renderer: "" }, "auto").mpr;
  const thinSeries = 359 * 512 * 512 * 2;
  assert.ok(budget(740) > thinSeries);
  assert.strictEqual(budget(380), 0);
  assert.ok(budget(850, 1, 1843 * mib) > thinSeries);
  assert.strictEqual(budget(850, 1, 1000 * mib), 0);
  for (let available = 400; available < 6000; available += 50) {
    assert.ok(budget(available) <= (available - 384) * mib, String(available));
    assert.ok(budget(available, 2) * 2 <= (available - 384) * mib, String(available));
  }
});

test("only PCs with memory to spare keep many MPR series ready", () => {
  const gib = 1024 ** 3;
  const performanceContext = vm.createContext({ Math });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "viewer", "viewer-performance.js"), "utf8") +
    "\nthis.choose = viewerPerformance.choose;", performanceContext);
  const retained = (total, available, adapters = []) => performanceContext.choose(
    { totalBytes: total * gib, availableBytes: available * gib, commitAvailableBytes: null, logicalCores: 12, viewers: 1, adapters },
    { available: true, renderer: "" }, "auto").retained;
  const card = [{ name: "Card", dedicatedBytes: 16 * gib }];
  assert.strictEqual(retained(32, 20, card), 16);
  assert.strictEqual(retained(16, 9), 8);
  assert.strictEqual(retained(8, 5), 4);
  assert.strictEqual(retained(32, 1, card), 4, "memory is short");

  const slow = (available, fasterMpr, logicalCores = 4) => {
    const { retained, prepareAll, readers } = performanceContext.choose({ totalBytes: 8 * gib, availableBytes: available * gib,
      commitAvailableBytes: null, logicalCores, viewers: 1, adapters: [] }, { available: true, renderer: "" }, "auto", undefined, fasterMpr);
    return [retained, prepareAll, readers];
  };
  assert.deepStrictEqual(slow(4, false), [4, false, 1]);
  assert.deepStrictEqual(slow(4, true), [8, true, 3], "the Faster MPR setting");
  assert.deepStrictEqual(slow(4, true, 2), [8, true, 2]);
  assert.deepStrictEqual(slow(1, true), [4, false, 1], "the setting gives way when memory is short");
});

test("a series opens at the level of the image it replaces", () => {
  const stack = (levels, { frame = "1.2", axes = [1, 0, 0, 0, 1, 0], x = 0 } = {}) => levels.map(z => ({
    "00200052": { Value: [frame] }, "00200037": { Value: axes }, "00200032": { Value: [x, 0, z] },
    "00280010": { Value: [101] }, "00280011": { Value: [101] }, "00280030": { Value: [1, 1] } }));
  const range = (count, step, start = 0) => Array.from({ length: count }, (_, i) => start + i * step);
  const [from] = stack([50]);
  const match = (items, source = from) => context.matchingSliceIndex(items, source);
  assert.strictEqual(match(stack(range(100, 1))), 50);
  assert.strictEqual(match(stack(range(30, 5), { x: -40 })), 10);
  assert.strictEqual(match(stack(range(100, 1).reverse())), 49);
  // Repeated levels, as in diffusion or dynamic MR, use the first one.
  assert.strictEqual(match(stack([40, 40, 50, 50, 60, 60])), 2);
  // A 3 degree tilt about x moves the middle of the image by 50 * sin(3), not its corner.
  const tilt = 3 * Math.PI / 180;
  assert.strictEqual(match(stack(range(100, 1), { axes: [1, 0, 0, 0, Math.cos(tilt), Math.sin(tilt)] })), 47);
  assert.strictEqual(match(stack(range(20, 5, 200))), undefined, "outside the stack");
  assert.strictEqual(match(stack(range(100, 1), { frame: "9.9" })), undefined, "other frame of reference");
  assert.strictEqual(match(stack(range(100, 1), { axes: [1, 0, 0, 0, 0, -1] })), undefined, "other orientation");
  assert.strictEqual(match(stack(range(100, 1), { frame: "" }), stack([50], { frame: "" })[0]), undefined, "no frame");
  assert.strictEqual(context.matchingSliceIndex(stack(range(100, 1)), undefined), undefined, "nothing on screen yet");
});

// The GitHub check runs this file, so the slice reader's tests run with it.
require("./slice-reader.test.js");

test("a plane keeps its position while the crosshair moves inside it or the other planes rotate", () => {
  vm.runInContext("this.dot = mprDot; this.cross = mprCross", context);
  const { dot, cross } = context;
  const move = (frame, delta) => {
    frame.pivot = frame.pivot.map((value, i) => value + delta[i]);
    for (const view of Object.values(frame.views)) {
      view.x += dot(delta, view.h) / view.sx;
      view.y += dot(delta, view.v) / view.sy;
    }
  };
  for (const axes of [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, -1, 0]]) {
    const source = volume(axes);
    const frame = context.makeObliqueMpr(source, { x: 9, y: 8, z: 5 });
    const slice = plane => context.unrotatedMprSlice(source, frame, plane);
    assert.deepStrictEqual(["axial", "coronal", "sagittal"].map(slice), [5, 8, 9]);

    // Rotate inside the axial view.
    const axis = cross(frame.views.axial.h, frame.views.axial.v);
    for (const plane of ["coronal", "sagittal"]) {
      for (const key of ["h", "v", "n"]) frame.views[plane][key] = context.rotateMprVector(frame.views[plane][key], axis, .4);
    }
    assert.strictEqual(slice("axial"), 5);
    assert.strictEqual(slice("coronal"), undefined);

    const coronal = context.mprPlanePosition(frame, "coronal");
    const along = frame.views.coronal.h;
    for (let i = 0; i < 500; i++) move(frame, along.map(value => value * (i % 2 ? -1.1 : 1.3) / 10));
    assert.ok(context.sameMprPlane(coronal, context.mprPlanePosition(frame, "coronal")));
    assert.strictEqual(slice("axial"), 5);

    // Less than a slice away is already another plane.
    move(frame, frame.views.coronal.n.map(value => value * .05));
    assert.ok(!context.sameMprPlane(coronal, context.mprPlanePosition(frame, "coronal")));
    move(frame, [0, 0, .1]);
    assert.strictEqual(slice("axial"), undefined);
    move(frame, [0, 0, 1.2]);
    assert.strictEqual(slice("axial"), 6);
  }
});
