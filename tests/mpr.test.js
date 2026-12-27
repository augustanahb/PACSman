// Check MPR output against a plain per-voxel reference. Synthetic data only.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({ Math, Int16Array, Uint16Array, Uint8Array, Int32Array, Float32Array, Float64Array,
  Array, Map, performance, setTimeout, dicomValue: () => "", isGrayscaleImage: () => true });
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "mpr.js"), "utf8"), context);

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
  const image = context.obliqueMprImage(source, frame, "axial", 1, false, "slice", 0);
  const pixels = image.getPixelData();
  assert.ok(pixels.length > 0);
  const seen = new Set();
  const slice = source.slices[5];
  for (const value of slice.pixels) seen.add(Math.round((value * slice.slope + slice.intercept - source.min) / image.slope));
  const inside = [...pixels].filter(value => seen.has(value)).length;
  assert.ok(inside > pixels.length * 0.5, `${inside} of ${pixels.length}`);
});

test("drawing a rotated slab in steps gives the same pixels as drawing it at once", () => {
  const source = volume([1, 0, 0, 0, 1, 0]);
  const frame = context.makeObliqueMpr(source, { x: 11, y: 9, z: 5 });
  const view = frame.views.coronal, axis = [0.6, 0, 0.8];
  for (const key of ["h", "v", "n"]) view[key] = context.rotateMprVector(view[key], axis, 0.4);
  for (const mode of ["mip", "minip"]) {
    const whole = context.obliqueMprImage(source, frame, "coronal", 1, false, mode, 6).getPixelData();
    const draw = context.planObliqueMpr(source, frame, "coronal", 1, false, mode, 6);
    assert.ok(draw.steps > 1 && draw.cost > whole.length);
    for (let step = 0; step < draw.steps; step++) draw.run(step);
    assert.deepStrictEqual([...draw.image().getPixelData()], [...whole]);
  }
});
