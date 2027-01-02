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

// Shared memory lets worker threads read a volume without copying it.
function mprArray(Type, length) {
  return globalThis.crossOriginIsolated && typeof SharedArrayBuffer === "function"
    ? new Type(new SharedArrayBuffer(length * Type.BYTES_PER_ELEMENT)) : new Type(length);
}

// A slice as a volume holds it: a copy of the pixels and what is needed to show them.
function keepMprSlice(image, item) {
  const pixels = image.getPixelData();
  if (image.color || pixels.length !== Number(dicomValue(item, "00280010")) * Number(dicomValue(item, "00280011"))) return;
  const copy = mprArray(pixels.constructor, pixels.length);
  copy.set(pixels);
  return {
    pixels: copy, slope: image.slope ?? 1, intercept: image.intercept ?? 0,
    minPixelValue: image.minPixelValue, maxPixelValue: image.maxPixelValue,
    windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert,
    modalityLUT: image.modalityLUT, voiLUT: image.voiLUT,
  };
}

// The same from a slice that the reading thread already copied, or undefined if the slice needs a decoder.
function keepReadSlice(read, item) {
  if (!read || read.pixels.length !== Number(dicomValue(item, "00280010")) * Number(dicomValue(item, "00280011"))) return;
  const { pixels, text, ...scales } = read;
  const { slope, intercept } = applyCtRescale({ ...scales, data: { string: tag => text[tag] } }, item);
  return { ...scales, pixels, slope, intercept };
}

// keptSlice(item) can return a slice that is already in memory, from keepMprSlice.
async function readMprVolume(loadImage, geometry, stack, isCurrent, progress, maxBytes = 768 * 1024 * 1024, concurrency = 1, checkpoint, keptSlice) {
  const defaultVoi = seriesDicomWindow(geometry.items);
  const { rows, cols } = geometry;
  const planeSize = rows * cols;
  const depth = stack.length;
  const limitError = "This series exceeds the full-resolution MPR memory limit.";
  const bits = Number(dicomValue(geometry.items[0], "00280100")) || 8;
  if (planeSize * depth * Math.ceil(bits / 8) > maxBytes) throw Error(limitError);
  const slices = new Array(depth);
  const result = { slices, geometry, depth, reformats: new Map(), complete: false };
  let bytes = 0;
  let min = Infinity;
  let max = -Infinity;
  let reference;
  let lastYield = performance.now();
  const center = Math.floor(depth / 2);
  let nextPreview = 0;
  async function decodeSlice(i) {
    let slice = keptSlice?.(geometry.items[i]);
    const load = slice ? undefined : loadImage(stack[i]);
    try {
      if (load) {
        const image = applyCtRescale(await load.promise, geometry.items[i]);
        if (!isCurrent()) return;
        const pixels = image.getPixelData();
        if (pixels.length !== planeSize) throw Error("Unexpected source dimensions.");
        if (bytes + planeSize * pixels.BYTES_PER_ELEMENT > maxBytes) throw Error(limitError);
        slice = keepMprSlice(image, geometry.items[i]);
        if (!slice) throw Error("Unexpected source image.");
      }
      bytes += slice.pixels.byteLength;
      if (bytes > maxBytes) throw Error(limitError);
      slices[i] = slice;
      const a = slice.minPixelValue * slice.slope + slice.intercept;
      const b = slice.maxPixelValue * slice.slope + slice.intercept;
      min = Math.min(min, a, b);
      max = Math.max(max, a, b);
      if (i === center) reference = {
        windowCenter: slice.windowCenter, windowWidth: slice.windowWidth, invert: slice.invert,
        ...(!slice.voiLUT && defaultVoi),
      };
    } finally {
      load?.decache?.();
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
      }
      progress(loaded, depth, showPreview ? result : null);
      // Redrawing the preview takes longer on slow computers, so give it at most a tenth of the time.
      if (showPreview) nextPreview = now + Math.max(200, (performance.now() - now) * 10);
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  if (!isCurrent()) return null;
  return Object.assign(result, { min, max, reference, complete: true });
}

// The slice of a stack nearest to another image's level in the patient. Undefined unless both share a
// frame of reference and orientation and the stack reaches that level.
function matchingSliceIndex(items, from) {
  const plane = item => {
    const axes = (item?.["00200037"]?.Value ?? []).map(Number);
    const position = (item?.["00200032"]?.Value ?? []).map(Number);
    if (axes.length !== 6 || position.length !== 3 || ![...axes, ...position].every(Number.isFinite)) return null;
    const row = axes.slice(0, 3), column = axes.slice(3);
    return { row, column, position, normal: mprCross(row, column) };
  };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const frame = from && dicomValue(from, "00200052");
  const source = frame && plane(from);
  if (!source || items.length < 2) return undefined;
  // Slightly tilted stacks still match, so compare at the middle of the image rather than its corner.
  const spacing = (from["00280030"]?.Value ?? []).map(Number);
  const across = (Number(dicomValue(from, "00280011")) - 1) * spacing[1] / 2 || 0;
  const down = (Number(dicomValue(from, "00280010")) - 1) * spacing[0] / 2 || 0;
  const center = source.position.map((start, i) => start + source.row[i] * across + source.column[i] * down);
  let nearest, lowest = Infinity, highest = -Infinity;
  for (let i = 0; i < items.length; i++) {
    const target = dicomValue(items[i], "00200052") === frame && plane(items[i]);
    // Within about 5 degrees counts as the same orientation.
    if (!target || Math.abs(dot(target.normal, source.normal)) < .996) return undefined;
    const offset = dot(target.normal, target.position) - dot(target.normal, center);
    lowest = Math.min(lowest, offset);
    highest = Math.max(highest, offset);
    if (!nearest || Math.abs(offset) < nearest.distance - .001) nearest = { index: i, distance: Math.abs(offset) };
  }
  const gap = (highest - lowest) / (items.length - 1);
  return lowest <= gap && highest >= -gap ? nearest.index : undefined;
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
  // Walk one source slice at a time across a whole row, with the mode chosen outside the pixel loop.
  const line = new Float64Array(width);
  const offsets = new Int32Array(width);
  for (let row = 0; row < height; row++) {
    line.fill(mode === "mip" ? -Infinity : mode === "minip" ? Infinity : 0);
    for (let sample = first; sample <= last; sample++) {
      const source = volume.slices[axial ? sample : volume.depth - 1 - row];
      const { pixels, slope: gain, intercept } = source;
      for (let col = 0; col < width; col++) {
        const x = coronal && axes[0] < 0 ? cols - 1 - col : col;
        const y = !axial && !coronal && axes[4] < 0 ? rows - 1 - col : col;
        offsets[col] = axial ? row * cols + col : coronal ? sample * cols + x : y * cols + sample;
      }
      if (mode === "mip") {
        for (let col = 0; col < width; col++) {
          const value = pixels[offsets[col]] * gain + intercept;
          if (value > line[col]) line[col] = value;
        }
      } else if (mode === "minip") {
        for (let col = 0; col < width; col++) {
          const value = pixels[offsets[col]] * gain + intercept;
          if (value < line[col]) line[col] = value;
        }
      } else {
        const weight = weights[sample - first];
        for (let col = 0; col < width; col++) line[col] += (pixels[offsets[col]] * gain + intercept) * weight;
      }
    }
    for (let col = 0; col < width; col++) {
      const projected = mode === "slice" ? line[col] / totalWeight : line[col];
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
  // One row of the cut is a straight walk through a source slice.
  const flipped = axes[coronal ? 0 : 4] < 0;
  const stride = (coronal ? 1 : cols) * (flipped ? -1 : 1);
  const start = (coronal ? position * cols : position) + (flipped ? (width - 1) * -stride : 0);
  for (let row = 0; row < depth; row++) {
    const source = slices[depth - 1 - row];
    if (!source) {
      if (reference.invert) data.fill(upper, row * width, (row + 1) * width);
      continue;
    }
    const gain = source.slope / slope;
    const offset = (source.intercept - min) / slope;
    const pixels = source.pixels;
    for (let at = start, out = row * width, end = out + width; out < end; out++, at += stride) {
      const encoded = Math.round(pixels[at] * gain + offset);
      data[out] = encoded < 0 ? 0 : encoded > 65535 ? 65535 : encoded;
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

// Where a plane's image lies in the volume: its two directions and its top left corner. Moving the crosshair inside
// the plane changes the pivot, but not this.
function mprPlanePosition(frame, plane) {
  const { h, v, x, y, sx, sy } = frame.views[plane];
  return [...h, ...v, ...frame.pivot.map((value, i) => value - h[i] * x * sx - v[i] * y * sy)];
}

// Only allows for rounding. Neighboring slices are much farther apart than a thousandth of a millimetre.
function sameMprPlane(a, b) {
  return a.every((value, i) => Math.abs(value - b[i]) <= (i < 6 ? 1e-6 : 1e-3));
}

// The slice number whose unrotated image a plane of a frame shows, pixel for pixel. Undefined when there is none.
function unrotatedMprSlice(volume, frame, plane) {
  const { spacing, dz } = volume.geometry;
  const [x, y, z] = frame.pivot.map((value, i) => Math.round(value / [spacing[1], spacing[0], dz][i]));
  const slice = mprPlanePosition(makeObliqueMpr(volume, { x, y, z }), plane);
  return sameMprPlane(slice, mprPlanePosition(frame, plane)) ? { axial: z, coronal: y, sagittal: x }[plane] : undefined;
}

function interpolateObliqueSlice(p, offset, nx, ny, fx, fy) {
  const a = p[offset] + fx * (p[offset + nx] - p[offset]);
  const b = p[offset + ny] + fx * (p[offset + ny + nx] - p[offset + ny]);
  return a + fy * (b - a);
}

function obliqueMprImage(volume, frame, plane, revision, mode = "slice", thickness = 0) {
  const draw = planObliqueMpr(volume, frame, plane, revision, mode, thickness);
  for (let step = 0; step < draw.steps; step++) draw.run(step);
  return draw.image();
}

// The same drawing split into small steps, so a heavy slab need not hold up input. It is always full size, also
// during a drag: a coarser image can lose a 1 mm finding.
function planObliqueMpr(volume, frame, plane, revision, mode = "slice", thickness = 0, output) {
  const { slices, min, max, reference, geometry, depth } = volume;
  const { rows, cols, spacing, dz } = geometry;
  const { h, v, x, y, sx, sy, width, height } = frame.views[plane];
  const steps = [spacing[1], spacing[0], dz];
  const normal = frame.views[plane].n.map((value, i) => value / steps[i]);
  const count = Math.max(1, Math.min(31, Math.round(thickness * Math.hypot(...normal))));
  // "slice" with a thickness is the average of the cuts inside it, as in mprSlabImage.
  const mean = mode === "slice" && count > 1;
  const origin = frame.pivot.map((value, i) => (value - h[i] * x * sx - v[i] * y * sy) / steps[i]);
  const dx = h.map((value, i) => value * sx / steps[i]);
  const dy = v.map((value, i) => value * sy / steps[i]);
  const data = output ?? mprArray(Uint16Array, width * height);
  const slope = Math.max(.001, (max - min) / 65535);
  const upper = Math.min(65535, Math.round((max - min) / slope));
  if (reference.invert && !output) data.fill(upper);
  // Rounding can leave a row that runs along the first or last slice a hair outside the volume. It is moved back on
  // to that slice; otherwise the whole row, or the whole image, stays black.
  const rounding = 1e-6;
  for (let i = 0; i < 3; i++) if (Math.abs(dx[i]) * width < rounding) dx[i] = 0;
  const [dxu, dxv, dxw] = dx, [dyu, dyv, dyw] = dy;
  const maxU = cols - 1, maxV = rows - 1, maxW = depth - 1;
  // Plain arrays per slice keep the pixel loop free of property lookups.
  const planes = [], gains = new Float64Array(depth), shifts = new Float64Array(depth);
  for (let z = 0; z < depth; z++) {
    const slice = slices[z];
    if (!slice) continue;
    planes[z] = slice.pixels;
    gains[z] = slice.slope;
    shifts[z] = slice.intercept;
  }
  // MinIP is a MIP of negated values, so one loop serves both.
  const sign = mode === "minip" ? -1 : 1;
  const band = Math.max(1, Math.min(8, Math.floor(65536 / (width * count))));
  const line = new Float64Array(width);
  const hits = new Uint8Array(mean ? width : 0);
  function run(step) {
    const end = Math.min(height, (step + 1) * band);
    for (let row = step * band; row < end; row++) {
      line.fill(mean ? 0 : -Infinity);
      hits.fill(0);
      for (let sample = 0; sample < count; sample++) {
        const offset = (sample - (count - 1) / 2) * (thickness / count);
        projectObliqueRow(origin[0] + offset * normal[0] + dyu * row, origin[1] + offset * normal[1] + dyv * row,
          origin[2] + offset * normal[2] + dyw * row);
      }
      // Parts of the thickness outside the volume do not count.
      if (mean) for (let col = 0; col < width; col++) line[col] = hits[col] ? line[col] / hits[col] : -Infinity;
      // Encoding keeps the order of values, so once per pixel is enough.
      for (let col = 0, pixel = row * width; col < width; col++, pixel++) {
        if (line[col] === -Infinity) continue;
        const encoded = Math.round((line[col] * sign - min) / slope);
        data[pixel] = encoded < 0 ? 0 : encoded > 65535 ? 65535 : encoded;
      }
    }
  }
  function projectObliqueRow(u0, v0, w0) {
    // Find the part of the row inside the volume once instead of testing every pixel.
    let from = 0, to = width - 1;
    for (let i = 0; i < 3; i++) {
      const start = i === 0 ? u0 : i === 1 ? v0 : w0, delta = dx[i], limit = i === 0 ? maxU : i === 1 ? maxV : maxW;
      if (delta === 0) {
        if (start < -rounding || start > limit + rounding) return;
        const kept = Math.max(0, Math.min(limit, start));
        if (i === 0) u0 = kept;
        else if (i === 1) v0 = kept;
        else w0 = kept;
        continue;
      }
      const a = -start / delta, b = (limit - start) / delta;
      from = Math.max(from, Math.ceil(Math.min(a, b)) - 1);
      to = Math.min(to, Math.floor(Math.max(a, b)) + 1);
    }
    const inside = col => {
      const u = u0 + dxu * col, v = v0 + dxv * col, w = w0 + dxw * col;
      return u >= 0 && v >= 0 && w >= 0 && u <= maxU && v <= maxV && w <= maxW;
    };
    // The estimate above is one pixel wide at each end, to allow for rounding.
    while (from <= to && !inside(from)) from++;
    while (from <= to && !inside(to)) to--;
    for (let col = from; col <= to; col++) {
      const u = u0 + dxu * col, v = v0 + dxv * col, w = w0 + dxw * col;
      const ix = u | 0, iy = v | 0, iz = w | 0;
      const fx = u - ix, fy = v - iy, fz = w - iz;
      const at = iy * cols + ix;
      const nx = ix < maxU ? 1 : 0;
      const below = iy < maxV ? at + cols : at;
      let p = planes[iz];
      let a = p[at], b = p[below];
      a += fx * (p[at + nx] - a);
      b += fx * (p[below + nx] - b);
      let value = (a + fy * (b - a)) * gains[iz] + shifts[iz];
      if (fz > 0) {
        p = planes[iz + 1];
        a = p[at];
        b = p[below];
        a += fx * (p[at + nx] - a);
        b += fx * (p[below + nx] - b);
        value += fz * ((a + fy * (b - a)) * gains[iz + 1] + shifts[iz + 1] - value);
      }
      if (mean) {
        line[col] += value;
        hits[col]++;
        continue;
      }
      value *= sign;
      if (value > line[col]) line[col] = value;
    }
  }
  const image = () => ({
    imageId: "oblique:" + revision + ":" + plane, width, height, rows: height, columns: width,
    rowPixelSpacing: sy, columnPixelSpacing: sx,
    getPixelData: () => data, sizeInBytes: data.byteLength,
    minPixelValue: 0, maxPixelValue: upper, slope, intercept: min, color: false, rgba: false,
    ...reference,
  });
  return { steps: Math.ceil(height / band), cost: width * height * count, output: data, run, image,
    view: { width, height, count, origin, dx, dy, normal } };
}


// Comparison retains only the requested planes, so multiple large series can stay open.
async function readComparisonCuts(loadImage, geometry, stack, planes, isCurrent, progress, concurrency = 1, checkpoint) {
  const defaultVoi = seriesDicomWindow(geometry.items);
  const { rows, cols, spacing, axes, dz } = geometry;
  const depth = stack.length;
  // Keep 8- and 16-bit samples as stored, so each cut needs two bytes per pixel instead of six.
  const wide = Number(dicomValue(geometry.items[0], "00280100")) > 16;
  const cuts = planes.map(({ plane, index }) => {
    const coronal = plane === "coronal";
    const width = coronal ? cols : rows;
    return { plane, index, width, coronal, values: new (wide ? Float64Array : Uint16Array)(width * depth) };
  });
  const scales = new Array(depth);
  let min = Infinity, max = -Infinity, reference, lastYield = performance.now();
  async function readSlice(z) {
    const request = loadImage(stack[z]);
    try {
      const image = applyCtRescale(await request.promise, geometry.items[z]);
      if (!isCurrent()) return;
      const pixels = image.getPixelData();
      if (pixels.length !== rows * cols) throw Error("Unexpected source dimensions.");
      if (!wide && pixels.BYTES_PER_ELEMENT > 2) throw Error("Unexpected source pixel type.");
      const slope = image.slope ?? 1, intercept = image.intercept ?? 0;
      // The decoder may choose a signed or unsigned type for each slice.
      scales[z] = { slope, intercept, signed: !wide && (pixels instanceof Int16Array || pixels instanceof Int8Array) };
      if (z === Math.floor(depth / 2)) {
        reference = { windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert,
          ...(!image.voiLUT && defaultVoi) };
      }
      for (const cut of cuts) {
        const row = (depth - 1 - z) * cut.width;
        for (let i = 0; i < cut.width; i++) {
          const x = cut.coronal ? (axes[0] > 0 ? i : cols - i - 1) : cut.index;
          const y = cut.coronal ? cut.index : (axes[4] > 0 ? i : rows - i - 1);
          const sample = pixels[y * cols + x];
          const value = sample * slope + intercept;
          cut.values[row + i] = sample;
          if (value < min) min = value;
          if (value > max) max = value;
        }
      }
    } finally {
      request.decache?.();
    }
  }
  for (let z = 0; z < depth; z += concurrency) {
    if (checkpoint) await checkpoint();
    if (!isCurrent()) return null;
    const count = Math.min(concurrency, depth - z);
    const settled = await Promise.allSettled(Array.from({ length: count }, (_, i) => readSlice(z + i)));
    if (!isCurrent()) return null;
    const failed = settled.find(item => item.status === "rejected");
    if (failed) throw failed.reason;
    if (z === 0 || performance.now() - lastYield >= 24) {
      progress(z + count, depth);
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  if (!isCurrent()) return null;
  const slope = Math.max(.001, (max - min) / 65535);
  const finished = [];
  for (const { plane, index, width, values, coronal } of cuts) {
    // Many large cuts can take a while, so let scrolling and drawing in between them.
    if (performance.now() - lastYield >= 12) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (checkpoint) await checkpoint();
      if (!isCurrent()) return null;
      lastYield = performance.now();
    }
    // Rescale in place: every pixel is read once, then overwritten.
    const data = wide ? new Uint16Array(values.length) : values;
    for (let row = 0; row < depth; row++) {
      const { slope: gain, intercept, signed } = scales[depth - 1 - row];
      for (let i = row * width, end = i + width; i < end; i++) {
        const sample = signed ? values[i] << 16 >> 16 : values[i];
        data[i] = Math.max(0, Math.min(65535, Math.round((sample * gain + intercept - min) / slope)));
      }
    }
    finished.push({
      plane, index,
      image: {
        imageId: "compare:" + plane + ":" + index, rows: depth, columns: width, height: depth, width,
        rowPixelSpacing: dz, columnPixelSpacing: coronal ? spacing[1] : spacing[0],
        getPixelData: () => data, sizeInBytes: data.byteLength,
        minPixelValue: 0, maxPixelValue: Math.min(65535, Math.round((max - min) / slope)),
        slope, intercept: min, color: false, rgba: false, ...reference,
      },
    });
  }
  return finished;
}

// Choose the cuts to read in one pass through a series that does not fit in memory.
// Missing planes come first; otherwise extend a cached run before scrolling reaches its end.
function planMprCuts(views, cached, bytes) {
  const wanted = [];
  for (const { plane, position, length, direction, cutBytes } of views) {
    const size = Math.max(1, Math.min(length, Math.floor(bytes / views.length / cutBytes)));
    const has = index => cached.has(plane + ":" + index);
    let start;
    if (!has(position)) {
      const behind = direction ? Math.floor(size / 4) : Math.floor(size / 2);
      start = direction < 0 ? position - (size - 1 - behind) : position - behind;
    } else if (direction) {
      let edge = position;
      while (edge >= 0 && edge < length && has(edge)) edge += direction;
      if (edge < 0 || edge >= length || Math.abs(edge - position) > size / 4) continue;
      start = direction > 0 ? edge : edge - size + 1;
    } else continue;
    start = Math.max(0, Math.min(length - size, start));
    for (let index = start; index < start + size; index++) {
      if (!has(index)) wanted.push({ plane, index, urgent: !has(position) });
    }
  }
  return wanted.some(cut => cut.urgent) ? wanted.filter(cut => cut.urgent) : wanted;
}
