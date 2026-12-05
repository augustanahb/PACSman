"use strict";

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

async function readMprVolume(loadImage, geometry, stack, isCurrent, progress, maxBytes = 768 * 1024 * 1024) {
  const { rows, cols } = geometry;
  const planeSize = rows * cols;
  const depth = stack.length;
  const limitError = "This series exceeds the full-resolution MPR memory limit.";
  if (planeSize * depth > maxBytes) throw Error(limitError);
  const slices = new Array(depth);
  const result = { slices, geometry, depth, reformats: new Map(), complete: false };
  let bytes = 0;
  let min = Infinity;
  let max = -Infinity;
  let reference;
  let lastYield = performance.now();
  const center = Math.floor(depth / 2);
  let nextPreview = 0;
  for (let loaded = 0; loaded < depth; loaded++) {
    // Fill a contiguous band from the center outward so the preview never invents missing anatomy.
    const i = center + (loaded % 2 ? -(loaded + 1) / 2 : loaded / 2);
    if (!isCurrent()) return null;
    const load = loadImage(stack[i]);
    try {
      const image = await load.promise;
      if (!isCurrent()) return null;
      const pixels = image.getPixelData();
      if (pixels.length !== planeSize) throw Error("Unexpected source dimensions.");
      bytes += pixels.byteLength;
      if (bytes > maxBytes) throw Error(limitError);
      const slope = image.slope ?? 1;
      const intercept = image.intercept ?? 0;
      // Keep the original sample values. Rescale only the plane being displayed.
      slices[i] = {
        pixels: pixels.slice(), slope, intercept,
        minPixelValue: image.minPixelValue, maxPixelValue: image.maxPixelValue,
        windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert,
        modalityLUT: image.modalityLUT, voiLUT: image.voiLUT,
      };
      const a = image.minPixelValue * slope + intercept;
      const b = image.maxPixelValue * slope + intercept;
      min = Math.min(min, a, b);
      max = Math.max(max, a, b);
      if (loaded === 0) {
        reference = { windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert };
      }
    } finally {
      load.decache?.();
    }
    const now = performance.now();
    if (loaded === 0 || now - lastYield >= 12) {
      const showPreview = now >= nextPreview;
      if (showPreview) {
        Object.assign(result, { min, max, reference, loaded: loaded + 1 });
        nextPreview = now + 200;
      }
      progress(loaded + 1, depth, showPreview ? result : null);
      await new Promise(resolve => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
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

function cranialBoneDice(volume, center, normal) {
  const { cols, rows, spacing: [sy, sx], dz } = volume.geometry;
  const boneAt = ([x, y, z]) => {
    const col = Math.round(x / sx), row = Math.round(y / sy), cut = Math.round(z / dz);
    if (col < 0 || col >= cols || row < 0 || row >= rows || cut < 0 || cut >= volume.depth) return false;
    const { pixels, slope, intercept } = volume.slices[cut];
    return pixels[row * cols + col] * slope + intercept >= 300;
  };
  let total = 0, overlap = 0;
  // Restrict comparison to a head-sized sphere so remote table and supports contribute less.
  for (let z = -120; z <= 120; z += 3) {
    for (let y = -120; y <= 120; y += 3) {
      for (let x = -120; x <= 120; x += 3) {
        if (x * x + y * y + z * z > 120 ** 2) continue;
        const offset = [x, y, z];
        const distance = 2 * mprDot(offset, normal);
        const a = boneAt(offset.map((value, i) => center[i] + value));
        const b = boneAt(offset.map((value, i) => center[i] + value - distance * normal[i]));
        total += Number(a) + Number(b);
        if (a && b) overlap += 2;
      }
    }
  }
  return total ? overlap / total : null;
}

function estimateSellarRoof(volume, anchor, basis) {
  const { cols, rows, spacing: [sy, sx], dz } = volume.geometry;
  const toVolume = (lateral, posterior, superior) => anchor.map((value, i) =>
    value + lateral * basis[0][i] + posterior * basis[1][i] + superior * basis[2][i]);
  const hu = (lateral, posterior, superior) => {
    const [x, y, z] = toVolume(lateral, posterior, superior);
    const col = Math.round(x / sx), row = Math.round(y / sy), cut = Math.round(z / dz);
    if (col < 0 || col >= cols || row < 0 || row >= rows || cut < 0 || cut >= volume.depth) return NaN;
    const { pixels, slope, intercept } = volume.slices[cut];
    return pixels[row * cols + col] * slope + intercept;
  };
  let best = [], run = [];
  for (let ap = -36; ap <= 12; ap += 2) {
    let roof;
    for (let z = -10; z >= -78; z -= 1) {
      // Follow bone over a sustained midline air pocket and require support
      // at both sides of the midline to avoid isolated bright pixels.
      const supported = [-4, 0, 4].every(x =>
        Math.max(hu(x, ap, z), hu(x, ap, z + 1)) >= 300 &&
        [-2, -5, -8].every(offset => hu(x, ap, z + offset) <= -350));
      if (supported) {
        roof = { ap, z };
        break;
      }
    }
    if (!roof || (run.length && Math.abs(run.at(-1).z - roof.z) > 4)) run = [];
    if (!roof) continue;
    run.push(roof);
    if (run.length > best.length) best = run.slice();
  }
  if (best.length < 5 || best.at(-1).ap === 12 || best[0].ap === -36) return null;
  const { ap, z } = best[Math.floor(best.length * .7)];
  return toVolume(0, ap, z + 2);
}

function estimateCranialAlignment(volume) {
  const { cols, rows, spacing: [sy, sx], dz, axes, origin } = volume.geometry;
  const sign = [Math.sign(axes[0]), Math.sign(axes[4]), 1];
  const cuts = [];
  // Use broad skull cross-sections. Exclude extreme peripheral pixels where
  // table or support structures can dominate the bone samples.
  const stride = Math.max(1, Math.round(1.5 / Math.max(sx, sy)));
  for (let z = 0; z < volume.depth; z += Math.max(1, Math.round(4 / dz))) {
    const { pixels, slope, intercept } = volume.slices[z];
    let count = 0, xSum = 0, ySum = 0, xx = 0, yy = 0, xy = 0;
    for (let y = Math.ceil(rows * .08); y < rows * .92; y += stride) {
      for (let x = Math.ceil(cols * .08); x < cols * .92; x += stride) {
        if (pixels[y * cols + x] * slope + intercept < 300) continue;
        const u = x * sx, v = y * sy;
        count++;
        xSum += u;
        ySum += v;
        xx += u * u;
        yy += v * v;
        xy += u * v;
      }
    }
    if (count < 40) continue;
    const x = xSum / count, y = ySum / count;
    const a = xx / count - x * x, b = yy / count - y * y, c = xy / count - x * y;
    if (a < 25 ** 2 || b < 28 ** 2 || a > 85 ** 2 || b > 95 ** 2) continue;
    cuts.push({ x, y, z: z * dz, yaw: b - a > 100 ? Math.atan2(2 * c, b - a) / 2 : null });
  }
  if (cuts.length < 8 || cuts.at(-1).z - cuts[0].z < 30) return null;
  const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const trend = (samples, axis) => {
    const slopes = [];
    for (const [i, a] of samples.entries()) {
      for (const b of samples.slice(i + 1)) {
        if (b.z - a.z >= 12) slopes.push((b[axis] - a[axis]) / (b.z - a.z));
      }
    }
    return median(slopes);
  };
  const xSlope = trend(cuts, "x"), ySlope = trend(cuts, "y");
  const axialAngles = cuts.flatMap(cut => cut.yaw === null ? [] : [cut.yaw]);
  if (!Number.isFinite(xSlope) || !Number.isFinite(ySlope) || axialAngles.length < 4) return null;
  const yaw = -median(axialAngles) * sign[0] * sign[1];
  const pitch = Math.atan2(-ySlope * sign[1], 1);
  const roll = Math.atan2(xSlope * sign[0], 1);
  const degrees = radians => radians * 180 / Math.PI;
  const correction = { roll: degrees(roll), pitch: degrees(pitch), yaw: degrees(yaw) };
  const cos = Math.cos, sin = Math.sin;
  const left = [cos(roll) * cos(yaw), cos(roll) * sin(yaw), -sin(roll)];
  const posterior = [cos(yaw) * sin(roll) * sin(pitch) - sin(yaw) * cos(pitch),
    sin(yaw) * sin(roll) * sin(pitch) + cos(yaw) * cos(pitch), cos(roll) * sin(pitch)];
  const superior = mprCross(left, posterior);
  const basis = [left, posterior, superior].map(axis => axis.map((value, i) => value * sign[i]));
  const centerZ = median(cuts.map(cut => cut.z));
  const vaultCenter = [median(cuts.map(cut => cut.x + xSlope * (centerZ - cut.z))),
    median(cuts.map(cut => cut.y + ySlope * (centerZ - cut.z))), centerZ];
  const sellarRoof = estimateSellarRoof(volume, vaultCenter, basis);
  const center = sellarRoof ?? vaultCenter;
  const before = cranialBoneDice(volume, vaultCenter, [1, 0, 0]);
  const after = cranialBoneDice(volume, vaultCenter, basis[0]);
  const issues = [];
  if (!sellarRoof) issues.push("sellar roof could not be located");
  if (Object.values(correction).some(angle => Math.abs(angle) > 20)) issues.push("rotation exceeds 20°");
  const middle = Math.floor(cuts.length / 2);
  for (const axis of ["x", "y"]) {
    const lower = degrees(Math.atan(trend(cuts.slice(0, middle), axis)));
    const upper = degrees(Math.atan(trend(cuts.slice(middle), axis)));
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || Math.abs(lower - upper) > 3) {
      issues.push((axis === "x" ? "roll" : "pitch") + " estimates disagree across skull levels");
    }
  }
  if (before === null || after === null || after <= before) issues.push("bone Dice did not improve");
  const frame = makeObliqueMpr(volume, { x: center[0] / sx, y: center[1] / sy, z: center[2] / dz });
  for (const view of Object.values(frame.views)) {
    for (const key of ["h", "v", "n"]) {
      const vector = view[key];
      view[key] = basis[0].map((_, i) => basis.reduce((sum, axis, j) => sum + axis[i] * vector[j] * sign[j], 0));
    }
  }
  return { frame, correction, center: sellarRoof && center.map((value, i) => origin[i] + value * sign[i]), before, after, issues };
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
      const image = await request.promise;
      if (!isCurrent()) return null;
      const pixels = image.getPixelData();
      if (pixels.length !== rows * cols) throw Error("Unexpected source dimensions.");
      const slope = image.slope ?? 1, intercept = image.intercept ?? 0;
      if (z === Math.floor(depth / 2)) {
        reference = { windowCenter: image.windowCenter, windowWidth: image.windowWidth, invert: image.invert };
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
