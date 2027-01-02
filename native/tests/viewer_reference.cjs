// Runs the current viewer's own reformatting and window code on a made-up volume, for match_viewer.rs.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const folder = process.argv[2];
const root = path.join(__dirname, "..", "..");
const { cols, rows, depth, spacing, axes, dz, slices, cuts, slabs, obliques, windows } =
  JSON.parse(fs.readFileSync(path.join(folder, "input.json"), "utf8"));
const context = vm.createContext({ Math, Int16Array, Uint16Array, Uint8Array, Int8Array, Int32Array, Float32Array,
  Float64Array, Array, Map, Promise, performance, setTimeout, dicomValue: () => "", isGrayscaleImage: () => true });
vm.runInContext(fs.readFileSync(path.join(root, "viewer", "mpr.js"), "utf8"), context);
let min = Infinity, max = -Infinity;
const source = slices.map(({ file, signed, slope, intercept }) => {
  const bytes = fs.readFileSync(path.join(folder, file));
  const pixels = new (signed ? Int16Array : Uint16Array)(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  for (const value of pixels) {
    min = Math.min(min, value * slope + intercept);
    max = Math.max(max, value * slope + intercept);
  }
  return { pixels, slope, intercept };
});
const volume = { slices: source, depth, min, max, complete: true, reformats: new Map(),
  geometry: { cols, rows, spacing, axes, dz }, reference: { windowCenter: 40, windowWidth: 400, invert: false } };
function save(name, image) {
  const pixels = image.getPixelData();
  const values = Float32Array.from(pixels, value => value * image.slope + image.intercept);
  fs.writeFileSync(path.join(folder, name), Buffer.from(values.buffer));
  return { cols: image.width, rows: image.height, spacing: [image.rowPixelSpacing, image.columnPixelSpacing], quantum: image.slope };
}
const planes = ["axial", "coronal", "sagittal"];
const result = { cuts: [], slabs: [], obliques: [], luts: [], outside: min };
cuts.forEach(([plane, position], i) => result.cuts.push(save(`cut${i}`, context.mprImage(volume, planes[plane], position))));
slabs.forEach(([plane, position, mode, thickness], i) =>
  result.slabs.push(save(`slab${i}`, context.mprSlabImage(volume, planes[plane], position, mode, thickness))));
obliques.forEach(({ point, turns, plane, mode, thickness }, i) => {
  const frame = context.makeObliqueMpr(volume, { x: point[0], y: point[1], z: point[2] });
  for (const { axis, angle } of turns) {
    for (const view of Object.values(frame.views)) {
      for (const key of ["h", "v", "n"]) view[key] = context.rotateMprVector(view[key], axis, angle);
    }
  }
  result.obliques.push(save(`oblique${i}`, context.obliqueMprImage(volume, frame, planes[plane], 1, false, mode, thickness)));
});

// Cornerstone builds the table that gray levels come from.
const page = { addEventListener() {}, performance, requestAnimationFrame() {}, document: { createElement: () => ({ getContext() {} }) } };
Object.assign(page, { window: page, self: page, globalThis: page, Uint8ClampedArray, Uint8Array, console });
vm.createContext(page);
vm.runInContext(fs.readFileSync(path.join(root, "vendor", "core.js"), "utf8"), page);
const core = page.cornerstone;
windows.forEach(({ slope, intercept, low, high, center, width, invert, lut }) => {
  const image = { slope, intercept, minPixelValue: low, maxPixelValue: high };
  const table = core.generateLut(image, width, center, invert, undefined, lut && { firstValueMapped: lut.first, lut: lut.values });
  result.luts.push(Array.from(table).slice(low - Math.min(low, 0)));
});
fs.writeFileSync(path.join(folder, "output.json"), JSON.stringify(result));
