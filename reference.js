"use strict";

{
  const menu = document.getElementById("reference-menu");
  const open = document.getElementById("open-anatomy-reference");
  const close = document.getElementById("close-reference");
  const pane = document.getElementById("reference-pane");
  const stack = document.getElementById("reference-stack");
  const image = document.getElementById("reference-image");
  const counter = document.getElementById("reference-counter");
  const error = document.getElementById("reference-error");
  // The source filenames interleave two paths from the middle of the stack.
  // Image 93 is the first anatomical slice (Radiopaedia image 31432500).
  const sliceFiles = [
    ...Array.from({ length: 47 }, (_, i) => 93 - i * 2),
    ...Array.from({ length: 46 }, (_, i) => 2 + i * 2),
  ];
  const sliceCount = sliceFiles.length;
  let current = 1;
  let displayed = 0;
  let frame;
  let drag;

  function showSlide() {
    frame = undefined;
    if (displayed === current) return;
    displayed = current;
    counter.textContent = current + " / " + sliceCount;
    image.alt = "Annotated bronchopulmonary segments CT slice " + current;
    error.hidden = true;
    image.src = "./bronchopulmonary-" + String(sliceFiles[current - 1]).padStart(3, "0") + ".png";
  }

  function step(delta) {
    current = Math.max(1, Math.min(sliceCount, current + delta));
    frame ??= requestAnimationFrame(showSlide);
  }

  function setOpen(visible) {
    menu.open = false;
    pane.hidden = !visible;
    open.setAttribute("aria-pressed", String(visible));
    if (visible) {
      showSlide();
      stack.focus({ preventScroll: true });
    } else {
      menu.querySelector("summary").focus();
    }
  }

  open.onclick = () => setOpen(pane.hidden);
  close.onclick = () => setOpen(false);
  image.addEventListener("load", () => { error.hidden = true; });
  image.addEventListener("error", () => { error.hidden = false; });
  stack.addEventListener("wheel", event => {
    if (!event.deltaY || event.ctrlKey) return;
    event.preventDefault();
    step(Math.sign(event.deltaY));
  }, { passive: false });
  stack.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    stack.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, y: event.clientY };
  });
  stack.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const delta = Math.trunc((drag.y - event.clientY) / 10);
    if (!delta) return;
    drag.y -= delta * 10;
    step(delta);
  });
  stack.addEventListener("lostpointercapture", event => {
    if (drag?.id === event.pointerId) drag = undefined;
  });
  stack.addEventListener("keydown", event => {
    const delta = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10, Home: -sliceCount, End: sliceCount }[event.key];
    if (!delta && event.key !== "Escape") return;
    event.preventDefault();
    if (delta) step(delta);
    else setOpen(false);
  });
}
