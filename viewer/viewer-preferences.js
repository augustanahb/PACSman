"use strict";

const viewerPreferences = (() => {
  const key = "pacsman.viewer-preferences";
  const defaults = { layout: "auto", crosshair: true, annotations: true };
  return {
    read() {
      try {
        const saved = JSON.parse(localStorage.getItem(key)) ?? {};
        return {
          layout: saved.layout === "axial" ? "axial" : defaults.layout,
          crosshair: typeof saved.crosshair === "boolean" ? saved.crosshair : defaults.crosshair,
          annotations: typeof saved.annotations === "boolean" ? saved.annotations : defaults.annotations,
        };
      } catch {
        return { ...defaults };
      }
    },
    save(settings) {
      localStorage.setItem(key, JSON.stringify(settings));
    },
  };
})();
