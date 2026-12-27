"use strict";

function createSliceRenderer(core, log) {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", {
    alpha: false, antialias: false, depth: false, stencil: false,
    preserveDrawingBuffer: true, failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return null;
  const program = gl.createProgram();
  const shaders = [];
  for (const [type, source] of [
    [gl.VERTEX_SHADER, `#version 300 es
      void main() {
        vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
        gl_Position = vec4(p, 0, 1);
      }`],
    [gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float;
      precision highp int;
      uniform highp usampler2D pixels;
      uniform vec4 mapping;
      uniform int signedBits;
      uniform bool inverted;
      out vec4 outputColor;
      void main() {
        ivec2 position = ivec2(gl_FragCoord.xy);
        position.y = textureSize(pixels, 0).y - 1 - position.y;
        uvec2 sampleValue = texelFetch(pixels, position, 0).rg;
        int value = int(sampleValue.r + sampleValue.g * 256u);
        if (signedBits == 16 && value >= 32768) value -= 65536;
        if (signedBits == 8 && value >= 128) value -= 256;
        float gray = clamp((float(value) * mapping.x + mapping.y - mapping.z) / mapping.w + 0.5, 0.0, 1.0);
        if (inverted) gray = 1.0 - gray;
        outputColor = vec4(gray, gray, gray, 1);
      }`],
  ]) {
    const shader = gl.createShader(type);
    shaders.push(shader);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  shaders.forEach(shader => gl.deleteShader(shader));
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return null;
  }
  gl.useProgram(program);
  gl.disable(gl.DITHER);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const mapping = gl.getUniformLocation(program, "mapping");
  const signedBits = gl.getUniformLocation(program, "signedBits");
  const inverted = gl.getUniformLocation(program, "inverted");
  const maxSide = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const textures = new Map();
  let bytes = 0;
  let budget = 0;
  let lost = false;
  canvas.addEventListener("webglcontextlost", () => {
    lost = true;
    textures.clear();
    bytes = 0;
    log("slice-gpu-context-lost");
  });
  function evict(target) {
    for (const [image, entry] of textures) {
      if (bytes <= target) break;
      textures.delete(image);
      gl.deleteTexture(entry.texture);
      bytes -= entry.bytes;
    }
  }
  function render(enabled, invalidated, fallback) {
    const { image, viewport } = enabled;
    if (lost || !budget || image.color || viewport.voiLUT || viewport.modalityLUT ||
        viewport.colormap || viewport.labelmap || image.width > maxSide || image.height > maxSide ||
        !Number.isFinite(viewport.voi?.windowCenter) || !(viewport.voi?.windowWidth > 0)) {
      return fallback(enabled, invalidated);
    }
    const pixels = image.getPixelData();
    const wide = pixels instanceof Uint16Array || pixels instanceof Int16Array;
    const signed = pixels instanceof Int16Array ? 16 : pixels instanceof Int8Array ? 8 : 0;
    const length = image.width * image.height;
    // Some drivers pad two-channel textures to four bytes per pixel.
    const allocation = length * 4;
    if ((!wide && !signed && !(pixels instanceof Uint8Array)) || pixels.length !== length || allocation > budget) {
      return fallback(enabled, invalidated);
    }
    let entry = textures.get(pixels);
    if (entry) {
      textures.delete(pixels);
    } else {
      evict(budget - allocation);
      const start = performance.now();
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      let data = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      // WebGL does not accept shared memory.
      if (typeof SharedArrayBuffer === "function" && pixels.buffer instanceof SharedArrayBuffer) data = data.slice();
      gl.texImage2D(gl.TEXTURE_2D, 0, wide ? gl.RG8UI : gl.R8UI, image.width, image.height, 0,
        wide ? gl.RG_INTEGER : gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
      if (gl.getError() !== gl.NO_ERROR) {
        gl.deleteTexture(texture);
        return fallback(enabled, invalidated);
      }
      entry = { texture, bytes: allocation };
      bytes += allocation;
      log("slice-texture-upload", { submitMs: performance.now() - start, bytes: allocation, gpuCacheBytes: bytes });
    }
    textures.set(pixels, entry);
    if (canvas.width !== image.width) canvas.width = image.width;
    if (canvas.height !== image.height) canvas.height = image.height;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.bindTexture(gl.TEXTURE_2D, entry.texture);
    gl.uniform4f(mapping, image.slope ?? 1, image.intercept ?? 0, viewport.voi.windowCenter, viewport.voi.windowWidth);
    gl.uniform1i(signedBits, signed);
    gl.uniform1i(inverted, viewport.invert ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const context = enabled.canvas.getContext("2d", { desynchronized: true });
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.fillStyle = "black";
    context.fillRect(0, 0, enabled.canvas.width, enabled.canvas.height);
    context.imageSmoothingEnabled = !viewport.pixelReplication;
    core.setToPixelCoordinateSystem(enabled, context);
    const { tlhc, brhc } = viewport.displayedArea ?? {
      tlhc: { x: 1, y: 1 }, brhc: { x: image.width, y: image.height },
    };
    const x = tlhc.x - 1, y = tlhc.y - 1;
    const width = brhc.x - x, height = brhc.y - y;
    context.drawImage(canvas, x, y, width, height, x, y, width, height);
  }
  return {
    render,
    get bytes() { return bytes; },
    setBudget(limit) { budget = limit; evict(budget); },
  };
}
