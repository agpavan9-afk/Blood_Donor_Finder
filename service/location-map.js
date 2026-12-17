"use strict";
window.createLocationMaps = function ({ api, escapeHtml: esc, heading, showToast }) {
  const center = [12.9716, 77.5946];
  const position = (row) => row?.latitude !== null && row?.latitude !== undefined && row?.longitude !== null && row?.longitude !== undefined
    ? [row.latitude, row.longitude] : null;
  const pinClass = { hospital: "hospital", "blood-bank": "bank", donor: "donor" };
  const precision = { approximate: "Approximate location", published: "Published map location", "user-pin": "Account-provided pin" };
  const fields = (form) => Object.fromEntries(new FormData(form));

  function mount(host, points, onPick) {
    const mapHost = host.querySelector("[data-map]");
    const status = host.querySelector("[data-map-status]");
    if (!window.L) { status.textContent = "Map unavailable. The location list and coordinate fields still work."; return; }
    const L = window.L;
    const map = L.map(mapHost, { scrollWheelZoom: false }).setView(center, 12);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).on("tileerror", () => { status.textContent = "Map tiles are unavailable. Pins and details still work."; }).addTo(map);
    const layer = L.layerGroup().addTo(map);
    const marker = (point, draggable = false) => L.marker(point.coords, {
      icon: L.divIcon({ className: "location-pin " + pinClass[point.type], html: "<span></span>", iconSize: [20, 20] }),
      title: point.name, alt: point.name, draggable
    });
    function show(entries) {
      layer.clearLayers();
      entries.forEach((point) => marker(point).bindPopup(point.html || esc(point.name)).addTo(layer));
      if (entries.length > 1) map.fitBounds(entries.map((point) => point.coords), { padding: [22, 22], maxZoom: 14 });
      else if (entries.length === 1) map.setView(entries[0].coords, 14);
    }
    if (onPick) {
      let selected;
      const select = (coords, changed) => {
        if (selected) selected.setLatLng(coords);
        else {
          selected = marker({ coords, type: "donor", name: "Location pin" }, true).addTo(map);
          selected.on("dragend", () => onPick(selected.getLatLng()));
        }
        if (changed) onPick(selected.getLatLng());
      };
      if (points.length) { select(points[0].coords, false); map.setView(points[0].coords, 14); }
      map.on("click", ({ latlng }) => select(latlng, true));
      host.querySelector("[data-clear-pin]").addEventListener("click", () => {
        if (selected) map.removeLayer(selected);
        selected = undefined;
      });
    } else show(points);
    const removal = new MutationObserver(() => {
      if (!mapHost.isConnected) { map.remove(); removal.disconnect(); }
    });
    removal.observe(document.body, { childList: true, subtree: true });
    return show;
  }

  function canvas() {
    return '<div class="location-map" data-map aria-label="Interactive location map"></div><p class="form-help" data-map-status aria-live="polite"></p>';
  }
  function details(site) {
    const requests = site.compatible_requests.map((row) =>
      '<li>' + esc(row.blood_group) + ' · ' + esc(row.urgency) + ' · ' + esc(row.remaining_units) + ' units needed</li>').join("");
    const website = /^https:\/\//i.test(site.website) ? '<a href="' + esc(site.website) + '" target="_blank" rel="noopener noreferrer">Institution website</a>' : "";
    return '<strong>' + esc(site.name) + '</strong><p>' + esc(site.address || "Address unavailable") + '</p>' +
      [site.is_demo ? "Academic demo account" : "", precision[site.location_precision], site.mobile, site.email,
        site.distance_km === null ? "" : site.distance_km + " km straight-line"].filter(Boolean).map((line) => '<p>' + esc(line) + '</p>').join("") +
      website + (requests ? '<ul>' + requests + '</ul>' : '<p>No compatible requests available.</p>');
  }

  async function editor(host, endpoint = "/location", initial, onSave) {
    try {
      const current = initial ?? await api(endpoint);
      if (!host.isConnected) return;
      host.innerHTML = '<section class="panel location-panel"><h2 class="panel-title">Address and map pin</h2>' +
        '<p class="form-help">Set the address and place its pin together. A neighborhood pin is enough for this demonstration.</p>' +
        '<form><label>Address<input class="form-input" name="address" maxlength="240" value="' + esc(current.address || "") + '"></label>' +
        canvas() + '<div class="form-grid"><label>Latitude<input class="form-input" name="latitude" inputmode="decimal" value="' +
        esc(current.latitude ?? "") + '"></label><label>Longitude<input class="form-input" name="longitude" inputmode="decimal" value="' +
        esc(current.longitude ?? "") + '"></label></div><div class="form-actions">' +
        '<button class="button" type="submit">Save address and pin</button><button class="button button-secondary" type="button" data-clear-pin>Clear pin</button>' +
        '</div><p class="form-message error" role="alert"></p></form></section>';
      const form = host.querySelector("form");
      const coords = position(current);
      mount(host, coords ? [{ coords }] : [], ({ lat, lng }) => {
        form.elements.latitude.value = lat.toFixed(5);
        form.elements.longitude.value = lng.toFixed(5);
      });
      form.querySelector("[data-clear-pin]").onclick = () => { form.elements.latitude.value = ""; form.elements.longitude.value = ""; };
      form.onsubmit = async (event) => {
        event.preventDefault();
        const message = form.querySelector("[role=alert]");
        event.submitter.disabled = true;
        try {
          await api(endpoint, { method: "PUT", body: JSON.stringify(fields(form)) });
          message.textContent = "";
          showToast("Location updated");
          await onSave?.();
        } catch (error) { message.textContent = error.message; }
        finally { event.submitter.disabled = false; }
      };
    } catch (error) { host.textContent = error.message; }
  }

  async function directory(host) {
    host.innerHTML = heading("Donor", "Institution map", "Find Hospitals and Blood Banks in Bengaluru.", "") +
      '<section class="panel location-panel"><div class="form-actions"><label>Show <select class="form-input" data-location-filter>' +
      '<option value="all">All institutions</option><option value="hospital">Hospitals</option><option value="blood-bank">Blood Banks</option>' +
      '<option value="compatible">Active compatible requests</option></select></label><button class="button button-secondary" data-location-refresh>Refresh map</button></div>' +
      '<p class="form-help">Red marker: Hospital · Purple marker: Blood Bank · Blue marker: Your location</p>' +
      canvas() + '<div data-location-list></div></section><div data-location-editor></div>';
    const filter = host.querySelector("[data-location-filter]");
    const list = host.querySelector("[data-location-list]");
    const draw = mount(host, []);
    let data, snapshot;
    const render = () => {
      if (!data) return;
      const rows = data.institutions.filter((site) => filter.value === "all" || filter.value === site.role ||
        (filter.value === "compatible" && site.compatible_requests.length));
      const points = rows.filter(position).map((site) => ({ coords: position(site), type: site.role, name: site.name, html: details(site) }));
      if (position(data.donor)) points.push({ coords: position(data.donor), type: "donor", name: "Your location" });
      draw?.(points);
      list.innerHTML = rows.length ? rows.map((site) => '<details class="management-proposal"><summary>' + esc(site.name) +
        (position(site) ? '' : ' · Location unavailable') + '</summary>' + details(site) + '</details>').join("") : '<p>No institutions match this filter.</p>';
    };
    const refresh = async (force = false) => {
      try {
        const next = await api("/map/institutions");
        const serialized = JSON.stringify(next);
        if (host.isConnected && (force || serialized !== snapshot)) { data = next; snapshot = serialized; render(); }
      } catch (error) { list.textContent = error.message; }
    };
    filter.onchange = render;
    host.querySelector("[data-location-refresh]").onclick = () => refresh(true);
    await Promise.all([refresh(), editor(host.querySelector("[data-location-editor]"), "/location", undefined, () => refresh(true))]);
    return refresh;
  }

  function recommendations(host, request, rows) {
    if (!rows.length) return;
    const points = rows.filter(position).map((row) => ({
      coords: position(row), type: row.donorRef ? "donor" : "blood-bank", name: row.name,
      html: '<strong>' + esc(row.name) + '</strong><p>' + esc(row.donorRef ? "Approximate donor location" : row.address || "Blood Bank") + '</p>'
    }));
    if (!points.length) return;
    if (position(request)) points.push({ coords: position(request), type: "hospital", name: "Request location" });
    host.innerHTML = canvas();
    mount(host, points);
  }

  return { directory, editor, recommendations };
};
