"use strict";

const viewerPreferences = (() => {
  const key = "pacsman.viewer-preferences";
  const defaults = { layout: "auto", crosshair: true, shortCrosshair: false, annotations: true, exportFormat: "dicom", performanceTier: "auto" };
  return {
    read() {
      try {
        const saved = JSON.parse(localStorage.getItem(key)) ?? {};
        return {
          layout: ["mpr", "axial"].includes(saved.layout) ? saved.layout : defaults.layout,
          crosshair: typeof saved.crosshair === "boolean" ? saved.crosshair : defaults.crosshair,
          shortCrosshair: typeof saved.shortCrosshair === "boolean" ? saved.shortCrosshair : defaults.shortCrosshair,
          annotations: typeof saved.annotations === "boolean" ? saved.annotations : defaults.annotations,
          exportFormat: ["dicom", "jpeg", "mp4"].includes(saved.exportFormat) ? saved.exportFormat : defaults.exportFormat,
          performanceTier: ["low", "medium", "high"].includes(saved.performanceTier) ? saved.performanceTier : defaults.performanceTier,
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
