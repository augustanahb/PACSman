"use strict";

/* Google's Material 3 Expressive linear progress indicator, as <progress-bar>. It is used like <progress>: set max and
   value, or remove value while the total is unknown. The wave is a picture that only slides sideways, so the browser
   moves it without redrawing and without waiting for the viewer's own work. With the flat attribute there is no wave. */
{
  const wave = (length, name) => {
    const points = Array.from({ length: length * 2 + 9 }, (_, i) => {
      const x = i / 2 - 2;
      return x + " " + (5 - 3 * Math.sin(x / length * 2 * Math.PI)).toFixed(2);
    });
    return `${name}: url("data:image/svg+xml,` + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${length}" height="10"` +
      ` viewBox="0 0 ${length} 10"><path fill="none" stroke="#a9c4e0" stroke-width="4" d="M${points.join("L")}"/></svg>`) + `");`;
  };
  const style = new CSSStyleSheet();
  style.replaceSync(`
    :host { ${wave(40, "--wave")} ${wave(20, "--short-wave")} display: block; position: relative; height: 10px; overflow: hidden; contain: strict; }
    :host([hidden]) { display: none; }
    :host([flat]) { height: 4px; }
    .active, .track, .stop { position: absolute; }
    .active { top: 0; bottom: 0; left: 0; width: var(--done, 0%); overflow: hidden; border-radius: 2px; }
    .wave { position: absolute; inset: 0 0 0 -40px; background: var(--wave) 0 0 / 40px 10px repeat-x; animation: slide 1s linear infinite; }
    .track { top: calc(50% - 2px); right: 0; left: calc(var(--done, 0%) + 4px); height: 4px; border-radius: 2px; background: var(--raised, #333537); }
    .before { display: none; }
    .stop { top: calc(50% - 2px); right: 0; width: 4px; height: 4px; border-radius: 2px; background: var(--accent, #a9c4e0); }
    .even .wave, :host([flat]) .wave { inset: calc(50% - 2px) 0 auto; height: 4px; border-radius: 2px; background: var(--accent, #a9c4e0); animation: none; }
    .empty .active { display: none; }
    .empty .track { left: 0; }

    /* With no known total, a piece of the wave travels along the track. */
    .unknown { position: absolute; inset: 0; animation: travel 1.6s cubic-bezier(.4, .1, .5, .9) infinite; }
    .unknown .active { width: 40%; }
    .unknown .track { left: calc(40% + 4px); right: -200%; }
    .unknown .before { display: block; left: -200%; right: calc(100% + 4px); }
    .unknown .stop { display: none; }
    .unknown .wave { background: var(--short-wave) 0 0 / 20px 10px repeat-x; }
    :host([flat]) .unknown .wave { background: var(--accent, #a9c4e0); }
    @keyframes slide { to { transform: translateX(40px); } }
    @keyframes travel { from { transform: translateX(-42%); } to { transform: translateX(102%); } }
    @media (prefers-reduced-motion: reduce) {
      .wave { animation: none; }
      .unknown { animation: none; transform: translateX(30%); }
    }
  `);

  customElements.define("progress-bar", class extends HTMLElement {
    static observedAttributes = ["value", "max"];
    #bar = document.createElement("div");

    constructor() {
      super();
      const root = this.attachShadow({ mode: "open" });
      root.adoptedStyleSheets = [style];
      for (const name of ["track before", "active", "track", "stop"]) {
        const part = document.createElement("div");
        part.className = name;
        this.#bar.append(part);
      }
      const wave = document.createElement("div");
      wave.className = "wave";
      this.#bar.querySelector(".active").append(wave);
      root.append(this.#bar);
    }

    connectedCallback() {
      if (!this.hasAttribute("role")) this.setAttribute("role", "progressbar");
      this.#draw();
    }

    attributeChangedCallback(_, before, after) {
      if (before !== after) this.#draw();
    }

    get max() {
      const max = Number(this.getAttribute("max") ?? 1);
      return max > 0 ? max : 1;
    }

    set max(max) { this.setAttribute("max", max); }

    get value() { return Math.max(0, Math.min(this.max, Number(this.getAttribute("value")) || 0)); }

    set value(value) { this.setAttribute("value", value); }

    #draw() {
      const known = this.hasAttribute("value");
      const done = this.value / this.max;
      // As in Google's design, the wave is flat at the start and at the end.
      this.#bar.className = !known ? "unknown" : done === 0 ? "empty" : done < .1 || done > .95 ? "even" : "";
      this.#bar.style.setProperty("--done", known ? done * 100 + "%" : "");
      if (!this.isConnected) return;
      this.setAttribute("aria-valuemin", 0);
      this.setAttribute("aria-valuemax", this.max);
      if (known) this.setAttribute("aria-valuenow", this.value);
      else this.removeAttribute("aria-valuenow");
    }
  });
}
