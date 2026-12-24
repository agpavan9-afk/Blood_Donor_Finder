"use strict";
window.bdfStatus = (() => {
  const colours = {
    available: "green", eligible: "green", verified: "green", accepted: "green", fulfilled: "green", active: "green",
    unavailable: "red", ineligible: "red", unverified: "red", rejected: "red", withdrawn: "red", emergency: "red", zero: "red",
    pending: "amber", unknown: "amber", approval: "amber", partial: "amber", low: "amber", scheduled: "amber",
    normal: "blue", info: "blue", camp: "purple", inactive: "grey", archived: "grey", closed: "grey"
  };
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const badge = (key, label) => '<span class="status status-' + (Object.hasOwn(colours, key) ? colours[key] : "blue") +
    '">' + String(label ?? "").replace(/[&<>"']/g, (character) => entities[character]) + '</span>';
  function stock(units) {
    if (units === 0) return badge("zero", "0 · Zero stock");
    if (units <= 2) return badge("low", units + " · Low stock");
    return badge("available", units + " · Available");
  }
  return { badge, stock };
})();
