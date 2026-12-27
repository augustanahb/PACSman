"use strict";

{
  const menu = document.getElementById("reference-menu");
  const choices = [...menu.querySelectorAll("[data-reference]")];
  const close = document.getElementById("close-reference");
  const pane = document.getElementById("reference-pane");
  const stack = document.getElementById("reference-stack");
  const image = document.getElementById("reference-image");
  const counter = document.getElementById("reference-counter");
  const loading = document.getElementById("reference-loading");
  const progress = document.getElementById("reference-progress");
  const error = document.getElementById("reference-error");
  const title = document.getElementById("reference-title");
  const author = document.getElementById("reference-author");
  const source = document.getElementById("reference-source");
  const references = {
    bronchopulmonary: { author: "Peter Jenvey", case: "54511", slices: 93 },
    liver: { author: "Jeffrey Hocking", case: "45972", slices: 27 },
    hounsfield: { author: "Francis Fortin", case: "hounsfield-scale-diagram", slices: 1, file: "./References/hounsfield-scale/hounsfield-scale.jpeg" },
  };
  const selectedReferences = new Map();
  let active;
  let current = 1;
  let displayed = 0;
  let frame;
  let drag;

  function showSlide() {
    frame = undefined;
    if (!active || pane.hidden || displayed === current) return;
    displayed = current;
    counter.textContent = active.file ? "" : current + " / " + active.slices;
    image.alt = active.file ? active.title + " diagram of CT attenuation in Hounsfield units" : active.title + " annotated CT slice " + current;
    error.hidden = true;
    image.src = active.file ?? active.images.get(current)?.src ?? sliceUrl(active, current);
  }

  function sliceUrl(reference, slice) {
    // NC Commons numbers each of these stacks from the midpoint in alternating directions.
    const midpoint = (reference.slices + 1) / 2;
    const file = slice <= midpoint ? reference.slices + 2 - slice * 2 : (slice - midpoint) * 2;
    return reference.prefix + String(file).padStart(3, "0") + ".png";
  }

  function updateProgress(reference) {
    progress.max = reference.slices;
    progress.value = reference.finished;
    loading.hidden = Boolean(reference.file) || reference.finished === reference.slices;
  }

  async function preload(reference) {
    while (active === reference && !pane.hidden) {
      // The visible image loads independently. Give nearby slices first priority.
      const pending = reference.pending;
      const slice = [...pending].reduce((nearest, next) =>
        Math.abs(next - current) < Math.abs(nearest - current) ? next : nearest, Infinity);
      if (!Number.isFinite(slice)) return;
      pending.delete(slice);
      const preloadImage = new Image();
      preloadImage.src = sliceUrl(reference, slice);
      try {
        await preloadImage.decode();
        reference.images.set(slice, preloadImage);
      } catch {
        // The visible image reports load errors and can retry on revisit.
      }
      reference.finished++;
      if (active === reference) updateProgress(reference);
    }
  }

  function step(delta) {
    current = Math.max(1, Math.min(active.slices, current + delta));
    frame ??= requestAnimationFrame(showSlide);
  }

  function setOpen(visible) {
    menu.open = false;
    pane.hidden = !visible;
    for (const choice of choices) {
      choice.setAttribute("aria-pressed", String(visible && choice.dataset.reference === active.key));
    }
    if (visible) {
      showSlide();
      updateProgress(active);
      if (active.pending.size && !active.workers) {
        const reference = active;
        reference.workers = Promise.all(Array.from({ length: 3 }, () => preload(reference)))
          .finally(() => { reference.workers = undefined; });
      }
      stack.focus({ preventScroll: true });
    } else {
      menu.querySelector("summary").focus();
    }
  }

  for (const choice of choices) {
    choice.onclick = () => {
      const key = choice.dataset.reference;
      if (active?.key !== key) {
        if (!selectedReferences.has(key)) {
          const reference = { ...references[key], key, title: choice.textContent.trim(), prefix: choice.dataset.imagePrefix };
          reference.pending = new Set(Array.from({ length: reference.file ? 0 : reference.slices }, (_, index) => index + 1));
          reference.images = new Map();
          reference.finished = 0;
          selectedReferences.set(key, reference);
        }
        active = selectedReferences.get(key);
        title.textContent = active.title;
        stack.setAttribute("aria-label", active.file ? active.title + " diagram" :
          "Annotated CT reference. Scroll, drag vertically, or use the arrow keys.");
        author.textContent = active.author;
        source.href = "https://radiopaedia.org/cases/" + active.case;
        current = 1;
        displayed = 0;
      }
      setOpen(true);
    };
  }
  close.onclick = () => setOpen(false);
  image.addEventListener("load", () => { error.hidden = true; });
  image.addEventListener("error", () => { error.hidden = false; });
  stack.addEventListener("wheel", event => {
    if (active?.file || !event.deltaY || event.ctrlKey) return;
    event.preventDefault();
    step(Math.sign(event.deltaY));
  }, { passive: false });
  stack.addEventListener("pointerdown", event => {
    if (active?.file || event.button !== 0 || drag) return;
    stack.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, y: event.clientY };
  });
  stack.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const delta = Math.trunc((event.clientY - drag.y) / 10);
    if (!delta) return;
    drag.y += delta * 10;
    step(delta);
  });
  stack.addEventListener("lostpointercapture", event => {
    if (drag?.id === event.pointerId) drag = undefined;
  });
  stack.addEventListener("keydown", event => {
    if (!active || (active.file && event.key !== "Escape")) return;
    const delta = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10, Home: -active.slices, End: active.slices }[event.key];
    if (!delta && event.key !== "Escape") return;
    event.preventDefault();
    if (delta) step(delta);
    else setOpen(false);
  });
}

