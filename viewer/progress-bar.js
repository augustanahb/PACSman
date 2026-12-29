"use strict";

/* Google's Material 3 Expressive wavy progress indicator, as <progress-bar>. It is used like <progress>: set max and
   value, or remove value while the total is unknown. With the flat attribute there is no wave.
   Sizes, timing and easing are those of LinearWavyProgressIndicator in Google's Compose Material 3. Every movement is
   worked out beforehand and handed over as transforms, so the browser's compositor plays it without repainting and
   without waiting for the viewer's own work. */
{
  const tau = 1000, cycle = 1750, tween = 500, sample = tau / 24;
  const rows = 24, rowHeight = 12, cap = 2, gap = 4;
  const accent = "#a9c4e0";
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const bezier = (x1, y1, x2, y2) => {
    const at = (t, a, b) => ((1 - 3 * b + 3 * a) * t + 3 * b - 6 * a) * t * t + 3 * a * t;
    return x => {
      let low = 0, high = 1;
      for (let i = 0; i < 20; i++) {
        const middle = (low + high) / 2;
        if (at(middle, x1, x2) < x) low = middle;
        else high = middle;
      }
      return x <= 0 ? 0 : x >= 1 ? 1 : at(low, y1, y2);
    };
  };
  const rise = bezier(.2, 0, 0, 1), fall = bezier(.3, 0, .8, .15);
  // How far the wave is from the middle line, as in the picture below: every half wave is a parabola 3px high.
  const swing = (x, length) => {
    const half = x / length * 2, part = half - Math.floor(half);
    return (Math.floor(half) % 2 ? 1 : -1) * 12 * part * (1 - part);
  };
  // One wave at every height from flat to full, one below the other.
  const waves = length => {
    const paths = Array.from({ length: rows + 1 }, (_, row) =>
      `<path d="M${-length / 2} ${(row + .5) * rowHeight}q${length / 4} ${6 * row / rows} ${length / 2} 0t${length / 2} 0t${length / 2} 0t${length / 2} 0"/>`);
    const size = `${length}" height="${(rows + 1) * rowHeight}`;
    return `url("data:image/svg+xml,` + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}">` +
      `<g fill="none" stroke="${accent}" stroke-width="4">${paths.join("")}</g></svg>`) + `") 0 0 / ${length}px ${(rows + 1) * rowHeight}px repeat-x`;
  };
  const style = new CSSStyleSheet();
  style.replaceSync(`
    :host { display: block; position: relative; height: 10px; overflow: hidden; contain: strict; }
    :host([hidden]) { display: none; }
    :host([flat]) { height: 4px; }
    div { position: absolute; }
    .clip, .clip > div { inset: 0; overflow: hidden; }
    .clip .free { inset: 0; overflow: visible; }
    .track, .track > div { top: calc(50% - 2px); bottom: auto; height: 4px; border-radius: 2px; }
    .track > div { top: 0; background: var(--raised, #333537); }
    .sheet { top: calc(50% - ${rowHeight / 2}px); left: 0; right: -40px; height: ${(rows + 1) * rowHeight}px; background: ${waves(40)}; }
    .unknown .sheet { background: ${waves(20)}; }
    .dot { top: calc(50% - 2px); left: -2px; width: 4px; height: 4px; border-radius: 50%; background: ${accent}; }
    .stop { left: auto; right: 0; }
  `);

  const box = (className, ...children) => {
    const element = document.createElement("div");
    element.className = className;
    element.append(...children);
    return element;
  };
  // With no known total: where the ends of both lines are, from 0 to 1, first the line that leads.
  const places = new Map();
  function unknownAt(time) {
    const at = Math.round(time % cycle * 100) / 100;
    if (!places.has(at)) {
      const part = (delay, duration) => fall(clamp((at - delay) / duration, 0, 1));
      places.set(at, [[part(250, 1000), part(0, 1000)], [part(900, 850), part(650, 850)]]);
    }
    return places.get(at);
  }
  const x = value => `translateX(${value.toFixed(2)}px)`;

  /* A part of the bar from one place to another: a box that starts at the first place, and in it a box that ends at the
     second. What is inside the line stays where it is while the two boxes move. */
  function makeTrack() {
    const inner = box(""), outer = box("clip track", inner);
    return { root: outer, moving: [outer, inner] };
  }
  function makeLine() {
    const sheet = box("sheet"), slide = box("free", sheet), still = box("free", slide), inner = box("", still), outer = box("clip", inner);
    const dots = [box("dot"), box("dot")], holders = dots.map(dot => box("", dot));
    for (const holder of holders) holder.style.inset = "0";
    return { roots: [outer, ...holders], moving: [outer, inner, still, ...holders], sheet, slide, dots };
  }

  const now = () => Number(document.timeline.currentTime ?? performance.now());

  customElements.define("progress-bar", class extends HTMLElement {
    static observedAttributes = ["value", "max"];
    #root = this.attachShadow({ mode: "open" });
    #size = new ResizeObserver(([entry]) => {
      this.#width = entry.contentRect.width;
      this.#build();
    });
    #width = 0;
    #motions = [];
    #lines = [];
    #tracks = [];
    #known;
    #timer;
    // Where the bar and its wave are going: a start and an end value, and when that began.
    #progress = { from: 0, to: 0, start: -Infinity };
    #height = { from: 0, to: 0, start: -Infinity };

    constructor() {
      super();
      this.#root.adoptedStyleSheets = [style];
    }

    connectedCallback() {
      if (!this.hasAttribute("role")) this.setAttribute("role", "progressbar");
      reducedMotion.addEventListener("change", this.#build);
      this.#size.observe(this);
      this.#describe();
    }

    disconnectedCallback() {
      reducedMotion.removeEventListener("change", this.#build);
      this.#size.disconnect();
      this.#width = 0;
      this.#stop();
    }

    attributeChangedCallback(_, before, after) {
      // Images can arrive much faster than the bar can show.
      if (before === after || this.#timer || !this.isConnected) return;
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if (!this.isConnected) return;
        this.#describe();
        if (this.#known !== this.hasAttribute("value")) this.#build();
        else if (this.#known) this.#advance();
      }, this.#known === this.hasAttribute("value") ? 80 : 0);
    }

    get max() {
      const max = Number(this.getAttribute("max") ?? 1);
      return max > 0 ? max : 1;
    }

    set max(max) { this.setAttribute("max", max); }

    get value() { return clamp(Number(this.getAttribute("value")) || 0, 0, this.max); }

    set value(value) { this.setAttribute("value", value); }

    #describe() {
      this.setAttribute("aria-valuemin", 0);
      this.setAttribute("aria-valuemax", this.max);
      if (this.hasAttribute("value")) this.setAttribute("aria-valuenow", this.value);
      else this.removeAttribute("aria-valuenow");
    }

    #stop() {
      for (const motion of this.#motions) motion.cancel();
      this.#motions = [];
    }

    // Draws from nothing: after a new size, when it appears, and when the total becomes known or unknown.
    #build = () => {
      this.#stop();
      if (!this.#width) return;
      this.#known = this.hasAttribute("value");
      const done = this.value / this.max;
      this.#progress = { from: done, to: done, start: -Infinity };
      const height = this.#fullHeight(done);
      this.#height = { from: height, to: height, start: -Infinity };
      this.#lines = Array.from({ length: this.#known ? 1 : 2 }, makeLine);
      this.#tracks = Array.from({ length: this.#known ? 1 : 3 }, makeTrack);
      const bar = box(this.#known ? "" : "unknown", ...this.#tracks.map(track => track.root), ...this.#lines.flatMap(line => line.roots));
      bar.style.inset = "0";
      if (this.#known) bar.prepend(box("dot stop"));
      this.#root.replaceChildren(bar);
      if (this.#known) this.#play();
      else this.#playUnknown();
    };

    // As in Google's design, the wave is flat at the start and at the end.
    #fullHeight(done) { return this.hasAttribute("flat") || done <= .1 || done >= .95 ? 0 : 1; }

    #advance() {
      if (!this.#width) return;
      const time = now(), done = this.value / this.max, height = this.#fullHeight(done);
      if (done !== this.#progress.to) this.#progress = { from: this.#progressAt(time), to: done, start: time };
      if (height !== this.#height.to) this.#height = { from: this.#heightAt(time), to: height, start: time };
      this.#play();
    }

    #progressAt(time) {
      const { from, to, start } = this.#progress;
      return from + (to - from) * clamp((time - start) / tween, 0, 1);
    }

    #heightAt(time) {
      const { from, to, start } = this.#height;
      return from + (to - from) * (to > from ? rise : fall)(clamp((time - start) / tween, 0, 1));
    }

    // The transforms of all moving parts when the lines have these ends.
    #place(lines) {
      const width = this.#width, result = [], tracks = [];
      const move = (from, to) => [x(from), x(to - from - width)];
      let end = width;
      for (const [tail, head] of lines) {
        const shown = head > tail;
        // A line that has not started or has finished waits outside the bar.
        const [from, to] = [tail, head].map(place => shown ? clamp(place * width, cap, width - cap) : place > 0 ? width + 10 : -10);
        // The round ends cover the straight cut.
        const cut = Math.min(.3, (to - from) / 2);
        result.push(...move(from + cut, to - cut), x(width - to + cut), x(from), x(to));
        const space = cap + Math.min(gap, to - cap);
        tracks.push(move(shown ? to + space : head > 0 ? end : 0, end));
        if (shown) end = from - space;
        else if (!head) end = 0;
      }
      if (!this.#known) tracks.push(move(0, end));
      return [...result, ...tracks.flat()];
    }

    #movingParts() { return [...this.#lines, ...this.#tracks].flatMap(part => part.moving); }

    #animate(element, transforms, start, duration, options) {
      if (transforms.every(transform => transform === transforms[0])) {
        element.style.transform = transforms[0];
        return;
      }
      const motion = element.animate(transforms.map(transform => ({ transform, ...options?.frame })),
        { duration, fill: "forwards", iterations: options?.loop ? Infinity : 1 });
      motion.startTime = start;
      this.#motions.push(motion);
    }

    // Plays drawing(time) for all parts, from start on.
    #animateParts(drawing, parts, start, duration, options) {
      const count = duration ? Math.max(1, Math.round(duration / sample * (options?.finer ?? 1))) : 0;
      const frames = Array.from({ length: count + 1 }, (_, i) =>
        drawing(start + (options?.loop && i === count ? duration - .01 : duration * (count ? i / count : 0))));
      parts.forEach((part, i) => this.#animate(part, frames.map(frame => frame[i]), start, duration, options));
    }

    #slide(line, length, duration) {
      if (!reducedMotion.matches) this.#animate(line.slide, [x(0), x(-length)], 0, duration, { loop: true });
    }

    #dot(place, height, time, length, duration) {
      const at = clamp(place * this.#width, cap, this.#width - cap);
      return `translateY(${(height * swing(at + (reducedMotion.matches ? 0 : time % duration / duration * length), length)).toFixed(2)}px)`;
    }

    #play() {
      this.#stop();
      const time = now();
      const settled = reducedMotion.matches ? time : Math.max(time, this.#progress.start + tween, this.#height.start + tween);
      if (reducedMotion.matches) this.#progress.start = this.#height.start = -Infinity;
      const lines = at => [[0, this.#progressAt(at)]];
      const [line] = this.#lines;
      this.#animateParts(at => this.#place(lines(at)), this.#movingParts(), time, settled - time);
      this.#animateParts(at => [`translateY(${-Math.round(this.#heightAt(at) * rows) * rowHeight}px)`],
        [line.sheet], time, settled - time, { frame: { easing: "step-end" } });
      const dots = at => [0, this.#progressAt(at)].map(place => this.#dot(place, this.#heightAt(at), at, 40, tau));
      this.#animateParts(dots, line.dots, time, settled - time);
      if (!this.#height.to) return;
      this.#slide(line, 40, tau);
      if (!reducedMotion.matches) this.#animateParts(dots, line.dots, settled, tau, { loop: true });
    }

    #playUnknown() {
      const height = this.#fullHeight(.5), still = reducedMotion.matches, parts = this.#movingParts();
      this.#animateParts(at => this.#place(unknownAt(at)), parts, still ? 900 : 0, still ? 0 : cycle, { loop: true });
      this.#lines.forEach((line, i) => {
        line.sheet.style.transform = `translateY(${-height * rows * rowHeight}px)`;
        if (height) this.#slide(line, 20, cycle / 2);
        // Google moves one wave a second. Two in 1.75 seconds let wave and lines repeat together.
        if (height) this.#animateParts(at => unknownAt(at)[i].map(place => this.#dot(place, height, at, 20, cycle / 2)), line.dots,
          still ? 900 : 0, still ? 0 : cycle, { loop: true, finer: 3 });
      });
    }
  });
}
