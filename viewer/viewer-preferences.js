"use strict";

const viewerPreferences = (() => {
  const key = "pacsman.viewer-preferences";
  const defaults = { layout: "auto", crosshair: true, shortCrosshair: true, annotations: true, exportFormat: "dicom", performanceTier: "auto", fasterMpr: false };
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
          fasterMpr: typeof saved.fasterMpr === "boolean" ? saved.fasterMpr : defaults.fasterMpr,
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
