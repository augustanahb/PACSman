"use strict";

/*
 * Bone and vessel transfer points, ray jitter, and headlight shading adapted from SYNChrotron.
 * https://github.com/jpchanmd/SYNChrotron
 *
 * MIT License
 * Copyright (c) 2026 jpchanmd
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const maxVolumeExclusions = 8;

const volumeVertexShader = `#version 300 es
out vec2 screen;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0;
  screen = p;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const volumeFragmentShader = `#version 300 es
precision highp float;
precision highp sampler3D;
precision highp sampler2DArray;
in vec2 screen;
out vec4 color;
uniform sampler3D voxels;
uniform sampler2D vascularTransfer;
uniform vec2 vascularHuRange;
uniform sampler2DArray exclusions;
uniform vec4 exclusionX[${maxVolumeExclusions}], exclusionY[${maxVolumeExclusions}];
uniform int exclusionCount;
uniform bool hasCutaway;
uniform int includeMasks[${maxVolumeExclusions}];
uniform vec3 extent, signs, camera, right, up, normalStep;
uniform vec2 viewportScale, pan;
uniform int preset;
uniform float opacity, thresholdShift, stepSize, boneReferenceStep;

float sampleHu(vec3 p) {
  return texture(voxels, clamp(p / extent * signs + 0.5, 0.0, 1.0)).r;
}

vec4 boneMaterial(float hu) {
  if (hu <= 180.0) return vec4(0.0);
  const vec4 onset = vec4(190.0, 130.0, 90.0, 0.0);
  const vec4 lightBone = vec4(225.0, 195.0, 150.0, 76.5);
  const vec4 denseBone = vec4(240.0, 230.0, 210.0, 178.5);
  const vec4 corticalBone = vec4(255.0, 255.0, 250.0, 229.5);
  if (hu < 260.0) return mix(onset, lightBone, (hu - 180.0) / 80.0) / 255.0;
  if (hu < 500.0) return mix(lightBone, denseBone, (hu - 260.0) / 240.0) / 255.0;
  return mix(denseBone, corticalBone, clamp((hu - 500.0) / 1000.0, 0.0, 1.0)) / 255.0;
}

vec4 material(float hu) {
  if (preset == 3 || preset == 5) return texture(vascularTransfer, vec2((hu - vascularHuRange.x) / vascularHuRange.y, .5));
  hu -= preset == 4 ? max(0.0, thresholdShift) : thresholdShift;
  if (preset == 4) return boneMaterial(hu);
  if (preset == 0) {
    float skinReveal = hasCutaway ? 0.0 : smoothstep(1.1, 3.0, opacity);
    return boneMaterial(hu + mix(65.0, 310.0, skinReveal));
  }
  if (preset == 1) return vec4(mix(vec3(.65,.32,.23),vec3(.98,.78,.60),
    smoothstep(10.,300.,hu)), smoothstep(-90.,110.,hu) * (1.0-smoothstep(250.,600.,hu)) * .12);
  return vec4(.62,.83,.90, smoothstep(-940.,-800.,hu) *
    (1.0-smoothstep(-470.,-270.,hu)) * .12);
}

bool isExcluded(vec3 point) {
  for (int i = 0; i < ${maxVolumeExclusions}; i++) {
    if (i >= exclusionCount) break;
    vec4 p = vec4(point, 1.0);
    vec2 uv = vec2(dot(p, exclusionX[i]), dot(p, exclusionY[i]));
    bool inside = all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0))) &&
        texture(exclusions, vec3(uv, float(i))).r > .5;
    if (inside != (includeMasks[i] == 1)) return true;
  }
  return false;
}

void main() {
  vec2 point = (screen - pan) * viewportScale;
  vec3 origin = camera * 2.0 + right * point.x + up * point.y;
  vec3 ray = -camera;
  vec3 inv = sign(ray + vec3(1e-8)) / max(abs(ray), vec3(1e-6));
  vec3 a = (-extent * .5 - origin) * inv;
  vec3 b = ( extent * .5 - origin) * inv;
  vec3 near = min(a,b), far = max(a,b);
  float enter = max(max(near.x,near.y),near.z);
  float leave = min(min(far.x,far.y),far.z);
  vec4 accum = vec4(0.0);
  if (leave > enter) {
    // Offset neighbouring rays within one sample so they do not all
    // cross the bone surface on the same set of depth planes.
    float phase = fract(sin(dot(screen, vec2(12.9898, 78.233))) * 43758.5453);
    vec3 lamp = normalize(camera + right * .27 + up * .4);
    vec3 halfway = normalize(camera + lamp);
    for (int i = 0; i < 4000; ++i) {
      float t = enter + (float(i) + phase) * stepSize;
      if (t >= leave || accum.a > ((preset == 3 || preset == 5) ? .97 : .985)) break;
      vec3 p = origin + ray * t;
      vec4 m = material(sampleHu(p));
      if (m.a <= ((preset == 3 || preset == 5) ? .002 : 0.0)) continue;
      if (preset == 3 || preset == 5) {
        m.a = 1.0 - pow(1.0 - m.a, stepSize / boneReferenceStep);
      } else if (preset == 0 || preset == 4) {
        m.a = 1.0 - pow(1.0 - min(1.0, m.a * opacity), stepSize / boneReferenceStep);
      } else {
        m.a = 1.0 - pow(1.0 - m.a, opacity * stepSize / .004);
      }
      if (preset != 3 && preset != 5 && m.a < .002) continue;
      if (isExcluded(p)) continue;
      vec3 dx = vec3(normalStep.x,0.,0.), dy = vec3(0.,normalStep.y,0.), dz = vec3(0.,0.,normalStep.z);
      vec3 gradient = vec3(sampleHu(p+dx)-sampleHu(p-dx),
        sampleHu(p+dy)-sampleHu(p-dy),sampleHu(p+dz)-sampleHu(p-dz)) / normalStep;
      vec3 lit = m.rgb;
      if (preset == 0 || preset == 3 || preset == 4 || preset == 5) {
        if (length(gradient) > .00001) {
          float facing = abs(dot(normalize(gradient), camera));
          lit = m.rgb * (.28 + .72 * facing) + vec3(.3 * pow(facing, 40.0));
        }
      } else {
        vec3 normal = normalize(-gradient + vec3(.001));
        if (dot(normal, camera) < 0.) normal = -normal;
        float diffuse = max(0.0, dot(normal, lamp));
        float shine = pow(max(0.0, dot(normal, halfway)), 16.0);
        lit = m.rgb * (.34 + .66 * diffuse) + vec3(.15 * shine);
      }
      accum.rgb += (1. - accum.a) * lit * m.a;
      accum.a += (1. - accum.a) * m.a;
    }
  }
  color = vec4(accum.rgb, 1.);
}`;

function volumeProgram(gl) {
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, volumeVertexShader], [gl.FRAGMENT_SHADER, volumeFragmentShader]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    const compiled = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
    if (compiled) gl.attachShader(program, shader);
    gl.deleteShader(shader);
    if (!compiled) {
      gl.deleteProgram(program);
      throw Error("Could not start the 3D renderer.");
    }
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    throw Error("Could not link the 3D renderer.");
  }
  return program;
}

function drawOrientationCube(canvas, right, up, camera) {
  const ctx = canvas.getContext("2d");
  const center = canvas.width / 2;
  const project = p => [center + 38 * mprDot(p, right), center - 38 * mprDot(p, up)];
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = "#6ac88b";
  ctx.fillStyle = "#c1f8ca";
  ctx.lineWidth = 1.25;
  ctx.font = "bold 14px system-ui";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const faces = [["R", "L"], ["A", "P"], ["F", "H"]];
  for (let axis = 0; axis < 3; axis++) {
    const facing = Math.sign(camera[axis]);
    if (Math.abs(camera[axis]) < .06) continue;
    const corners = [[-1,-1],[1,-1],[1,1],[-1,1]].map(([u,v]) => {
      const p = [u,v];
      p.splice(axis,0,facing);
      return project(p);
    });
    ctx.beginPath();
    corners.forEach(([x,y], i) => i ? ctx.lineTo(x,y) : ctx.moveTo(x,y));
    ctx.closePath();
    ctx.stroke();
    if (Math.abs(camera[axis]) > .23) {
      const p = [0,0,0];
      p[axis] = facing;
      ctx.fillText(faces[axis][facing > 0 ? 1 : 0], ...project(p));
    }
  }
}

function createVolumeRenderer(panel, volume, log, textureBudget, hardwareTier = () => undefined) {
  const setupStarted = performance.now();
  // A fresh canvas releases the previous series' WebGL resources on mode exit.
  const canvas = document.createElement("canvas");
  canvas.className = "volume-canvas";
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "3D CT volume");
  canvas.title = "Left-drag to rotate. Middle + left-drag to pan. Middle + right-drag or scroll to zoom. Middle-drag up to reveal lower-density tissue, down to hide it. Middle-drag right to increase opacity. Ctrl-drag left or right to adjust threshold.";
  panel.querySelector(".volume-canvas").replaceWith(canvas);
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false });
  if (!gl) {
    log("webgl-unavailable");
    throw Error("3D mode requires WebGL 2.");
  }
  let program, texture, exclusionTexture, vascularTexture;
  try {
    log("webgl-ready", { maxTexture3D: gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) });
    program = volumeProgram(gl);
    const { cols, rows, spacing, dz, axes } = volume.geometry;
    const limit = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
    const depth = Math.min(volume.depth, limit);
    const quality = panel.querySelector("#volume-quality");
    const native = quality.value === "native";
    const maxScale = Math.min(1, Math.min(native ? limit : 384, limit) / Math.max(cols, rows));
    let size, attempted;
    const auxiliaryBytes = 512 * 512 * maxVolumeExclusions + 4096;
    const capMiB = textureBudget == null ? Infinity : (textureBudget - auxiliaryBytes) / 1048576;
    let uploadMs = 0;
    const budgets = (native ? [256, 128, 64] : [96, 64, 32]).map(budget => Math.min(budget, capMiB));
    for (const budget of [...new Set(budgets)]) {
      if (budget <= 0) break;
      // Spend the texture budget on in-plane detail while preserving Z coverage.
      const scale = Math.min(maxScale, Math.sqrt(budget * 1024 * 1024 / (2 * cols * rows * depth)));
      const dimensions = [Math.max(1, Math.floor(cols * scale)), Math.max(1, Math.floor(rows * scale)), depth];
      if (dimensions.reduce((count, dimension) => count * dimension, 2) > budget * 1048576) continue;
      if (attempted && dimensions.every((count, axis) => count === attempted[axis])) break;
      attempted = dimensions;
      texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_3D, texture);
      gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16F, ...dimensions);
      const error = gl.getError();
      if (error === gl.NO_ERROR) {
        size = dimensions;
        break;
      }
      log("texture-allocation-error", { code: error, budgetMiB: budget });
      gl.deleteTexture(texture);
      texture = null;
      if (gl.isContextLost()) break;
    }
    if (!size) throw Error("The graphics device could not allocate a 3D texture for this CT.");
    for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, key, gl.LINEAR);
    for (const key of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
      gl.texParameteri(gl.TEXTURE_3D, key, gl.CLAMP_TO_EDGE);
    }
    const physical = [cols * spacing[1], rows * spacing[0], volume.depth * dz];
    const extent = physical.map(length => length / Math.max(...physical));
    const [nx, ny, nz] = size;
    // Sample at the center of each output texel. Interpolating here avoids
    // periodic skipped columns/rows before WebGL's own trilinear sampling.
    const sampleAxis = (input, output) => Array.from({ length: output }, (_, index) => {
      const position = Math.max(0, Math.min(input - 1, (index + .5) * input / output - .5));
      const lo = Math.floor(position);
      return { lo, hi: Math.min(input - 1, lo + 1), fraction: position - lo };
    });
    const xs = sampleAxis(cols, nx), ys = sampleAxis(rows, ny);
    const half = typeof Float16Array === "function";
    const slab = half ? new Float16Array(nx * ny) : new Float32Array(nx * ny);
    const upload = half ? new Uint16Array(slab.buffer) : slab;
    let minHu = Infinity, maxHu = -Infinity;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    for (let z = 0; z < nz; z++) {
      const source = volume.slices[Math.min(volume.depth - 1, Math.floor((z + .5) * volume.depth / nz))];
      const { pixels, slope, intercept } = source;
      for (let y = 0; y < ny; y++) {
        const row = ys[y].lo * cols, nextRow = ys[y].hi * cols, fy = ys[y].fraction;
        for (let x = 0; x < nx; x++) {
          const { lo, hi, fraction } = xs[x];
          const top = pixels[row + lo] + (pixels[row + hi] - pixels[row + lo]) * fraction;
          const bottom = pixels[nextRow + lo] + (pixels[nextRow + hi] - pixels[nextRow + lo]) * fraction;
          const hu = (top + (bottom - top) * fy) * slope + intercept;
          slab[y * nx + x] = hu;
          if (hu < minHu) minHu = hu;
          if (hu > maxHu) maxHu = hu;
        }
      }
      const startUpload = performance.now();
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z, nx, ny, 1, gl.RED, half ? gl.HALF_FLOAT : gl.FLOAT, upload);
      uploadMs += performance.now() - startUpload;
    }
    const uploadError = gl.getError();
    if (uploadError !== gl.NO_ERROR) {
      log("texture-upload-error", { code: uploadError });
      throw Error("The graphics device could not load this CT volume.");
    }
    log("texture-ready", { textureBytes: nx * ny * nz * 2 + auxiliaryBytes,
      textureBudgetBytes: textureBudget, uploadSubmitMs: Math.round(uploadMs),
      textureSize: size, sourceSlices: volume.depth, setupMs: Math.round(performance.now() - setupStarted) });
    const maskSize = 512;
    const mask = document.createElement("canvas");
    mask.width = mask.height = maskSize;
    const maskContext = mask.getContext("2d", { willReadFrequently: true });
    exclusionTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, exclusionTexture);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8, maskSize, maskSize, maxVolumeExclusions);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.useProgram(program);
    // SYNChrotron's Vessels + bone RGBA transfer points.
    const vascularPoints = [
      [90, 0, 0, 0, 0], [160, 150, 25, 20, 0], [260, 215, 60, 45, .4],
      [450, 245, 215, 195, .75], [1500, 255, 255, 250, .9],
    ];
    const skinPoints = [
      [-700, 0, 0, 0, 0], [-450, 215, 160, 130, 0], [-300, 225, 175, 145, .5],
      [100, 235, 195, 170, .6], [400, 245, 240, 230, .9],
    ];
    const huRange = maxHu - minHu || 1;
    const vascularLut = new Uint8Array(1024 * 4);
    vascularTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, vascularTexture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1024, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.activeTexture(gl.TEXTURE1);
    let lastVascularPreset, lastVascularOpacity, lastVascularShift;
    function updateVascularTransfer(preset, opacity, shift) {
      if (lastVascularPreset === preset && lastVascularOpacity === opacity && lastVascularShift === shift) return;
      lastVascularPreset = preset;
      const points = preset === 5 ? skinPoints : vascularPoints;
      lastVascularOpacity = opacity;
      lastVascularShift = shift;
      let segment = 0;
      for (let i = 0; i < 1024; i++) {
        const hu = minHu + i * huRange / 1023 - shift;
        while (segment < points.length - 2 && hu > points[segment + 1][0]) segment++;
        const left = points[segment], right = points[segment + 1];
        const t = Math.max(0, Math.min(1, (hu - left[0]) / (right[0] - left[0])));
        for (let channel = 1; channel <= 4; channel++) {
          const value = left[channel] + t * (right[channel] - left[channel]);
          vascularLut[i * 4 + channel - 1] = channel === 4 ? Math.min(1, opacity * value) * 255 : value;
        }
      }
      gl.activeTexture(gl.TEXTURE2);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1024, 1, gl.RGBA, gl.UNSIGNED_BYTE, vascularLut);
      gl.activeTexture(gl.TEXTURE1);
    }
    const uniform = Object.fromEntries(["extent","signs","camera","right","up","viewportScale","pan","normalStep","preset","vascularTransfer","vascularHuRange",
      "opacity","thresholdShift","stepSize","boneReferenceStep","exclusions","exclusionCount","hasCutaway","includeMasks[0]","exclusionX[0]","exclusionY[0]"]
      .map(name => [name, gl.getUniformLocation(program, name)]));
    gl.uniform3fv(uniform.extent, extent);
    gl.uniform1i(uniform.exclusions, 1);
    gl.uniform1i(uniform.vascularTransfer, 2);
    gl.uniform2f(uniform.vascularHuRange, minHu, huRange);
    gl.uniform3f(uniform.signs, Math.sign(axes[0]), Math.sign(axes[4]), 1);
    const voxel = extent.map((length, axis) => length / size[axis]);
    const radius = 1.35 * voxel.slice().sort((a, b) => a - b)[1];
    const smoothNormalStep = voxel.map(value => Math.max(radius, value));
    const referenceStep = Math.min(...voxel);
    const fineStep = Math.max(Math.hypot(...extent) / 4000, referenceStep * .5, .15 / Math.max(...physical));
    const orientation = panel.querySelector(".volume-orientation");
    let azimuth = -Math.PI / 2, elevation = 0, zoom = 1, panX = 0, panY = 0, frame = 0, pointer;
    let thresholdShift = 0;
    const preset = panel.querySelector("#volume-preset");
    const opacity = panel.querySelector("#volume-opacity");
    const qualityLevels = {
      low: { pixels: 640, step: 2.5 },
      balanced: { pixels: 960, step: 1.5 },
      high: { pixels: 1440, step: 1 },
      native: { pixels: Infinity, step: 1 },
    };
    const outline = panel.querySelector(".volume-outline");
    const outlineContext = outline.getContext("2d");
    const excludeButton = panel.querySelector("#volume-exclude");
    const undoExclusion = panel.querySelector("#volume-undo-exclusion");
    const clearExclusions = panel.querySelector("#volume-clear-exclusions");
    const exclusions = [];
    const exclusionX = new Float32Array(maxVolumeExclusions * 4);
    const exclusionY = new Float32Array(maxVolumeExclusions * 4);
    const includeMasks = new Int32Array(maxVolumeExclusions);
    const maskMenu = panel.querySelector(".volume-mask-menu");
    const maskTrigger = maskMenu.querySelector("summary");
    const maskButtons = [...maskMenu.querySelectorAll("[data-mask]")];
    let maskTool = maskButtons[0];
    const autoLevels = ["low", "balanced", "high"];
    let frameRequested = 0;
    let autoLevel = 1;
    let lastFrame = 0;
    let slowFrames = 0;
    let fastFrames = 0;
    let excluding = false;
    maskMenu.open = false;
    const viewMenu = panel.querySelector(".volume-view-menu");
    const viewTrigger = viewMenu.querySelector("summary");
    const viewButtons = viewMenu.querySelectorAll("[data-volume-view]");
    const selectViewButton = name => {
      viewButtons.forEach(button => button.setAttribute("aria-pressed", button.dataset.volumeView === name));
    };
    viewMenu.open = false;
    selectViewButton("anterior");
    const views = {
      anterior: [-Math.PI / 2, 0], posterior: [Math.PI / 2, 0],
      right: [Math.PI, 0], left: [0, 0],
      superior: [-Math.PI / 2, Math.PI / 2], inferior: [-Math.PI / 2, -Math.PI / 2],
    };
    const events = new AbortController();
    const options = { signal: events.signal };
    function updateExclusions() {
      const full = exclusions.length >= maxVolumeExclusions;
      if (full) excluding = false;
      excludeButton.disabled = full;
      maskButtons.forEach(button => {
        button.disabled = full;
        button.setAttribute("aria-pressed", button === maskTool);
      });
      excludeButton.setAttribute("aria-pressed", excluding);
      canvas.classList.toggle("is-excluding", excluding);
      undoExclusion.disabled = clearExclusions.disabled = !exclusions.length;
      schedule();
    }
    function projectedView() {
      const right = [-Math.sin(azimuth), Math.cos(azimuth), 0];
      const camera = [Math.cos(azimuth) * Math.cos(elevation), Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation)];
      const up = mprCross(camera, right);
      const aspect = canvas.clientWidth / canvas.clientHeight;
      return { camera, right, up, panX, panY, xScale: .76 * Math.max(1, aspect) / zoom,
        yScale: .76 * Math.max(1, 1/aspect) / zoom };
    }
    function trace(context, points, width, height) {
      context.beginPath();
      points.forEach(({ x, y }, i) => i ? context.lineTo(x * width, y * height) : context.moveTo(x * width, y * height));
      context.closePath();
    }
    function outlinePoint(event) {
      const rect = canvas.getBoundingClientRect();
      return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
    }
    function maskPoints({ points, shape, aspect }) {
      if (shape === "freehand") return points;
      const [start, end] = points;
      if (shape === "rectangle") return [start, { x: end.x, y: start.y }, end, { x: start.x, y: end.y }];
      const x = (start.x + end.x) / 2, y = (start.y + end.y) / 2;
      const radius = Math.min(Math.abs(end.x - start.x) * aspect, Math.abs(end.y - start.y)) / 2;
      return Array.from({ length: 96 }, (_, i) => {
        const angle = i * Math.PI / 48;
        return { x: x + Math.cos(angle) * radius / aspect, y: y + Math.sin(angle) * radius };
      });
    }
    function drawOutline() {
      outlineContext.clearRect(0, 0, outline.width, outline.height);
      if (!pointer?.points) return;
      trace(outlineContext, maskPoints(pointer), outline.width, outline.height);
      outlineContext.fillStyle = "#6ac88b30";
      outlineContext.strokeStyle = "#91e7aa";
      outlineContext.lineWidth = 1.5;
      outlineContext.fill("evenodd");
      outlineContext.stroke();
    }
    function applyExclusion(points, view, include) {
      if (points.length < 3) return;
      const area = Math.abs(points.reduce((sum, p, i) => {
        const next = points[(i + 1) % points.length];
        return sum + p.x * next.y - p.y * next.x;
      }, 0));
      if (area < .0001) return;
      maskContext.clearRect(0, 0, maskSize, maskSize);
      trace(maskContext, points, maskSize, maskSize);
      maskContext.fill("evenodd");
      const rgba = maskContext.getImageData(0, 0, maskSize, maskSize).data;
      const alpha = new Uint8Array(maskSize * maskSize);
      for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3];
      const layer = exclusions.length;
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, maskSize, maskSize, 1, gl.RED, gl.UNSIGNED_BYTE, alpha);
      const { right, up, xScale, yScale } = view;
      exclusionX.set([...right.map(value => value / (2 * xScale)), .5 + view.panX / 2], layer * 4);
      exclusionY.set([...up.map(value => -value / (2 * yScale)), .5 - view.panY / 2], layer * 4);
      includeMasks[layer] = Number(include);
      exclusions.push(layer);
      updateExclusions();
    }
    let previousFrameAt = 0;
    let lastSample = -Infinity;
    let previousQuality;
    // Auto quality stays coarse while the view moves. Once it rests, the same view is drawn once at the
    // sharpest level this graphics chip can finish quickly, judged by how long it took on the last frame.
    const refineLimitMs = 250;
    let refineTimer = 0;
    let remeasured = false;
    function refineWhenStill(drawn) {
      const drawnAt = performance.now();
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (events.signal.aborted || gl.isContextLost()) return;
        const elapsed = performance.now() - drawnAt;
        const state = gl.clientWaitSync(fence, 0, 0);
        if (state === gl.TIMEOUT_EXPIRED && elapsed < refineLimitMs) {
          refineTimer = setTimeout(poll, 4);
          return;
        }
        gl.deleteSync(fence);
        if (state !== gl.ALREADY_SIGNALED && state !== gl.CONDITION_SATISFIED) return;
        const longest = Math.max(canvas.clientWidth, canvas.clientHeight);
        const work = ({ pixels, step }) => Math.min(longest, pixels) ** 2 / step;
        const best = ["high", "balanced"].find(name => work(qualityLevels[name]) > work(qualityLevels[drawn]) &&
          elapsed * work(qualityLevels[name]) / work(qualityLevels[drawn]) <= refineLimitMs);
        if (best) {
          refineTimer = setTimeout(() => {
            if (!pointer && !frame) render(performance.now(), best);
          }, Math.max(0, 150 - elapsed));
        } else if (!remeasured) {
          // The first frame also waits for the volume upload, so measure once more.
          remeasured = true;
          schedule();
        }
      };
      refineTimer = setTimeout(poll, 0);
    }
    function render(now, refined) {
      const started = performance.now();
      clearTimeout(refineTimer);
      frame = 0;
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      const tier = hardwareTier();
      const cap = tier === "low" ? 0 : tier === "high" ? 2 : 1;
      if (quality.value === "auto" && !refined) {
        autoLevel = Math.min(autoLevel, cap);
        const elapsed = now - lastFrame;
        const continuous = lastFrame > 0 && elapsed < 250;
        slowFrames = continuous && elapsed > 34 && performance.now() - frameRequested > 18 ? slowFrames + 1 : 0;
        fastFrames = continuous && elapsed < 22 ? fastFrames + 1 : 0;
        if (slowFrames >= 3 && autoLevel > 0) {
          autoLevel--;
          slowFrames = 0;
        } else if (fastFrames >= 90 && autoLevel < cap) {
          autoLevel++;
          fastFrames = 0;
        }
        lastFrame = now;
      }
      const effectiveQuality = refined ?? (quality.value === "auto" ? autoLevels[autoLevel] : quality.value);
      const level = qualityLevels[effectiveQuality];
      const resolution = Math.min(1, level.pixels / Math.max(width, height));
      const targetWidth = Math.max(1, Math.round(width * resolution));
      const targetHeight = Math.max(1, Math.round(height * resolution));
      if (canvas.width !== targetWidth) canvas.width = targetWidth;
      if (canvas.height !== targetHeight) canvas.height = targetHeight;
      const view = projectedView();
      const { right: horizontal, camera, up: upward } = view;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform3fv(uniform.camera, camera);
      gl.uniform3fv(uniform.right, horizontal);
      gl.uniform3fv(uniform.up, upward);
      gl.uniform2f(uniform.viewportScale, view.xScale, view.yScale);
      gl.uniform2f(uniform.pan, panX, panY);
      const presetId = Number(preset.value);
      if (presetId === 3 || presetId === 5) updateVascularTransfer(presetId, Number(opacity.value), thresholdShift);
      gl.uniform1i(uniform.preset, presetId);
      gl.uniform3fv(uniform.normalStep, presetId === 3 ? voxel : smoothNormalStep);
      gl.uniform1f(uniform.opacity, Number(opacity.value));
      gl.uniform1f(uniform.thresholdShift, thresholdShift);
      gl.uniform1f(uniform.stepSize, fineStep * level.step);
      gl.uniform1f(uniform.boneReferenceStep, referenceStep);
      gl.uniform1i(uniform.exclusionCount, exclusions.length);
      gl.uniform1i(uniform.hasCutaway, exclusions.some(layer => !includeMasks[layer]));
      if (exclusions.length) {
        gl.uniform1iv(uniform["includeMasks[0]"], includeMasks);
        gl.uniform4fv(uniform["exclusionX[0]"], exclusionX);
        gl.uniform4fv(uniform["exclusionY[0]"], exclusionY);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!gl.isContextLost()) canvas.classList.add("is-rendered");
      if (quality.value === "auto" && !refined && !pointer && effectiveQuality !== "high") refineWhenStill(effectiveQuality);
      const qualityChanged = previousQuality !== effectiveQuality;
      if (qualityChanged || started - lastSample >= 1000) {
        const code = gl.getError();
        if (code !== gl.NO_ERROR) log("webgl-draw-error", { code });
        log(qualityChanged ? "3d-render-quality" : "3d-frame", {
          quality: quality.value, effectiveQuality, width: targetWidth, height: targetHeight,
          frameGapMs: previousFrameAt ? Math.round(started - previousFrameAt) : null,
          queueMs: Math.round(started - frameRequested), submitMs: Math.round(performance.now() - started),
          contextLost: gl.isContextLost(),
        });
        lastSample = started;
        previousQuality = effectiveQuality;
      }
      previousFrameAt = started;
      if (outline.width !== width) outline.width = width;
      if (outline.height !== height) outline.height = height;
      drawOutline();
      drawOrientationCube(orientation, horizontal, upward, camera);
    }
    function schedule() {
      clearTimeout(refineTimer);
      if (frame) return;
      frameRequested = performance.now();
      frame = requestAnimationFrame(render);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    canvas.addEventListener("webglcontextlost", () => {
      canvas.classList.remove("is-rendered");
      log("webgl-context-lost");
      panel.querySelector(".volume-status").textContent = "3D graphics context lost. Close and reopen 3D to retry.";
    }, options);
    preset.addEventListener("change", () => { thresholdShift = 0; schedule(); }, options);
    opacity.addEventListener("input", schedule, options);
    quality.addEventListener("change", () => {
      autoLevel = 1;
      lastFrame = slowFrames = fastFrames = 0;
      schedule();
    }, options);
    excludeButton.addEventListener("click", () => { excluding = !excluding; updateExclusions(); }, options);
    const selectMaskTool = button => {
      maskTool = button;
      const label = button.textContent.trim();
      excludeButton.title = label;
      excludeButton.setAttribute("aria-label", label);
      excludeButton.replaceChildren(button.querySelector("svg").cloneNode(true));
      updateExclusions();
    };
    for (const button of maskButtons) {
      button.addEventListener("click", () => {
        excluding = true;
        selectMaskTool(button);
        maskMenu.open = false;
        excludeButton.focus();
      }, options);
    }
    maskMenu.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !maskMenu.open) return;
      maskMenu.open = false;
      maskTrigger.focus();
    }, options);
    selectMaskTool(maskTool);
    undoExclusion.addEventListener("click", () => { exclusions.pop(); updateExclusions(); }, options);
    clearExclusions.addEventListener("click", () => { exclusions.length = 0; updateExclusions(); }, options);
    for (const button of viewButtons) {
      button.addEventListener("click", () => {
        [azimuth, elevation] = views[button.dataset.volumeView];
        selectViewButton(button.dataset.volumeView);
        viewMenu.open = false;
        viewTrigger.focus();
        schedule();
      }, options);
    }
    viewMenu.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !viewMenu.open) return;
      viewMenu.open = false;
      viewTrigger.focus();
    }, options);
    document.addEventListener("pointerdown", event => {
      if (viewMenu.open && !viewMenu.contains(event.target)) viewMenu.open = false;
      if (maskMenu.open && !maskMenu.contains(event.target)) maskMenu.open = false;
    }, options);
    canvas.addEventListener("pointerdown", event => {
      if (event.button < 0 || event.button > 2) return;
      event.preventDefault();
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      if (excluding && event.button === 0 && !event.shiftKey && !event.ctrlKey) {
        const [operation, shape] = maskTool.dataset.mask.split("-");
        const start = outlinePoint(event);
        pointer = { id: event.pointerId, shape, include: operation === "include",
          points: [start, start], aspect: canvas.clientWidth / canvas.clientHeight, view: projectedView() };
        return;
      }
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }, options);
    canvas.addEventListener("pointermove", event => {
      if (!pointer || pointer.id !== event.pointerId) return;
      const mode = { 5: "pan", 6: "zoom", 2: "zoom", 4: "middle" }[event.buttons] ??
        (event.buttons === 1 ? (event.ctrlKey ? "threshold" : event.shiftKey ? "pan" : "rotate") : null);
      if (pointer.points && (event.buttons === 5 || event.buttons === 6)) {
        pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
        drawOutline();
      }
      if (pointer.points) {
        if (pointer.shape === "freehand") pointer.points.push(outlinePoint(event));
        else pointer.points[1] = outlinePoint(event);
        drawOutline();
        return;
      }
      const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
      if (!mode) return;
      if (mode === "zoom") {
        zoom = Math.max(.4, Math.min(5, zoom * Math.exp(-dy * .01)));
      } else if (mode === "middle") {
        if (pointer.mode !== mode) {
          if (Math.hypot(dx, dy) < 3) return;
          pointer.middleAxis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
          pointer.opacity = Number(opacity.value);
        }
        if (pointer.middleAxis === "x") {
          pointer.opacity = Math.max(Number(opacity.min), Math.min(Number(opacity.max), pointer.opacity + dx * .01));
          opacity.value = pointer.opacity;

        } else {
          thresholdShift += dy * 2;
        }
      } else if (mode === "threshold") {
        thresholdShift += dx * 2;
      } else if (mode === "pan") {
        panX += dx * 2 / canvas.clientWidth;
        panY -= dy * 2 / canvas.clientHeight;
      } else {
        azimuth -= dx * .009;
        elevation = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, elevation + dy * .009));
        if (dx || dy) selectViewButton(null);
      }
      pointer.mode = mode;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      schedule();
    }, options);
    canvas.addEventListener("pointerup", event => {
      if (pointer?.id === event.pointerId && pointer.points) {
        if (pointer.shape === "freehand") pointer.points.push(outlinePoint(event));
        else pointer.points[1] = outlinePoint(event);
        const { view, include } = pointer;
        const points = maskPoints(pointer);
        pointer = null;
        applyExclusion(points, view, include);
        drawOutline();
      }
    }, options);
    canvas.addEventListener("lostpointercapture", () => { pointer = null; schedule(); }, options);
    canvas.addEventListener("contextmenu", event => event.preventDefault(), options);
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      if (pointer?.points) return;
      zoom = Math.max(.2, Math.min(20, zoom * Math.exp(-event.deltaY * .0015)));
      schedule();
    }, { ...options, passive: false });
    canvas.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-"].includes(event.key)) return;
      event.preventDefault();
      if (pointer?.points) return;
      if (event.key.startsWith("Arrow")) selectViewButton(null);
      if (event.key === "ArrowLeft") azimuth += .12;
      if (event.key === "ArrowRight") azimuth -= .12;
      if (event.key === "ArrowUp") elevation = Math.min(Math.PI / 2, elevation + .12);
      if (event.key === "ArrowDown") elevation = Math.max(-Math.PI / 2, elevation - .12);
      if (event.key === "+" || event.key === "=") zoom = Math.min(5, zoom * 1.15);
      if (event.key === "-") zoom = Math.max(.4, zoom / 1.15);
      schedule();
    }, options);
    updateExclusions();
    return () => {
      canvas.classList.remove("is-rendered");
      events.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(refineTimer);
      gl.deleteTexture(texture);
      gl.deleteTexture(exclusionTexture);
      gl.deleteTexture(vascularTexture);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  } catch (error) {
    gl.deleteTexture(texture);
    gl.deleteTexture(exclusionTexture);
    gl.deleteTexture(vascularTexture);
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    throw error;
  }
}
