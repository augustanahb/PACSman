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
  const switcher = document.getElementById("switch-reference");
  const viewMenu = document.getElementById("reference-view-menu");
  const viewName = document.getElementById("reference-view");
  const viewChoices = document.getElementById("reference-views");
  // A reference with several views gets a menu for them beside its title.
  const references = {
    bronchopulmonary: { title: "Bronchopulmonary segments", author: "Peter Jenvey", case: "54511",
      views: [{ name: "Axial", slices: 93, prefix: "./References/bronchopulmonary/bronchopulmonary-" }] },
    liver: { title: "Liver segments", author: "Jeffrey Hocking", case: "45972",
      views: [{ name: "Axial", slices: 27, prefix: "./References/liver-segments/liver-segments-" }] },
  };
  let shown;
  let active;
  let current = 1;
  let displayed = 0;
  let frame;
  let drag;

  function showSlide() {
    frame = undefined;
    if (!active || pane.hidden || displayed === current) return;
    displayed = current;
    counter.textContent = current + " / " + active.slices;
    image.alt = shown.title + " annotated CT, " + active.name + " slice " + current;
    error.hidden = true;
    image.src = active.images.get(current)?.src ?? sliceUrl(active, current);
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
    loading.hidden = reference.finished === reference.slices;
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
      choice.setAttribute("aria-pressed", String(visible && references[choice.dataset.reference] === shown));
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

  function showView(view) {
    if (active) active.current = current;
    view.pending ??= new Set(Array.from({ length: view.slices }, (_, index) => index + 1));
    view.images ??= new Map();
    view.finished ??= 0;
    active = shown.view = view;
    current = view.current ?? 1;
    displayed = 0;
    viewName.textContent = view.name;
    for (const choice of viewChoices.children) {
      choice.setAttribute("aria-pressed", String(choice.dataset.view === view.name));
    }
  }

  function showReference(reference) {
    shown = reference;
    title.textContent = reference.title;
    author.textContent = reference.author;
    source.href = "https://radiopaedia.org/cases/" + reference.case;
    viewMenu.hidden = reference.views.length < 2;
    viewChoices.replaceChildren(...reference.views.map(view => {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.dataset.view = view.name;
      choice.textContent = view.name;
      choice.onclick = () => {
        viewMenu.open = false;
        if (view !== active) showView(view);
        setOpen(true);
      };
      return choice;
    }));
    showView(reference.view ?? reference.views[0]);
  }

  for (const choice of choices) {
    choice.onclick = () => {
      const reference = references[choice.dataset.reference];
      if (shown !== reference) showReference(reference);
      setOpen(true);
    };
  }
  // The title opens the same list as the toolbar button, below itself.
  switcher.onclick = event => {
    event.stopPropagation();
    const open = !(menu.open && menu.classList.contains("from-pane"));
    for (const other of document.querySelectorAll(".menu[open]")) other.open = false;
    const place = switcher.getBoundingClientRect();
    menu.style.setProperty("--pane-left", place.left + "px");
    menu.style.setProperty("--pane-top", place.bottom + 4 + "px");
    menu.classList.add("from-pane");
    menu.open = open;
  };
  menu.querySelector("summary").addEventListener("click", () => {
    if (menu.open && menu.classList.contains("from-pane")) menu.open = false;
    menu.classList.remove("from-pane");
  });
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
    const delta = Math.trunc((event.clientY - drag.y) / 10);
    if (!delta) return;
    drag.y += delta * 10;
    step(delta);
  });
  stack.addEventListener("lostpointercapture", event => {
    if (drag?.id === event.pointerId) drag = undefined;
  });
  stack.addEventListener("keydown", event => {
    if (!active) return;
    const delta = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10, Home: -active.slices, End: active.slices }[event.key];
    if (!delta && event.key !== "Escape") return;
    event.preventDefault();
    if (delta) step(delta);
    else setOpen(false);
  });
}

