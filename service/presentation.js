"use strict";
// Presentation helpers only. Permissions and domain decisions come from the API.
window.bdfConfirm = function (message) {
  const dialog = document.getElementById("confirmation");
  const destructive = /delete|deactivate|withdraw/i.test(message);
  dialog.querySelector("h2").textContent = destructive ? "Confirm this change" : "Ready to continue?";
  dialog.querySelector("p").textContent = message;
  const accept = dialog.querySelector("[value=confirm]");
  accept.classList.toggle("button-danger", destructive);
  accept.textContent = /delete/i.test(message) ? "Permanently delete" : "Confirm change";
  return new Promise((resolve) => {
    const previous = document.activeElement;
    dialog.returnValue = "cancel";
    dialog.addEventListener("close", () => {
      if (previous?.isConnected) previous.focus();
      resolve(dialog.returnValue === "confirm");
    }, { once: true });
    dialog.showModal();
    dialog.querySelector("[value=cancel]").focus();
  });
};

document.addEventListener("DOMContentLoaded", () => {
  const menu = document.getElementById("menu-toggle");
  const sidebar = document.getElementById('sidebar');
  const desktop = window.matchMedia('(min-width: 801px)');
  const closeMenu = () => {
    document.body.classList.remove("menu-open");
    menu.setAttribute("aria-expanded", "false");
    sidebar.inert = !desktop.matches;
  };
  closeMenu();
  menu.addEventListener("click", () => {
    const open = document.body.classList.toggle("menu-open");
    menu.setAttribute("aria-expanded", String(open));
    sidebar.inert = !open && !desktop.matches;
    if (open) document.querySelector('.nav-button:not([hidden])')?.focus();
  });
  document.getElementById("menu-backdrop").onclick = closeMenu;
  document.getElementById("menu-close").onclick = () => { closeMenu(); menu.focus(); };
  desktop.addEventListener('change', closeMenu);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && document.body.classList.contains("menu-open")) {
      closeMenu(); menu.focus();
    }
    if (event.key === 'Tab' && document.body.classList.contains('menu-open')) {
      const controls = [...document.querySelectorAll('#sidebar button:not([hidden])')].filter((node) => node.getClientRects().length);
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  document.querySelector(".nav-list").addEventListener("click", (event) => {
    if (event.target.closest("[data-view]")) closeMenu();
  });
  // Tables keep every record, with keyboard-accessible horizontal scrolling.
  const prepare = (root) => {
    const wraps = root.matches?.(".table-wrap") ? [root] : root.querySelectorAll?.(".table-wrap") || [];
    wraps.forEach((wrap) => {
      if (wrap.dataset.scrollReady) return;
      wrap.dataset.scrollReady = "true";
      wrap.tabIndex = 0;
      wrap.setAttribute("role", "region");
      wrap.setAttribute("aria-label", wrap.getAttribute("aria-label") ||
        wrap.closest(".panel")?.querySelector(".panel-title")?.textContent || "Data table; scroll for more columns");
    });
  };
  prepare(document);
  new MutationObserver((records) => records.forEach((record) => record.addedNodes.forEach((node) => {
    if (node.nodeType === 1) prepare(node);
  }))).observe(document.getElementById("content"), { childList: true, subtree: true });
});
