// Runs code in the page of a Windows app that was started with remote debugging on. The workflow sets the port.
const port = 9333;
export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function findViewer() {
  let targets;
  for (let attempt = 0; attempt < 60; attempt++) {
    await wait(1000);
    targets = await fetch(`http://127.0.0.1:${port}/json`).then(response => response.json(), () => []);
    const page = targets.find(target => target.type === "page" && target.url.includes("tauri.localhost"));
    if (page) return page;
  }
  throw Error(`No viewer was found. Pages: ${JSON.stringify(targets.map(target => target.url))}`);
}

export async function evaluate(page, expression) {
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const answer = await new Promise((resolve, reject) => {
    setTimeout(() => reject(Error("The viewer did not answer.")), 60000).unref();
    socket.onmessage = event => resolve(JSON.parse(event.data));
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate",
      params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  socket.close();
  const { result, exceptionDetails } = answer.result;
  if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
