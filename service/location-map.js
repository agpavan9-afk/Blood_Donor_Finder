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
    let setPin;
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
      setPin = (coords) => {
        if (coords) { select(coords, false); map.setView(coords, 14); }
        else {
          if (selected) map.removeLayer(selected);
          selected = undefined;
          map.setView(center, 12);
        }
      };
      setPin(points[0]?.coords);
      map.on("click", ({ latlng }) => select(latlng, true));
    } else show(points);
    const resize = new ResizeObserver(() => map.invalidateSize());
    resize.observe(mapHost);
    const removal = new MutationObserver(() => {
      if (!mapHost.isConnected) { resize.disconnect(); map.remove(); removal.disconnect(); }
    });
    removal.observe(document.body, { childList: true, subtree: true });
    return setPin ?? show;
  }

  function canvas() {
    return '<div class="location-map" data-map aria-label="Interactive location map"></div><p class="form-help" data-map-status aria-live="polite"></p>';
  }
  function details(site) {
    const { group, purpose } = window.bdfRequestLabels;
    const requests = (site.compatible_requests ?? []).map((row) =>
      '<li>' + esc(group(row.blood_group)) + ' · ' + window.bdfStatus.badge(row.purpose, purpose(row.purpose)) + ' · ' +
      (row.remaining_units === null ? esc(row.fulfilled_units) + ' collected · No limit' : esc(row.remaining_units) + ' units needed') + '</li>').join("");
    const website = /^https:\/\//i.test(site.website) ? '<a href="' + esc(site.website) + '" target="_blank" rel="noopener noreferrer">Institution website</a>' : "";
    return '<strong>' + esc(site.name) + '</strong> ' + window.bdfStatus.badge("active", "Active") +
      '<p>' + esc(site.address || "Address unavailable") + '</p>' +
      [site.is_demo ? "Academic demo account" : "", precision[site.location_precision], site.mobile, site.email,
        site.distance_km == null ? "" : site.distance_km + " km straight-line"].filter(Boolean).map((line) => '<p>' + esc(line) + '</p>').join("") +
      website + (requests ? '<ul>' + requests + '</ul>' : site.compatible_requests ? '<p>No compatible requests available.</p>' : '');
  }

  function picker(host, initial = {}) {
    let saved = initial;
    host.innerHTML = '<p class="pin-state" data-pin-state role="status">Saved location</p>' +
      '<label class="form-field">Address<input class="form-input" name="address" maxlength="240"></label>' +
      canvas() + '<div class="form-grid"><label>Latitude<input class="form-input" name="latitude" inputmode="decimal"></label>' +
      '<label>Longitude<input class="form-input" name="longitude" inputmode="decimal"></label></div>' +
      '<div class="form-actions"><button class="button button-secondary" type="button" data-clear-pin>Clear pin</button>' +
      '<button class="button button-secondary" type="button" data-reset-pin>Reset Location</button></div>';
    const form = host.closest("form");
    const { address, latitude, longitude } = form.elements;
    const pinState = host.querySelector('[data-pin-state]');
    const updateState = () => {
      const dirty = ['address', 'latitude', 'longitude'].some((key) =>
        String(form.elements[key].value) !== String(saved[key] ?? ''));
      pinState.dataset.dirty = String(dirty);
      pinState.textContent = dirty ? 'Unsaved changes · Save or submit this form to apply the address and pin.' :
        coords(saved) ? 'Saved location · Reset Location restores this address and pin.' : 'No saved pin · Choose a position on the map.';
    };
    host.addEventListener('input', updateState);
    const setPin = mount(host, [], ({ lat, lng }) => {
      latitude.value = lat.toFixed(5);
      longitude.value = lng.toFixed(5);
      updateState();
    });
    const coords = (value) => {
      if (value.latitude === "" || value.longitude === "" || !position(value)) return null;
      const pair = position(value).map(Number);
      return Number.isFinite(pair[0]) && Math.abs(pair[0]) <= 90 && Number.isFinite(pair[1]) && Math.abs(pair[1]) <= 180 ? pair : null;
    };
    const reset = () => {
      address.value = saved.address ?? "";
      latitude.value = saved.latitude ?? "";
      longitude.value = saved.longitude ?? "";
      setPin?.(coords(saved));
      updateState();
    };
    [latitude, longitude].forEach((field) => field.addEventListener("change", () => {
      setPin?.(coords({ latitude: latitude.value, longitude: longitude.value }));
      updateState();
    }));
    host.querySelector("[data-reset-pin]").onclick = reset;
    host.querySelector("[data-clear-pin]").onclick = () => { latitude.value = ""; longitude.value = ""; setPin?.(null); updateState(); };
    reset();
    return (next) => { saved = next; reset(); };
  }

  async function editor(host, endpoint = "/location", initial, onSave) {
    try {
      const current = initial ?? await api(endpoint);
      if (!host.isConnected) return;
      host.innerHTML = '<section class="panel location-panel"><h2 class="panel-title">Address and map pin</h2>' +
        '<p class="form-help">Set the address and place its pin together. A neighborhood pin is enough for this demonstration.</p>' +
        '<form><div data-location-picker></div><div class="form-actions">' +
        '<button class="button" type="submit">Save address and pin</button></div>' +
        '<p class="form-message error" role="alert"></p></form></section>';
      const form = host.querySelector("form");
      const setSaved = picker(form.querySelector("[data-location-picker]"), current);
      form.onsubmit = async (event) => {
        event.preventDefault();
        const message = form.querySelector("[role=alert]");
        event.submitter.disabled = true;
        try {
          const location = Object.fromEntries(Object.entries(fields(form)).map(([key, value]) => [key, value.trim()]));
          await api(endpoint, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(location) });
          setSaved(location);
          message.textContent = "";
          showToast("Location updated");
          await onSave?.();
        } catch (error) { message.textContent = error.message; }
        finally { event.submitter.disabled = false; }
      };
    } catch (error) { host.textContent = error.message; }
  }

  async function directory(host, role = null) {
    const title = role === "blood-bank" ? "Blood Banks" : role === "hospital" ? "Hospitals" : "Institution map";
    host.innerHTML = heading(role ? "Institution directory" : "Donor", title,
      role === "blood-bank" ? "Current simulated inventory and institution details." : "Active institutions and their locations.", "") +
      '<section class="panel location-panel"><div class="form-actions">' + (role ? '' : '<label>Show <select class="form-input" data-location-filter>' +
      '<option value="all">All institutions</option><option value="hospital">Hospitals</option><option value="blood-bank">Blood Banks</option>' +
      '<option value="compatible">Active compatible requests</option></select></label>') +
      '<button class="button button-secondary" data-location-refresh>Refresh map</button></div>' +
      '<div class="map-legend" aria-label="Map legend"><span><i aria-hidden="true">+</i>Hospital</span><span><i class="bank" aria-hidden="true">B</i>Blood Bank</span>' +
      (role ? '' : '<span><i class="donor" aria-hidden="true">D</i>Your location</span>') + '</div>' +
      canvas() + '<div data-location-list></div></section>';
    const filter = host.querySelector("[data-location-filter]");
    const list = host.querySelector("[data-location-list]");
    const draw = mount(host, []);
    let data, snapshot;
    const render = () => {
      if (!data) return;
      const rows = data.institutions.filter((site) => !filter || filter.value === "all" || filter.value === site.role ||
        (filter.value === "compatible" && site.compatible_requests.length));
      const points = rows.filter(position).map((site) => ({ coords: position(site), type: site.role, name: site.name, html: details(site) }));
      if (position(data.donor)) points.push({ coords: position(data.donor), type: "donor", name: "Your location" });
      draw?.(points);
      const stock = (site) => site.stock ? '<div class="table-wrap"><table><caption>Current inventory</caption>' +
        '<thead><tr><th scope="col">Blood group</th><th scope="col">Units</th></tr></thead><tbody>' +
        site.stock.map(({ blood_group, available_units }) => '<tr><td>' + esc(blood_group) + '</td><td>' +
          window.bdfStatus.stock(available_units) + '</td></tr>').join('') + '</tbody></table></div>' : '';
      list.innerHTML = rows.length ? rows.map((site) => '<details class="management-proposal"' + (role ? ' open' : '') + '><summary>' + esc(site.name) +
        (position(site) ? '' : ' · Location unavailable') + '</summary>' + details(site) + stock(site) + '</details>').join("") : '<p>No institutions match this filter.</p>';
    };
    const refresh = async (force = false) => {
      try {
        const next = role ? { institutions: await api("/institutions/" + role) } : await api("/map/institutions");
        const serialized = JSON.stringify(next);
        if (host.isConnected && (force || serialized !== snapshot)) { data = next; snapshot = serialized; render(); }
      } catch (error) { list.textContent = error.message; }
    };
    if (filter) filter.onchange = render;
    host.querySelector("[data-location-refresh]").onclick = () => refresh(true);
    await refresh();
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

  return { directory, editor, picker, recommendations };
};
