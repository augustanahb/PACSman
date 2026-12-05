"use strict";

// Coordinates and translation are in DICOM patient millimeters.
function rotation([x, y, z]) {
  const [a, b, c, d, e, f] = [Math.cos(x), Math.sin(x), Math.cos(y), Math.sin(y), Math.cos(z), Math.sin(z)];
  return [e*c, e*d*b-f*a, e*d*a+f*b, f*c, f*d*b+e*a, f*d*a-e*b, -d, c*b, c*a];
}

function bonePoints(volume) {
  const { size: [nx, ny, nz], origin, spacing, mask } = volume;
  const points = [];
  const center = [0, 0, 0];
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    if (!mask[(z * ny + y) * nx + x]) continue;
    const point = [origin[0] + x * spacing[0], origin[1] + y * spacing[1], origin[2] + z * spacing[2]];
    points.push(point);
    for (let k = 0; k < 3; k++) center[k] += point[k];
  }
  return { points, center: center.map(sum => sum / points.length) };
}

function overlap(points, center, target, targetCenter, matrix, offset, inverse, stride) {
  const { size: [nx, ny, nz], spacing, origin, mask } = target;
  const [a,b,c,d,e,f,g,h,i] = matrix;
  let score = 0;
  for (let n = 0; n < points.length; n += stride) {
    const point = points[n];
    const x = point[0] - center[0] - (inverse ? offset[0] : 0);
    const y = point[1] - center[1] - (inverse ? offset[1] : 0);
    const z = point[2] - center[2] - (inverse ? offset[2] : 0);
    const ix = ((inverse ? a*x+d*y+g*z : a*x+b*y+c*z+offset[0]) + targetCenter[0]-origin[0])/spacing[0];
    const iy = ((inverse ? b*x+e*y+h*z : d*x+e*y+f*z+offset[1]) + targetCenter[1]-origin[1])/spacing[1];
    const iz = ((inverse ? c*x+f*y+i*z : g*x+h*y+i*z+offset[2]) + targetCenter[2]-origin[2])/spacing[2];
    const u = Math.floor(ix), v = Math.floor(iy), w = Math.floor(iz);
    if (u < 0 || v < 0 || w < 0 || u + 1 >= nx || v + 1 >= ny || w + 1 >= nz) continue;
    const p = ix-u, q = iy-v, r = iz-w;
    const j = (w * ny + v) * nx + u;
    const k = j + nx * ny;
    const low = (mask[j]*(1-p)+mask[j+1]*p)*(1-q)+(mask[j+nx]*(1-p)+mask[j+nx+1]*p)*q;
    const high = (mask[k]*(1-p)+mask[k+1]*p)*(1-q)+(mask[k+nx]*(1-p)+mask[k+nx+1]*p)*q;
    score += low * (1-r) + high * r;
  }
  return score / Math.ceil(points.length / stride);
}

function register(fixed, moving) {
  const a = bonePoints(fixed), b = bonePoints(moving);
  if (Math.min(a.points.length, b.points.length) < 600) return null;
  let params = [0, 0, 0, 0, 0, 0];
  const measure = (p, limit) => {
    const matrix = rotation(p), offset = p.slice(3);
    const x = overlap(a.points, a.center, moving, b.center, matrix, offset, false, Math.ceil(a.points.length/limit));
    const y = overlap(b.points, b.center, fixed, a.center, matrix, offset, true, Math.ceil(b.points.length/limit));
    return Math.min(x, y);
  };
  for (const [angle, shift, limit] of [[.14, 7, 2200], [.07, 3.5, 4500], [.035, 1.75, 8500], [.0175, .875, 12000]]) {
    let best = measure(params, limit);
    for (let sweep = 0; sweep < 8; sweep++) {
      let improved = false;
      for (let axis = 0; axis < 6; axis++) for (const sign of [-1, 1]) {
        const candidate = [...params];
        candidate[axis] += sign * (axis < 3 ? angle : shift);
        if (Math.abs(candidate[axis]) > (axis < 3 ? .45 : 30)) continue;
        const score = measure(candidate, limit);
        if (score <= best + .0005) continue;
        params = candidate;
        best = score;
        improved = true;
      }
      if (!improved) break;
    }
  }
  const score = measure(params, 16000);
  if (score < .57) return null;
  return { matrix: rotation(params), offset: params.slice(3), fixedCenter: a.center, movingCenter: b.center, score };
}

// Isolate the compact midline posterior bone in the already cropped body volume.
function vertebralMask(volume) {
  const { size: [nx, ny, nz], spacing, origin, mask } = volume;
  const middle = (nx - 1) / 2;
  const halfWidth = Math.ceil(24 / Math.abs(spacing[0]));
  const left = Math.max(0, Math.round(middle) - halfWidth);
  const right = Math.min(nx, Math.round(middle) + halfWidth + 1);
  // The regional crop starts approximately 25 mm anterior to the FOV center.
  const anterior = spacing[1] > 0 ? origin[1] : origin[1] + (ny - 1) * spacing[1];
  const posteriorDistance = y => origin[1] + y * spacing[1] - anterior;
  const rows = new Float64Array(ny);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) {
    let count = 0;
    for (let x = left; x < right; x++) count += mask[(z * ny + y) * nx + x];
    rows[y] += count;
  }
  let bestRow = -1, bestScore = 0;
  const radius = Math.max(1, Math.round(7 / Math.abs(spacing[1])));
  for (let y = radius; y < ny - radius; y++) {
    const distance = posteriorDistance(y);
    if (distance < 22 || distance > 93) continue;
    let score = 0;
    for (let j = y - radius; j <= y + radius; j++) score += rows[j];
    const centered = score / (1 + Math.abs(distance - 56) / 120);
    if (centered > bestScore) {
      bestScore = centered;
      bestRow = y;
    }
  }
  if (bestRow < 0) return null;
  const result = new Uint8Array(mask.length);
  const halfDepth = Math.ceil(20 / Math.abs(spacing[1]));
  for (let z = 0; z < nz; z++) {
    for (let y = Math.max(0, bestRow - halfDepth); y <= Math.min(ny - 1, bestRow + halfDepth); y++) {
      const start = (z * ny + y) * nx + left;
      result.set(mask.subarray(start, start + right - left), start);
    }
  }
  return { ...volume, mask: result };
}

self.onmessage = ({ data: { fixed, moving, regional } }) => {
  try {
    let transform;
    if (regional) {
      const fixedSpine = vertebralMask(fixed), movingSpine = vertebralMask(moving);
      if (fixedSpine && movingSpine) {
        transform = register(fixedSpine, movingSpine);
        if (transform) transform.vertebral = true;
      }
    } else transform = register(fixed, moving);
    self.postMessage({ transform });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
