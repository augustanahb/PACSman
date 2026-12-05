"use strict";

{
  const menu = document.getElementById("reference-menu");
  const choices = [...menu.querySelectorAll("[data-reference]")];
  const close = document.getElementById("close-reference");
  const pane = document.getElementById("reference-pane");
  const stack = document.getElementById("reference-stack");
  const image = document.getElementById("reference-image");
  const counter = document.getElementById("reference-counter");
  const error = document.getElementById("reference-error");
  const title = document.getElementById("reference-title");
  const author = document.getElementById("reference-author");
  const source = document.getElementById("reference-source");
  const references = {
    bronchopulmonary: { author: "Peter Jenvey", case: "54511", slices: 93 },
    liver: { author: "Jeffrey Hocking", case: "45972", slices: 27 },
  };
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
    image.alt = active.title + " annotated CT slice " + current;
    error.hidden = true;
    // NC Commons numbers each of these stacks from the midpoint in alternating directions.
    const midpoint = (active.slices + 1) / 2;
    const file = current <= midpoint ? active.slices + 2 - current * 2 : (current - midpoint) * 2;
    image.src = active.prefix + String(file).padStart(3, "0") + ".png";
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
      stack.focus({ preventScroll: true });
    } else {
      menu.querySelector("summary").focus();
    }
  }

  for (const choice of choices) {
    choice.onclick = () => {
      const key = choice.dataset.reference;
      if (active?.key !== key) {
        active = { ...references[key], key, title: choice.textContent.trim(), prefix: choice.dataset.imagePrefix };
        title.textContent = active.title;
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
    const delta = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10, Home: -active.slices, End: active.slices }[event.key];
    if (!delta && event.key !== "Escape") return;
    event.preventDefault();
    if (delta) step(delta);
    else setOpen(false);
  });
}
