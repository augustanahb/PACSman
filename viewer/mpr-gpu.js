"use strict";

// Rotated views and slabs drawn by the graphics chip. The result is read back as the same 16-bit image that
// planObliqueMpr makes, so windowing, HU and measurements do not change. plan() returns nothing when the chip
// cannot be used or is not ready yet, and the caller then draws on the processor.
const mprGpu = (() => {
  const mib = 1024 ** 2;
  const vertexSource = `#version 300 es
    void main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.); }`;
  // Voxels are read one by one and mixed here. The chip's own filter only has 256 steps between two voxels,
  // which would change HU values at sharp edges.
  const fragmentSource = `#version 300 es
    precision highp float; precision highp int; precision highp TYPE;
    uniform TYPE volume;
    uniform vec3 origin, dx, dy, normal;
    uniform ivec3 size;
    uniform float gap, gain, shift;
    uniform int count, sign, empty;
    uniform bool mean;
    out highp uint color;
    float at(ivec3 p) { return float(texelFetch(volume, min(p, size - 1), 0).r); }
    void main() {
      vec3 start = origin + dx * floor(gl_FragCoord.x) + dy * floor(gl_FragCoord.y);
      vec3 last = vec3(size - 1);
      float best = -1e30, sum = 0., hits = 0.;
      for (int i = 0; i < count; i++) {
        vec3 p = start + normal * ((float(i) - float(count - 1) * .5) * gap);
        if (any(lessThan(p, vec3(-.001))) || any(greaterThan(p, last + .001))) continue;
        p = clamp(p, vec3(0), last);
        ivec3 a = ivec3(p);
        vec3 f = p - vec3(a);
        vec4 near = vec4(at(a), at(a + ivec3(1, 0, 0)), at(a + ivec3(0, 1, 0)), at(a + ivec3(1, 1, 0)));
        if (f.z > 0.) near = mix(near, vec4(at(a + ivec3(0, 0, 1)), at(a + ivec3(1, 0, 1)), at(a + ivec3(0, 1, 1)), at(a + ivec3(1))), f.z);
        vec2 row = mix(near.xz, near.yw, f.x);
        float value = mix(row.x, row.y, f.y);
        best = max(best, value * float(sign));
        sum += value;
        hits++;
      }
      if (mean && hits > 0.) best = sum / hits;
      color = best < -1e29 ? uint(empty) : uint(clamp(floor(best * float(sign) * gain + shift + .5), 0., 65535.));
    }`;
  let gl, failed = false, programs = new Map(), target, framebuffer, idle;
  // The volume on the chip: { volume (weak), texture, program, bytes, next, ready }.
  let held;
  let limitBytes = 0;
  // Time of a full-size drawing, averaged over the last few, and how many there were.
  let drawMs, draws = 0;

  function fail() {
    failed = true;
    release();
  }

  function context() {
    if (gl || failed) return gl;
    const canvas = document.createElement("canvas");
    canvas.addEventListener("webglcontextlost", fail);
    gl = canvas.getContext("webgl2", { antialias: false, depth: false, failIfMajorPerformanceCaveat: true, powerPreference: "low-power" });
    if (!gl) failed = true;
    return gl;
  }

  function release() {
    clearTimeout(idle);
    held = undefined;
    programs = new Map();
    target = framebuffer = undefined;
    drawMs = undefined;
    draws = 0;
    const old = gl;
    gl = undefined;
    old?.canvas.removeEventListener("webglcontextlost", fail);
    old?.getExtension("WEBGL_lose_context")?.loseContext();
  }

  function program(type) {
    if (programs.has(type)) return programs.get(type);
    const result = gl.createProgram();
    for (const [kind, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource.replaceAll("TYPE", type)]]) {
      const shader = gl.createShader(kind);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(result, shader);
    }
    gl.linkProgram(result);
    programs.set(type, { result });
    return programs.get(type);
  }

  // The first drawing makes the driver finish the program, which can take a fifth of a second. A tiny drawing that
  // nobody waits for does that while the processor still draws.
  function warmUp(entry, fence) {
    if (held !== entry || !gl) return;
    const volume = entry.volume.deref();
    if (!volume) return release();
    try {
      if (!fence) {
        const built = program(entry.type);
        const parallel = gl.getExtension("KHR_parallel_shader_compile");
        if (parallel && !gl.getProgramParameter(built.result, parallel.COMPLETION_STATUS_KHR)) return void setTimeout(warmUp, 20, entry);
        if (!gl.getProgramParameter(built.result, gl.LINK_STATUS)) return fail();
        built.uniforms ??= Object.fromEntries(["origin", "dx", "dy", "normal", "size", "gap", "gain", "shift", "count", "sign", "empty", "mean"]
          .map(name => [name, gl.getUniformLocation(built.result, name)]));
        const zero = [0, 0, 0];
        paint(entry, { width: 1, height: 1, origin: zero, dx: zero, dy: zero, normal: zero }, volume, 1, "slice", 0);
        fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
      }
      const state = gl.clientWaitSync(fence, 0, 0);
      if (state === gl.TIMEOUT_EXPIRED) return void setTimeout(warmUp, 20, entry, fence);
      gl.deleteSync(fence);
      if (state === gl.WAIT_FAILED || gl.getError() !== gl.NO_ERROR) return fail();
      entry.ready = true;
    } catch {
      fail();
    }
  }

  // The chip stores one scale for the whole volume.
  function suitable(volume) {
    const { slices, depth, geometry: { rows, cols } } = volume;
    const first = slices[0];
    return volume.complete && slices.length === depth && rows * cols * depth * 2 <= limitBytes &&
      (first.pixels instanceof Int16Array || first.pixels instanceof Uint16Array) &&
      slices.every(slice => slice && slice.pixels.constructor === first.pixels.constructor &&
        slice.slope === first.slope && slice.intercept === first.intercept);
  }

  // Copies a few slices at a time, so the drag that asked for them keeps moving.
  function upload(entry) {
    if (held !== entry || !gl) return;
    const volume = entry.volume.deref();
    if (!volume) return release();
    const { depth, slices, geometry: { rows, cols } } = volume;
    const signed = slices[0].pixels instanceof Int16Array;
    gl.bindTexture(gl.TEXTURE_3D, entry.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    // Shared memory cannot be handed to the chip directly.
    const count = Math.min(entry.batch, depth - entry.next), plane = rows * cols;
    for (let i = 0; i < count; i++) entry.copy.set(slices[entry.next + i].pixels, i * plane);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, entry.next, cols, rows, count, gl.RED_INTEGER, signed ? gl.SHORT : gl.UNSIGNED_SHORT,
      entry.copy.subarray(0, count * plane));
    entry.next += count;
    if (entry.next < depth) return void setTimeout(upload, 0, entry);
    entry.copy = undefined;
    if (gl.getError() !== gl.NO_ERROR) return fail();
    warmUp(entry);
  }

  function hold(volume) {
    if (held?.volume.deref() === volume) return held;
    if (!suitable(volume) || !context()) return;
    if (held) gl.deleteTexture(held.texture);
    held = undefined;
    const { depth, slices, geometry: { rows, cols } } = volume;
    if (Math.max(rows, cols, depth) > gl.getParameter(gl.MAX_3D_TEXTURE_SIZE)) return;
    const signed = slices[0].pixels instanceof Int16Array;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, texture);
    for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_3D, name, gl.NEAREST);
    gl.texStorage3D(gl.TEXTURE_3D, 1, signed ? gl.R16I : gl.R16UI, cols, rows, depth);
    if (gl.getError() !== gl.NO_ERROR) {
      fail();
      return;
    }
    const batch = Math.max(1, Math.floor(8 * mib / (rows * cols * 2)));
    const entry = { volume: new WeakRef(volume), texture, type: signed ? "isampler3D" : "usampler3D", next: 0, ready: false,
      batch, copy: new slices[0].pixels.constructor(rows * cols * batch) };
    held = entry;
    program(entry.type);
    setTimeout(upload, 0, entry);
    return entry;
  }

  function paint(entry, view, volume, count, mode, thickness) {
    const { width, height, origin, dx, dy, normal } = view;
    const { min, max, reference, depth, slices, geometry: { rows, cols } } = volume;
    if (target?.width !== width || target.height !== height) {
      if (target) gl.deleteTexture(target.texture);
      framebuffer ??= gl.createFramebuffer();
      target = { width, height, texture: gl.createTexture() };
      gl.bindTexture(gl.TEXTURE_2D, target.texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16UI, width, height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
    }
    const slope = Math.max(.001, (max - min) / 65535);
    const { result, uniforms } = program(entry.type);
    gl.useProgram(result);
    gl.viewport(0, 0, width, height);
    gl.bindTexture(gl.TEXTURE_3D, entry.texture);
    for (const [name, value] of Object.entries({ origin, dx, dy, normal })) gl.uniform3fv(uniforms[name], value);
    gl.uniform3i(uniforms.size, cols, rows, depth);
    gl.uniform1f(uniforms.gap, thickness / count);
    gl.uniform1f(uniforms.gain, slices[0].slope / slope);
    gl.uniform1f(uniforms.shift, (slices[0].intercept - min) / slope);
    gl.uniform1i(uniforms.count, count);
    gl.uniform1i(uniforms.sign, mode === "minip" ? -1 : 1);
    gl.uniform1i(uniforms.mean, mode === "slice" ? 1 : 0);
    gl.uniform1i(uniforms.empty, reference.invert ? Math.min(65535, Math.round((max - min) / slope)) : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function draw(entry, view, volume, mode, thickness) {
    const { width, height, count } = view;
    paint(entry, view, volume, count, mode, thickness);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 2);
    const data = new Uint16Array(width * height);
    gl.readPixels(0, 0, width, height, gl.RED_INTEGER, gl.UNSIGNED_SHORT, data);
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw Error("The graphics chip did not draw.");
    return data;
  }

  // local is the drawing planObliqueMpr would make. It takes over if the chip fails.
  function plan(volume, local, mode, thickness) {
    if (failed || !limitBytes) return;
    const entry = hold(volume);
    clearTimeout(idle);
    idle = setTimeout(release, 15000);
    if (!entry?.ready) return;
    let data;
    return {
      steps: 1, cost: 0,
      run() {
        const start = performance.now();
        try {
          data = draw(entry, local.view, volume, mode, thickness);
          const time = performance.now() - start;
          drawMs = drawMs === undefined ? time : drawMs * .7 + time * .3;
          if (++draws > 3 && drawMs > 80) fail();
        } catch {
          fail();
          for (let step = 0; step < local.steps; step++) local.run(step);
        }
      },
      image() {
        const image = local.image();
        // Its own id, because an image is only drawn again when the id changes.
        return data ? { ...image, imageId: image.imageId + ":chip", fromChip: true, getPixelData: () => data } : image;
      },
    };
  }

  return {
    plan, release,
    setLimit(bytes) { limitBytes = bytes; if (held && !bytes) release(); },
    get ready() { return !!held?.ready; },
    // Fast enough for every step of a scroll.
    quick(volume) { return !!held?.ready && drawMs < 12 && held.volume.deref() === volume; },
  };
})();
