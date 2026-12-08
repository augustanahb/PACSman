"use strict";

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
in vec2 screen;
out vec4 color;
uniform sampler3D voxels;
uniform vec3 extent, signs, camera, right, up, voxelStep;
uniform vec2 viewportScale, pan;
uniform int preset;

float sampleHu(vec3 p) {
  return texture(voxels, clamp(p / extent * signs + 0.5, 0.0, 1.0)).r;
}

vec4 material(float hu) {
  if (preset == 0) return vec4(mix(vec3(.71,.50,.33),vec3(1.,.91,.75),
    smoothstep(350.,1000.,hu)), smoothstep(235.,650.,hu) * .17);
  if (preset == 1) return vec4(mix(vec3(.65,.32,.23),vec3(.98,.78,.60),
    smoothstep(10.,300.,hu)), smoothstep(-90.,110.,hu) * (1.0-smoothstep(250.,600.,hu)) * .12);
  if (preset == 3) return vec4(mix(vec3(.97,.37,.26),vec3(1.,.91,.75),
    smoothstep(330.,750.,hu)), smoothstep(105.,400.,hu) * .16);
  return vec4(.62,.83,.90, smoothstep(-940.,-800.,hu) *
    (1.0-smoothstep(-470.,-270.,hu)) * .12);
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
    const float stepSize = .004;
    for (int i = 0; i < 450; ++i) {
      float t = enter + (float(i) + .5) * stepSize;
      if (t >= leave || accum.a > .985) break;
      vec3 p = origin + ray * t;
      vec4 m = material(sampleHu(p));
      if (m.a < .002) continue;
      vec3 dx = vec3(voxelStep.x,0.,0.), dy = vec3(0.,voxelStep.y,0.), dz = vec3(0.,0.,voxelStep.z);
      vec3 gradient = vec3(sampleHu(p+dx)-sampleHu(p-dx),
        sampleHu(p+dy)-sampleHu(p-dy),sampleHu(p+dz)-sampleHu(p-dz)) / voxelStep;
      float light = .42 + .58 * abs(dot(normalize(gradient + vec3(.001)), camera));
      accum.rgb += (1. - accum.a) * m.rgb * light * m.a;
      accum.a += (1. - accum.a) * m.a;
    }
  }
  color = vec4(accum.rgb + (1.-accum.a)*vec3(.028,.036,.044), 1.);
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

function createVolumeRenderer(panel, volume) {
  // A fresh canvas releases the previous series' WebGL resources on mode exit.
  const canvas = document.createElement("canvas");
  canvas.className = "volume-canvas";
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "3D CT volume");
  canvas.title = "Drag to rotate. Shift-drag to pan. Right-drag or scroll to zoom.";
  panel.querySelector(".volume-canvas").replaceWith(canvas);
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false });
  if (!gl) throw Error("3D mode requires WebGL 2.");
  let program, texture;
  try {
    program = volumeProgram(gl);
    texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, texture);
    for (const key of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, key, gl.LINEAR);
    for (const key of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
      gl.texParameteri(gl.TEXTURE_3D, key, gl.CLAMP_TO_EDGE);
    }
    const { cols, rows, spacing, dz, axes } = volume.geometry;
    const limit = Math.min(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE), 256);
    const dimensions = [cols, rows, volume.depth];
    const size = dimensions.map(count => Math.min(count, limit));
    const physical = [cols * spacing[1], rows * spacing[0], volume.depth * dz];
    const extent = physical.map(length => length / Math.max(...physical));
    const [nx, ny, nz] = size;
    gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R16F, nx, ny, nz);
    const slab = new Float32Array(nx * ny);
    for (let z = 0; z < nz; z++) {
      const source = volume.slices[Math.min(volume.depth - 1, Math.floor((z + .5) * volume.depth / nz))];
      for (let y = 0; y < ny; y++) {
        const row = Math.min(rows - 1, Math.floor((y + .5) * rows / ny)) * cols;
        for (let x = 0; x < nx; x++) {
          const index = row + Math.min(cols - 1, Math.floor((x + .5) * cols / nx));
          slab[y * nx + x] = source.pixels[index] * source.slope + source.intercept;
        }
      }
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z, nx, ny, 1, gl.RED, gl.FLOAT, slab);
    }
    if (gl.getError() !== gl.NO_ERROR) throw Error("The graphics device could not load this CT volume.");
    gl.useProgram(program);
    const uniform = Object.fromEntries(["extent","signs","camera","right","up","viewportScale","pan","voxelStep","preset"]
      .map(name => [name, gl.getUniformLocation(program, name)]));
    gl.uniform3fv(uniform.extent, extent);
    gl.uniform3f(uniform.signs, Math.sign(axes[0]), Math.sign(axes[4]), 1);
    gl.uniform3fv(uniform.voxelStep, extent.map((length, axis) => length / size[axis]));
    const orientation = panel.querySelector(".volume-orientation");
    let azimuth = -Math.PI / 3, elevation = .24, zoom = 1, panX = 0, panY = 0, frame = 0, pointer;
    const preset = panel.querySelector("#volume-preset");
    const views = {
      anterior: [-Math.PI / 2, 0], posterior: [Math.PI / 2, 0],
      right: [Math.PI, 0], left: [0, 0],
      superior: [-Math.PI / 2, Math.PI / 2], inferior: [-Math.PI / 2, -Math.PI / 2],
    };
    const events = new AbortController();
    const options = { signal: events.signal };
    function render() {
      frame = 0;
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      const quality = Math.min(1, (pointer ? 420 : 800) / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * quality));
      canvas.height = Math.max(1, Math.round(height * quality));
      const horizontal = [-Math.sin(azimuth), Math.cos(azimuth), 0];
      const camera = [Math.cos(azimuth) * Math.cos(elevation), Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation)];
      const upward = mprCross(camera, horizontal);
      const aspect = width / height;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform3fv(uniform.camera, camera);
      gl.uniform3fv(uniform.right, horizontal);
      gl.uniform3fv(uniform.up, upward);
      gl.uniform2f(uniform.viewportScale, .76 * Math.max(1, aspect) / zoom, .76 * Math.max(1, 1/aspect) / zoom);
      gl.uniform2f(uniform.pan, panX, panY);
      gl.uniform1i(uniform.preset, Number(preset.value));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      drawOrientationCube(orientation, horizontal, upward, camera);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(render);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    preset.addEventListener("change", schedule, options);
    for (const button of panel.querySelectorAll("[data-volume-view]")) {
      button.addEventListener("click", () => {
        [azimuth, elevation] = views[button.dataset.volumeView];
        schedule();
      }, options);
    }
    canvas.addEventListener("pointerdown", event => {
      if (event.button !== 0 && event.button !== 2) return;
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY,
        mode: event.button === 2 ? "zoom" : event.shiftKey ? "pan" : "rotate" };
    }, options);
    canvas.addEventListener("pointermove", event => {
      if (!pointer || pointer.id !== event.pointerId) return;
      const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
      if (pointer.mode === "zoom") {
        zoom = Math.max(.4, Math.min(5, zoom * Math.exp(-dy * .01)));
      } else if (pointer.mode === "pan") {
        panX += dx * 2 / canvas.clientWidth;
        panY -= dy * 2 / canvas.clientHeight;
      } else {
        azimuth -= dx * .009;
        elevation = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, elevation + dy * .009));
      }
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      schedule();
    }, options);
    canvas.addEventListener("lostpointercapture", () => { pointer = null; schedule(); }, options);
    canvas.addEventListener("contextmenu", event => event.preventDefault(), options);
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      zoom = Math.max(.4, Math.min(5, zoom * Math.exp(-event.deltaY * .002)));
      schedule();
    }, { ...options, passive: false });
    canvas.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-"].includes(event.key)) return;
      event.preventDefault();
      if (event.key === "ArrowLeft") azimuth += .12;
      if (event.key === "ArrowRight") azimuth -= .12;
      if (event.key === "ArrowUp") elevation = Math.min(Math.PI / 2, elevation + .12);
      if (event.key === "ArrowDown") elevation = Math.max(-Math.PI / 2, elevation - .12);
      if (event.key === "+" || event.key === "=") zoom = Math.min(5, zoom * 1.15);
      if (event.key === "-") zoom = Math.max(.4, zoom / 1.15);
      schedule();
    }, options);
    schedule();
    return () => {
      events.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
      gl.deleteTexture(texture);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  } catch (error) {
    gl.deleteTexture(texture);
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    throw error;
  }
}
