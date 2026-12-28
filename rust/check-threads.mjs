// Start the built Windows app and check that rotated views can use worker threads in it.
import { spawn } from "node:child_process";
import { evaluate, findViewer, wait } from "./viewer-page.mjs";

const app = spawn(process.argv[2], { stdio: "ignore" });

async function check() {
  if (!crossOriginIsolated) throw Error("The viewer is not cross-origin isolated.");
  // The app's own commands and its local service must still answer.
  const { totalBytes } = await pacsmanDesktop.hardware();
  const service = (await pacsmanDesktop.request("/dicomweb/studies")).status;
  const cols = 256, rows = 256, depth = 60;
  const slices = Array.from({ length: depth }, (_, z) => {
    const pixels = mprArray(Int16Array, cols * rows);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 31 + z * 977) % 2000 - 1000;
    return { pixels, slope: 1, intercept: 0 };
  });
  const volume = { slices, depth, min: -1000, max: 1000, reference: { windowCenter: 40, windowWidth: 400, invert: false },
    geometry: { cols, rows, spacing: [1, 1], axes: [1, 0, 0, 0, 1, 0], dz: 1, items: [] } };
  const frame = makeObliqueMpr(volume, { x: 128, y: 128, z: 30 });
  for (const key of ["h", "v", "n"]) frame.views.axial[key] = rotateMprVector(frame.views.axial[key], [1, 0, 0], .3);
  const expected = obliqueMprImage(volume, frame, "axial", 1, "mip", 20).getPixelData();
  const plan = mprThreads.plan(volume, frame, "axial", 1, false, "mip", 20);
  // This thread draws one step. The workers have to draw the rest.
  plan.run(0);
  await new Promise(resolve => setTimeout(resolve, 3000));
  const wrong = expected.reduce((count, value, i) => count + (value !== plan.output[i]), 0);
  mprThreads.release();
  if (plan.steps < 4 || wrong) throw Error(`${wrong} pixels are missing or wrong after ${plan.steps} steps.`);
  return `Worker threads drew a rotated MIP correctly (${plan.steps} steps, ${Math.round(totalBytes / 2 ** 30)} GB RAM, service status ${service}).`;
}

try {
  const page = await findViewer();
  await wait(5000);
  console.log(await evaluate(page, `(${check})()`));
} catch (error) {
  console.error(error, `App exit code: ${app.exitCode}.`);
  process.exitCode = 1;
} finally {
  app.kill();
}
process.exit();
