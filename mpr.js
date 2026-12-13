"use strict";

function dicomWindow(item) {
  const center = Number.parseFloat(dicomValue(item, "00281050"));
  const width = Number.parseFloat(dicomValue(item, "00281051"));
  if (Number.isFinite(center) && Number.isFinite(width) && width > 0) {
    return { windowCenter: center, windowWidth: width };
  }
}

function seriesDicomWindow(items) {
  if (dicomValue(items[0], "00080060") !== "CT") return;
  const candidates = new Map();
  let best;
  for (const item of items) {
    if (missingCtRescale(item)) continue;
    const voi = dicomWindow(item);
    if (!voi) continue;
    const key = voi.windowCenter + "/" + voi.windowWidth;
    const candidate = candidates.get(key) ?? { voi, count: 0 };
    candidate.count++;
    candidates.set(key, candidate);
    if (!best || candidate.count > best.count) best = candidate;
  }
  return best?.voi;
}

function applyCtRescale(image, item) {
  if (image.modalityLUT || dicomValue(item, "00080016") !== "1.2.840.10008.5.1.4.1.1.2") return image;
  const slope = Number.parseFloat(image.data?.string("x00281053") ?? dicomValue(item, "00281053"));
  const intercept = Number.parseFloat(image.data?.string("x00281052") ?? dicomValue(item, "00281052"));
  if (!Number.isFinite(slope) || !slope || !Number.isFinite(intercept) ||
      (image.slope === slope && image.intercept === intercept)) return image;
  return { ...image, slope, intercept, cachedLut: undefined };
}

function missingCtRescale(item) {
  return dicomValue(item, "00080016") === "1.2.840.10008.5.1.4.1.1.2" &&
    (!Number.isFinite(Number.parseFloat(dicomValue(item, "00281052"))) ||
     !Number.isFinite(Number.parseFloat(dicomValue(item, "00281053"))) ||
     Number(dicomValue(item, "00281053")) === 0);
}

// The reformatter uses patient-space geometry for regular orthogonal axial stacks.
function axialGeometry(items) {
  if (items.length < 3 || !items.every(isGrayscaleImage)) return null;
  const value = dicomValue;
  const numbers = (item, tag) => (item[tag]?.Value || []).map(Number);
  const first = items[0];
  const rows = Number(value(first, "00280010"));
  const cols = Number(value(first, "00280011"));
  const spacing = numbers(first, "00280030");
  const axes = numbers(first, "00200037");
  const close = (a, b, tolerance = .001) => Math.abs(a - b) <= tolerance;
  const matching = (a, b) => a.length === b.length && a.every((v, i) => close(v, b[i]));
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 ||
      spacing.length !== 2 || !spacing.every(v => Number.isFinite(v) && v > 0) ||
      axes.length !== 6 || !matching(axes, [Math.sign(axes[0]), 0, 0, 0, Math.sign(axes[4]), 0]) ||
      !axes[0] || !axes[4] ||
      !items.every(item => Number(value(item, "00280010")) === rows && Number(value(item, "00280011")) === cols &&
        matching(numbers(item, "00280030"), spacing) && matching(numbers(item, "00200037"), axes))) return null;
  const slices = items.map(item => ({ item, pos: numbers(item, "00200032") }));
  if (!slices.every(slice => slice.pos.length === 3 && slice.pos.every(Number.isFinite))) return null;
  slices.sort((a, b) => a.pos[2] - b.pos[2]);
  const firstPos = slices[0].pos;
  const dz = (slices.at(-1).pos[2] - firstPos[2]) / (slices.length - 1);
  if (!(dz > .001) || !slices.every(({ pos }, i) =>
    close(pos[0], firstPos[0], .1) && close(pos[1], firstPos[1], .1) &&
    close(pos[2], firstPos[2] + i * dz, Math.max(.05, dz * .03)))) return null;
  return { items: slices.map(slice => slice.item), rows, cols, spacing, axes, dz, origin: firstPos };
}

function mprSamplingStep(geometry, budget) {
  const bytesPerPixel = Math.ceil((Number(dicomValue(geometry.items[0], "00280100")) || 16) / 8);
  let step = 1;
  while (Math.ceil(geometry.rows / step) * Math.ceil(geometry.cols / step) *
         geometry.items.length * bytesPerPixel > budget && step < Math.max(geometry.rows, geometry.cols)) {
    step *= 2;
  }
  return step;
}

async function readMprVolume(loadImage, geometry, stack, isCurrent, progress, maxBytes = 768 * 1024 * 1024, concurrency = 1, checkpoint, samplingStep = 1) {
  const defaultVoi = seriesDicomWindow(geometry.items);
  const { rows, cols } = geometry;
  const sampledRows = Math.ceil(rows / samplingStep), sampledCols = Math.ceil(cols / samplingStep);
  const planeSize = sampledRows * sampledCols;
  const sampledGeometry = samplingStep === 1 ? geometry : {
    ...geometry, rows: sampledRows, cols: sampledCols,
    spacing: geometry.spacing.map(value => value * samplingStep),
  };
  const depth = stack.length;
  const limitError = "This series exceeds the full-resolution MPR memory limit.";
  if (planeSize * depth > maxBytes) throw Error(limitError);
  const slices = new Array(depth);
  const result = { slices, geometry: sampledGeometry, samplingStep, depth, reformats: new Map(), complete: false };
  let bytes = 0;
  let min = Infinity;
  let max = -Infinity;
  let reference;
  let lastYield = performance.now();
  const center = Math.floor(depth / 2);
  let nextPreview = 0;
  async function decodeSlice(i) {
    const load = loadImage(stack[i]);
    try {
      const image = applyCtRescale(await load.promise, geometry.items[i]);
      if (!isCurrent()) return;
      const pixels = image.getPixelData();
      if (pixels.length !== rows * cols) throw Error("Unexpected source dimensions.");
      bytes += planeSize * pixels.BYTES_PER_ELEMENT;
      if (bytes > maxBytes) throw Error(limitError);
      let sampled;
      if (samplingStep === 1) sampled = pixels.slice();
      else {
        sampled = new pixels.constructor(planeSize);
        for (let y = 0; y < sampledRows; y++) {
          for (let x = 0; x < sampledCols; x++) {
            sampled[y * sampledCols + x] = pixels[y * samplingStep * cols + x * samplingStep];
          }
        }
      }
      const slope = image.slope ?? 1;
      const intercept = image.intercept ?? 0;
      slices[i] = {
        pixels: sampled, slope, intercept,
        minPixelValue: image.minPixelValue, maxPixelValue: image.maxPixelValue,
        windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert,
        modalityLUT: image.modalityLUT, voiLUT: image.voiLUT,
      };
      const a = image.minPixelValue * slope + intercept;
      const b = image.maxPixelValue * slope + intercept;
      min = Math.min(min, a, b);
      max = Math.max(max, a, b);
      if (i === center) reference = {
        windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert,
        ...(!image.voiLUT && defaultVoi),
      };
    } finally {
      load.decache?.();
    }
  }

  let loaded = 0;
  while (loaded < depth && isCurrent()) {
    if (checkpoint) await checkpoint();
    if (!isCurrent()) return null;
    // Publish only contiguous, center-out batches, even when workers finish out of order.
    const count = loaded === 0 ? 1 : Math.min(concurrency, depth - loaded);
    const batch = Array.from({ length: count }, (_, j) => {
      const offset = loaded + j;
      const i = center + (offset % 2 ? -(offset + 1) / 2 : offset / 2);
      return decodeSlice(i);
    });
    const settled = await Promise.allSettled(batch);
    if (!isCurrent()) return null;
    const failed = settled.find(item => item.status === "rejected");
    if (failed) throw failed.reason;
    loaded += count;
    const now = performance.now();
    if (loaded === 1 || loaded === depth || now - lastYield >= 12) {
      const showPreview = now >= nextPreview;
      if (showPreview) {
        Object.assign(result, { min, max, reference, loaded });
        nextPreview = now + 200;
      }
      progress(loaded, depth, showPreview ? result : null);
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  if (!isCurrent()) return null;
  return Object.assign(result, { min, max, reference, complete: true });
}

function mprAxialImage(volume, position, imageId) {
  const { pixels, ...properties } = volume.slices[position];
  const { rows, cols, spacing } = volume.geometry;
  return {
    ...properties, imageId, rows, columns: cols, height: rows, width: cols,
    rowPixelSpacing: spacing[0], columnPixelSpacing: spacing[1],
    color: false, rgba: false, sizeInBytes: pixels.byteLength, getPixelData: () => pixels,
  };
}

function mprSlabImage(volume, plane, position, mode, thickness) {
  const id = "slab:" + mode + ":" + plane + ":" + position + ":" + thickness;
  const cached = volume.reformats.get(id);
  if (cached) return cached;
  const { rows, cols, spacing, axes, dz } = volume.geometry;
  const axial = plane === "axial";
  const coronal = plane === "coronal";
  const width = axial || coronal ? cols : rows;
  const height = axial ? rows : volume.depth;
  const limit = axial ? volume.depth : coronal ? rows : cols;
  const step = axial ? dz : spacing[coronal ? 0 : 1];
  const halfSpan = thickness / (2 * step);
  const radius = Math.max(0, Math.ceil(halfSpan - .5));
  const first = Math.max(0, position - radius);
  const last = Math.min(limit - 1, position + radius);
  const weights = Array.from({ length: last - first + 1 }, (_, i) =>
    Math.min(1, halfSpan - Math.abs(first + i - position) + .5));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const data = new Uint16Array(width * height);
  const slope = Math.max(.001, (volume.max - volume.min) / 65535);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      let projected = mode === "mip" ? -Infinity : mode === "minip" ? Infinity : 0;
      const x = coronal && axes[0] < 0 ? cols - 1 - col : col;
      const y = !axial && !coronal && axes[4] < 0 ? rows - 1 - col : col;
      for (let sample = first; sample <= last; sample++) {
        const source = volume.slices[axial ? sample : volume.depth - 1 - row];
        const offset = axial ? row * cols + col : coronal ? sample * cols + x : y * cols + sample;
        const intensity = source.pixels[offset] * source.slope + source.intercept;
        if (mode === "mip") projected = Math.max(projected, intensity);
        else if (mode === "minip") projected = Math.min(projected, intensity);
        else projected += intensity * weights[sample - first];
      }
      if (mode === "slice") projected /= totalWeight;
      data[row * width + col] = Math.max(0, Math.min(65535, Math.round((projected - volume.min) / slope)));
    }
  }
  const image = {
    imageId: id, minPixelValue: 0, maxPixelValue: Math.min(65535, Math.round((volume.max - volume.min) / slope)),
    slope, intercept: volume.min, windowCenter: volume.reference.windowCenter,
    windowWidth: volume.reference.windowWidth, invert: volume.reference.invert,
    rows: height, columns: width, height, width, rowPixelSpacing: axial ? spacing[0] : dz,
    columnPixelSpacing: axial || coronal ? spacing[1] : spacing[0],
    color: false, rgba: false, sizeInBytes: data.byteLength, getPixelData: () => data,
  };
  volume.reformats.set(id, image);
  if (volume.reformats.size > 12) volume.reformats.delete(volume.reformats.keys().next().value);
  return image;
}

function mprImage(volume, plane, position) {
  const imageId = volume.complete ? "mpr:" + plane + ":" + position
    : "mpr-preview:" + volume.loaded + ":" + plane + ":" + position;
  const existing = volume.complete && volume.reformats.get(imageId);
  if (existing) {
    volume.reformats.delete(imageId);
    volume.reformats.set(imageId, existing);
    return existing;
  }
  const { slices, min, max, reference, geometry, depth } = volume;
  const { rows, cols, spacing, axes, dz } = geometry;
  const coronal = plane === "coronal";
  const width = coronal ? cols : rows;
  const slope = Math.max(.001, (max - min) / 65535);
  const upper = Math.min(65535, Math.round((max - min) / slope));
  const data = new Uint16Array(width * depth);
  for (let row = 0; row < depth; row++) {
    const source = slices[depth - 1 - row];
    if (!source) {
      if (reference.invert) data.fill(upper, row * width, (row + 1) * width);
      continue;
    }
    const gain = source.slope / slope;
    const offset = (source.intercept - min) / slope;
    for (let col = 0; col < width; col++) {
      const x = coronal ? (axes[0] > 0 ? col : cols - 1 - col) : position;
      const y = coronal ? position : (axes[4] > 0 ? col : rows - 1 - col);
      data[row * width + col] = Math.max(0, Math.min(65535, Math.round(source.pixels[y * cols + x] * gain + offset)));
    }
  }
  const image = {
    imageId,
    minPixelValue: 0, maxPixelValue: upper, slope, intercept: min,
    windowCenter: reference.windowCenter, windowWidth: reference.windowWidth,
    getPixelData: () => data, rows: depth, columns: width, height: depth, width,
    rowPixelSpacing: dz, columnPixelSpacing: coronal ? spacing[1] : spacing[0],
    invert: reference.invert, color: false, rgba: false, sizeInBytes: data.byteLength,
  };
  if (volume.complete) {
    if (volume.reformats.size >= 8) volume.reformats.delete(volume.reformats.keys().next().value);
    volume.reformats.set(imageId, image);
  }
  return image;
}


// Coordinates are in millimetres along the three source-volume axes.
const mprDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const mprCross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function rotateMprVector(vector, axis, angle) {
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const cross = mprCross(axis, vector);
  const along = mprDot(axis, vector) * (1 - cos);
  return vector.map((component, i) => component * cos + cross[i] * sin + axis[i] * along);
}

function makeObliqueMpr(volume, point) {
  const { cols, rows, spacing, axes, dz } = volume.geometry;
  const [a, b] = [Math.sign(axes[0]), Math.sign(axes[4])];
  const [sy, sx] = spacing;
  return {
    pivot: [point.x * sx, point.y * sy, point.z * dz],
    views: {
      axial: { h: [1, 0, 0], v: [0, 1, 0], n: [0, 0, 1], x: point.x, y: point.y, sx, sy, width: cols, height: rows },
      coronal: { h: [a, 0, 0], v: [0, 0, -1], n: [0, 1, 0], x: a > 0 ? point.x : cols - 1 - point.x, y: volume.depth - 1 - point.z, sx, sy: dz, width: cols, height: volume.depth },
      sagittal: { h: [0, b, 0], v: [0, 0, -1], n: [1, 0, 0], x: b > 0 ? point.y : rows - 1 - point.y, y: volume.depth - 1 - point.z, sx: sy, sy: dz, width: rows, height: volume.depth },
    },
  };
}

function obliqueMprImage(volume, frame, plane, revision, preview = false) {
  const { slices, min, max, reference, geometry, depth } = volume;
  const { rows, cols, spacing, dz } = geometry;
  const { h, v, x, y, sx, sy, width: nativeWidth, height: nativeHeight } = frame.views[plane];
  const factor = preview
    ? Math.max(1, Math.max(nativeWidth, nativeHeight) / 768, Math.sqrt(nativeWidth * nativeHeight / 220000))
    : 1;
  const width = Math.max(1, Math.round(nativeWidth / factor));
  const height = Math.max(1, Math.round(nativeHeight / factor));
  const offsetX = (nativeWidth - width * factor) / 2;
  const offsetY = (nativeHeight - height * factor) / 2;
  const steps = [spacing[1], spacing[0], dz];
  const origin = frame.pivot.map((value, i) => (value + h[i] * (offsetX - x) * sx + v[i] * (offsetY - y) * sy) / steps[i]);
  const dx = h.map((value, i) => value * sx * factor / steps[i]);
  const dy = v.map((value, i) => value * sy * factor / steps[i]);
  const data = new Uint16Array(width * height);
  const slope = Math.max(.001, (max - min) / 65535);
  const upper = Math.min(65535, Math.round((max - min) / slope));
  if (reference.invert) data.fill(upper);
  for (let row = 0; row < height; row++) {
    let u = origin[0] + dy[0] * row;
    let v = origin[1] + dy[1] * row;
    let w = origin[2] + dy[2] * row;
    for (let col = 0; col < width; col++, u += dx[0], v += dx[1], w += dx[2]) {
      if (u < 0 || v < 0 || w < 0 || u > cols - 1 || v > rows - 1 || w > depth - 1) continue;
      const ix = Math.floor(u), iy = Math.floor(v), iz = Math.floor(w);
      const fx = u - ix, fy = v - iy, fz = w - iz;
      const offset = iy * cols + ix;
      const nx = ix < cols - 1 ? 1 : 0;
      const ny = iy < rows - 1 ? cols : 0;
      const sample = slice => {
        const p = slice.pixels;
        const a = p[offset] + fx * (p[offset + nx] - p[offset]);
        const b = p[offset + ny] + fx * (p[offset + ny + nx] - p[offset + ny]);
        return (a + fy * (b - a)) * slice.slope + slice.intercept;
      };
      const a = sample(slices[iz]);
      const value = fz ? a + fz * (sample(slices[iz + 1]) - a) : a;
      data[row * width + col] = Math.max(0, Math.min(65535, Math.round((value - min) / slope)));
    }
  }
  return {
    imageId: "oblique:" + revision + ":" + plane, width, height, rows: height, columns: width,
    rowPixelSpacing: sy * factor, columnPixelSpacing: sx * factor,
    previewGeometry: factor > 1 ? { factor, offsetX, offsetY } : undefined,
    getPixelData: () => data, sizeInBytes: data.byteLength,
    minPixelValue: 0, maxPixelValue: upper, slope, intercept: min, color: false, rgba: false,
    ...reference,
  };
}


// Comparison retains only the requested planes, so multiple large series can stay open.
async function readComparisonCuts(loadImage, geometry, stack, planes, isCurrent, progress) {
  const defaultVoi = seriesDicomWindow(geometry.items);
  const { rows, cols, spacing, axes, dz } = geometry;
  const depth = stack.length;
  const cuts = planes.map(({ plane, index }) => {
    const coronal = plane === "coronal";
    const width = coronal ? cols : rows;
    return { plane, index, width, coronal, values: new Float32Array(width * depth) };
  });
  let min = Infinity, max = -Infinity, reference, lastYield = performance.now();
  for (let z = 0; z < depth; z++) {
    if (!isCurrent()) return null;
    const request = loadImage(stack[z]);
    try {
      const image = applyCtRescale(await request.promise, geometry.items[z]);
      if (!isCurrent()) return null;
      const pixels = image.getPixelData();
      if (pixels.length !== rows * cols) throw Error("Unexpected source dimensions.");
      const slope = image.slope ?? 1, intercept = image.intercept ?? 0;
      if (z === Math.floor(depth / 2)) {
        reference = { windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert,
          ...(!image.voiLUT && defaultVoi) };
      }
      for (const cut of cuts) {
        const row = (depth - 1 - z) * cut.width;
        for (let i = 0; i < cut.width; i++) {
          const x = cut.coronal ? (axes[0] > 0 ? i : cols - i - 1) : cut.index;
          const y = cut.coronal ? cut.index : (axes[4] > 0 ? i : rows - i - 1);
          const value = pixels[y * cols + x] * slope + intercept;
          cut.values[row + i] = value;
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
      }
    } finally {
      request.decache?.();
    }
    if (z === 0 || performance.now() - lastYield >= 24) {
      progress(z + 1, depth);
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  const slope = Math.max(.001, (max - min) / 65535);
  return cuts.map(({ plane, index, width, values, coronal }) => {
    const data = Uint16Array.from(values, value => Math.min(65535, Math.round((value - min) / slope)));
    return {
      plane, index,
      image: {
        imageId: "compare:" + plane + ":" + index, rows: depth, columns: width, height: depth, width,
        rowPixelSpacing: dz, columnPixelSpacing: coronal ? spacing[1] : spacing[0],
        getPixelData: () => data, sizeInBytes: data.byteLength,
        minPixelValue: 0, maxPixelValue: Math.min(65535, Math.round((max - min) / slope)),
        slope, intercept: min, color: false, rgba: false, ...reference,
      },
    };
  });
}
