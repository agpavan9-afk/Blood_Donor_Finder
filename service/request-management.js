/* global window */
window.bdfRequestLabels = {
  group: (group) => group === "ALL" ? "All Blood Groups" : group,
  purpose: (purpose) => ({ emergency: "Emergency Requirement", normal: "Normal Requirement", camp: "Blood Donation Camp" })[purpose]
};
window.createRequestManagement = function ({ api, escapeHtml: esc, heading, showToast }) {
  const root = "/requests";
  const inbox = "/request-notifications";
  const groups = ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"];
  const text = (value) => esc(value == null || value === "" ? "—" : value);
  const title = (value) => value ? value[0].toUpperCase() + value.slice(1) : "";
  const date = (value) => value ? text(value.slice(0, 10)) : "—";
  const requestUrl = (id) => root + "/" + encodeURIComponent(id);
  const write = (url, method, body = {}) => api(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const button = (label, attrs = "", quiet = true) => '<button type="button" class="button ' +
    (quiet ? 'button-secondary' : '') + '" ' + attrs + '>' + label + '</button>';
  const { badge, stock } = window.bdfStatus;
  const status = (row) => badge(row.status === "pending" && row.fulfilled_units ? "partial" : row.status,
    row.status === "pending" && row.fulfilled_units ? "Partially Fulfilled" : title(row.status));
  const purposeBadge = (row) => badge(row.purpose, purpose(row.purpose));
  const { group, purpose } = window.bdfRequestLabels;
  const progress = (row) => '<strong>' + text(row.fulfilled_units) +
    (row.units_needed === null ? ' collected' : '/' + text(row.units_needed)) + '</strong>';
  const remaining = (row) => row.remaining_units === null ? 'No limit' : text(row.remaining_units) + ' remaining';
  const panel = (label, body) => '<section class="panel management-panel"><div class="panel-head"><h2 class="panel-title">' +
    label + '</h2></div><div class="panel-body">' + body + '</div></section>';
  const table = (headings, rows, empty) => '<div class="table-wrap"><table><thead><tr>' +
    headings.map((item) => '<th scope="col">' + item + '</th>').join('') + '</tr></thead><tbody>' +
    (rows || '<tr><td colspan="' + headings.length + '" class="table-empty">' + empty + '</td></tr>') + '</tbody></table></div>';

  function select(name, label, choices, value) {
    return '<label class="form-field"><span class="form-label">' + label + '</span><select class="form-input" name="' + name + '" required>' +
      choices.map(([key, caption]) => '<option value="' + esc(key) + '"' + (value === key ? ' selected' : '') + '>' + esc(caption) + '</option>').join('') +
      '</select></label>';
  }

  function requestForm(row) {
    const editing = Boolean(row);
    return '<form data-request-form><div class="form-grid">' +
      select("blood_group", "Blood group", [["", "Select group"], ...groups.map((group) => [group, group]), ["ALL", group("ALL")]], row?.blood_group || "") +
      select("purpose", "Request Purpose", ["emergency", "normal", "camp"].map((value) => [value, purpose(value)]), row?.purpose || "normal") +
      '<label class="form-field" data-camp-limit hidden><span class="form-label">Collection limit</span><span>' +
      '<input type="checkbox" name="no_limit"' + (row?.units_needed === null ? ' checked' : '') + '> No Limit</span></label>' +
      '<label class="form-field" data-required-units><span class="form-label">Required units</span><input class="form-input" type="number" min="' +
      Math.max(1, Math.min(100, row?.fulfilled_units || 0)) + '" max="100" step="1" name="units_needed" value="' + esc(row?.units_needed) + '" required></label>' +
      '</div>' +
      '<div class="form-actions"><button class="button" type="submit">' + (editing ? 'Save request changes' : 'Create request') +
      '</button></div><p role="alert" class="form-message error" data-request-error></p></form>';
  }

  function syncRequestForm(form) {
    const allGroups = form.elements.blood_group.value === "ALL";
    if (allGroups) form.elements.purpose.value = "camp";
    form.elements.purpose.disabled = allGroups;
    const camp = form.elements.purpose.value === "camp";
    const unlimited = camp && form.elements.no_limit.checked;
    form.querySelector("[data-camp-limit]").hidden = !camp;
    form.querySelector("[data-required-units]").hidden = unlimited;
    form.elements.units_needed.disabled = unlimited;
  }

  function requestTable(label, rows) {
    return panel(label, table(["Request", "Blood group", "Purpose", "Progress", "Status", "Created", "Action"],
      rows.map((row) => '<tr><td>#' + text(row.id) + '</td><td>' + text(group(row.blood_group)) +
        '</td><td>' + purposeBadge(row) + '</td><td>' + progress(row) + '</td><td>' + status(row) + '</td><td>' +
        date(row.opened_on) + '</td><td>' + button("Open request", 'data-open="' + esc(row.id) + '"') + '</td></tr>').join(""),
      "No requests in this group."));
  }

  function requestDetails(row, matches, banks, isBank, admin) {
    const totals = [
      ["Requested units", row.units_needed === null ? "No limit" : row.units_needed],
      ["Fulfilled units", row.fulfilled_units],
      ["Remaining units", row.remaining_units === null ? "No limit" : row.remaining_units],
      ["From donors", row.contributions.filter((entry) => entry.source_kind !== "blood-bank").reduce((sum, entry) => sum + entry.units, 0)],
      ["From Blood Banks", row.contributions.filter((entry) => entry.source_kind === "blood-bank").reduce((sum, entry) => sum + entry.units, 0)]
    ];
    const metrics = '<dl class="request-metrics">' + totals.map(([label, value]) =>
      '<div><dt>' + label + '</dt><dd>' + text(value) + '</dd></div>').join('') + '</dl>';
    const contributions = table(["Contributor", "Source", "Actual group", "Units", "Contribution date", "Donation record"], row.contributions.map((entry) =>
      '<tr><td>' + text(entry.name) + (entry.donor_ref ? ' · ' + text(entry.donor_ref) : '') + '</td><td>' +
      (entry.source_kind === "blood-bank" ? "Blood Bank" : "Donor") + '</td><td>' + text(entry.actual_blood_group) + '</td><td>' +
      text(entry.units) + '</td><td>' + date(entry.donation_date) + '</td><td>' + text(entry.donation_id) +
      (entry.annotations || []).map((note) => '<p class="form-help">' + text(note.reason) + ' · ' + text(note.actor) + '</p>').join("") +
      (admin ? '<form data-contribution-note="' + esc(entry.id) + '"><label>Audit note<input class="form-input" name="reason" maxlength="240" required></label>' +
        '<button class="button button-secondary" type="submit">Record note</button><p data-request-error role="alert"></p></form>' : "") + '</td></tr>').join(""),
    "No contributions recorded.");
    const responses = table(["Donor", "Invitation", "Response", "Responded"], row.responses.map((entry) =>
      '<tr><td>' + text(entry.name) + ' · ' + text(entry.donor_ref) + '</td><td>' + (entry.targeted_at ? date(entry.targeted_on) : 'General') +
      '</td><td>' + badge(entry.decision || "pending", title(entry.decision) || "Awaiting response") + '</td><td>' + date(entry.responded_on) + '</td></tr>').join(""),
    "No invitations or responses recorded.");
    const bankInvitations = table(["Blood Bank", "Invited units", "Contributed units", "Response"], row.bank_invitations.map((entry) =>
      '<tr><td>' + text(entry.name) + '</td><td>' + text(entry.requested_units) + '</td><td>' +
      text(entry.contributed_units) + '</td><td>' + badge(entry.invitation_status,
        entry.invitation_status === "partial" ? "Partially Fulfilled" : title(entry.invitation_status)) + '</td></tr>').join(""),
    "No Blood Banks invited.");
    const bankRankings = banks ? table(["Blood Bank", "Location and contact", "Distance", "Compatible stock", "Action"],
      banks.map((entry) => '<tr><td>' + text(entry.name) + '</td><td>' + ([entry.address, entry.mobile, entry.email].filter(Boolean).map(text).join('<br>') || '—') +
        '</td><td>' + (entry.distance_km === null ? 'Unavailable' : text(entry.distance_km.toFixed(1)) + ' km') + '</td><td>' +
        entry.compatible_stock.map((entry) => text(entry.blood_group) + ' · ' + stock(entry.available_units)).join('<br>') +
        '</td><td>' + (entry.invited_units ? 'Invited for ' + text(entry.invited_units) + ' units' :
          '<form data-bank-invitation="' + esc(entry.id) + '"><label class="form-field"><span class="form-label">Units to invite</span>' +
          '<input class="form-input" type="number" step="1" min="1" max="' + esc(row.remaining_units) + '" value="' +
          esc(row.remaining_units) + '" name="quantity" required></label><button class="button" type="submit">Invite Blood Bank</button>' +
          '<p role="alert" class="form-message error" data-request-error></p></form>') + '</td></tr>').join(""),
      "No Blood Banks currently have compatible stock.") : '';
    const ranked = matches ? '<p class="form-help">' + esc(matches.notice) + '</p>' + table(
      ["Donor", "Blood group", "Distance", "Eligibility", "Action"],
      matches.matches.map((entry) => '<tr><td>' + text(entry.name) + ' · ' + text(entry.donorRef) + '<div class="person-ref">' +
        text(entry.city) + '</div></td><td>' + text(entry.blood_group) + '</td><td>' +
        (entry.distanceKm === null ? 'Unavailable' : text(entry.distanceKm.toFixed(1)) + ' km') + '</td><td>' + badge("eligible", "Eligible") + '</td><td>' +
        button("Open donor profile", 'data-profile="' + esc(entry.donorRef) + '"') + ' ' +
        (row.purpose === "camp" ? '' : entry.invited ? badge("info", "Invited") : button("Send invitation", 'data-invite="' + esc(entry.donorRef) + '"', false)) +
        '</td></tr>').join(""), "No eligible donors currently match this request.") : '';
    return heading("Request management", "Request #" + esc(row.id), esc(row.hospital_name) + " · " + esc(row.location_city),
      '<div class="form-actions">' + button("Back to requests", "data-back") +
      (admin ? button("Delete request", "data-delete-request") : "") + '</div>') +
      panel("Request details", '<div class="management-statuses">' + status(row) + '<span>' + text(group(row.blood_group)) + '</span><span>' +
        purposeBadge(row) + '</span><span>' + progress(row) + '</span><span>' + remaining(row) + '</span></div>' +
      metrics + '<p class="form-help">Requested by ' + text(row.requester_name || row.hospital_name) + ' · ' + date(row.opened_on) + '</p>' +
        (row.legacy_status === "matched" ? '<p class="form-help">Legacy shortlist recorded. Contributions are listed below.</p>' : "")) +
      (!admin && row.status === "pending" ? panel("Donor recommendations", button("Find donors", "data-rank") + ranked + '<div data-donor-map></div>') : "") +
      (!admin && !isBank && row.status === "pending" && row.purpose === "emergency" ?
        panel("Blood Bank recommendations", button("Find Blood Banks", "data-rank-banks") + bankRankings + '<div data-bank-map></div>') : "") +
      panel("Contributions", contributions) + panel("Donor responses", responses) +
      (!isBank ? panel("Blood Bank invitations", bankInvitations) : "") +
      (row.status === "pending" ? panel("Edit pending request", requestForm(row) +
        (row.purpose === "camp" ? button("Close campaign", 'data-finish="close"') : '') +
        button("Withdraw request", 'data-finish="withdraw"')) : "");
  }

  function notification(row) {
    const actions = row.visibility === "offer"
      ? '<div class="form-actions">' + (row.can_accept ? button("Accept and record 1 unit", 'data-decision="accepted"', false) : "") +
        button("Reject", 'data-decision="rejected"') + (row.targeted ? "" : button("Ignore", 'data-decision="ignored"')) + '</div>'
      : row.decision ? '<p>' + badge(row.decision, title(row.decision)) +
        (row.donation_id ? ' · Donation #' + text(row.donation_id) + ' · ' + date(row.donation_date) : "") + '</p>' : '';
    return '<article class="request-notification" data-request="' + esc(row.id) + '"><div class="availability-line"><strong>' +
      text(row.hospital_name) + ' · Request #' + text(row.id) + '</strong>' + (row.unread ? badge("info", "Unread") : '') +
      '</div><p class="form-help">' + text(row.location_city) + ' · ' + text(group(row.blood_group)) + ' · ' + purposeBadge(row) + ' · ' +
      date(row.opened_on) + '</p><div class="management-statuses">' + status(row) + '<span>' + progress(row) + '</span><span>' +
      remaining(row) + '</span></div>' +
      (row.visibility === "offer" && row.reason ? '<p class="form-help">' + esc(row.reason) + '</p>' : "") +
      (row.can_accept ? '<p class="form-help">For this demo, acceptance immediately records one completed donation.</p>' : '') +
      actions + (row.unread ? button("Mark read", "data-read") : "") + '<p role="alert" class="form-message error" data-notice-error></p></article>';
  }

  function showInbox(container, onUnread) {
    let busy = false;
    const refresh = async () => {
      const data = await api(inbox);
      if (!container.isConnected) return;
      onUnread(data.unread);
      const list = (label, entries, empty) => panel(label, entries.map(notification).join('') || '<p class="form-help">' + empty + '</p>');
      container.innerHTML = heading("Donor self-service", "Request notifications", data.unread + " unread", button("Refresh", "data-refresh")) +
        list("Targeted requests", data.notifications.filter((row) => row.visibility === "offer" && row.targeted), "No targeted requests.") +
        list("Compatible general requests", data.notifications.filter((row) => row.visibility === "offer" && !row.targeted), "No compatible general requests.") +
        list("Request history", data.notifications.filter((row) => row.visibility === "history"), "No past requests or responses.");
    };
    container.addEventListener("click", async (event) => {
      const action = event.target.closest("button");
      if (!action || busy) return;
      const card = action.closest("[data-request]");
      busy = true;
      action.disabled = true;
      try {
        if (action.dataset.decision) {
          await write(inbox + "/" + card.dataset.request + "/respond", "POST", { decision: action.dataset.decision });
          showToast(action.dataset.decision === "accepted" ? "Donation recorded." : "Response saved.");
        } else if (action.hasAttribute("data-read")) {
          await write(inbox + "/" + card.dataset.request + "/read", "POST");
        }
        await refresh();
      } catch (error) {
        if (card) card.querySelector("[data-notice-error]").textContent = error.message;
        else showToast(error.message);
      } finally { busy = false; action.disabled = false; }
    });
    refresh().catch((error) => { container.textContent = error.message; });
    return () => { if (!busy && container.isConnected) return refresh(); };
  }

  function showInstitution(container, user, initial, onSelect, openProfile, maps) {
    const admin = user.role === "admin";
    let selected = initial;
    let ranks = null;
    let banks = null;
    let busy = false;
    let dirty = false;
    let previous = "";
    const refresh = async (reloadRecommendations = false) => {
      const url = requestUrl(selected);
      let data;
      try { data = await api(selected ? url : root); }
      catch (error) {
        if (!selected || error.status !== 404) throw error;
        selected = null;
        ranks = banks = null;
        onSelect(null);
        data = await api(root);
      }
      if (!container.isConnected) return;
      if (selected && data.status !== "pending") { ranks = null; banks = null; }
      if (selected && reloadRecommendations) {
        if (ranks) ranks = await api(url + "/recommendations");
        if (banks) banks = await api(url + "/bank-recommendations");
      }
      const current = JSON.stringify([selected, data, ranks, banks]);
      if (current === previous) return;
      previous = current;
      dirty = false;
      if (selected) {
        container.innerHTML = requestDetails(data, ranks, banks, user.role === "blood-bank", admin);
        if (ranks) maps.recommendations(container.querySelector("[data-donor-map]"), data, ranks.matches);
        if (banks) maps.recommendations(container.querySelector("[data-bank-map]"), data, banks);
      }
      else {
        container.innerHTML = heading("Request management", "Blood requests", "Track requests, responses and contributions.", "") +
          (admin ? "" : panel("Create request", requestForm(null))) +
          requestTable("Pending requests", data.filter((row) => row.status === "pending")) +
          requestTable("Fulfilled requests", data.filter((row) => row.status === "fulfilled")) +
          requestTable("Closed and withdrawn requests", data.filter((row) => ["closed", "withdrawn"].includes(row.status))) +
          (data.some((row) => row.status === "scheduled") ? requestTable("Later application dates", data.filter((row) => row.status === "scheduled")) : "");
      }
      container.querySelectorAll("[data-request-form]").forEach(syncRequestForm);
    };
    container.addEventListener("input", () => { dirty = true; });
    container.addEventListener("change", (event) => {
      const form = event.target.closest("[data-request-form]");
      if (form) syncRequestForm(form);
    });
    container.addEventListener("submit", async (event) => {
      if (!event.target.matches("[data-request-form], [data-bank-invitation], [data-contribution-note]")) return;
      event.preventDefault();
      if (busy) return;
      const form = event.target;
      const submit = event.submitter;
      const feedback = form.querySelector("[data-request-error]");
      busy = true;
      if (submit) submit.disabled = true;
      feedback.textContent = "";
      try {
        const data = Object.fromEntries(new FormData(form));
        if (form.dataset.contributionNote) {
          await write(requestUrl(selected) + "/contributions/" + form.dataset.contributionNote + "/annotations", "POST", data);
          await refresh();
          showToast("Contribution note recorded.");
          return;
        }
        if (form.dataset.bankInvitation) {
          await write(requestUrl(selected) + "/bank-invitations", "POST", { ...data, bank_id: form.dataset.bankInvitation });
          banks = await api(requestUrl(selected) + "/bank-recommendations");
          await refresh();
          showToast("Blood Bank invited.");
          return;
        }
        data.purpose = form.elements.purpose.value;
        if (data.no_limit) data.units_needed = null;
        delete data.no_limit;
        const result = await write(selected ? requestUrl(selected) : root, selected ? "PATCH" : "POST", data);
        selected = selected || result.requestId;
        ranks = null;
        banks = null;
        onSelect(selected);
        await refresh();
        showToast("Request saved.");
      } catch (error) { feedback.textContent = error.message; }
      finally { busy = false; if (submit) submit.disabled = false; }
    });
    container.addEventListener("click", async (event) => {
      const action = event.target.closest("button");
      if (!action || action.type === "submit" || busy) return;
      busy = true;
      action.disabled = true;
      try {
        const data = action.dataset;
        const url = requestUrl(selected);
        if (data.open) { selected = data.open; ranks = null; banks = null; }
        else if (data.back !== undefined) { selected = null; ranks = null; banks = null; }
        else if (data.rank !== undefined) ranks = await api(url + "/recommendations");
        else if (data.rankBanks !== undefined) banks = await api(url + "/bank-recommendations");
        else if (data.invite) {
          await write(url + "/invitations", "POST", { donor_ref: data.invite });
          ranks = await api(url + "/recommendations");
          showToast("Invitation sent.");
        } else if (data.profile) { openProfile(data.profile); return; }
        else if (data.deleteRequest !== undefined) {
          if (!await window.bdfConfirm("Permanently delete this request and its invitations and contributions? Recorded donations and stock movements will be retained.")) return;
          await write(url, "DELETE", { confirmation: String(selected) });
          selected = ranks = banks = null;
          showToast("Request deleted.");
        }
        else if (data.finish) {
          if (!await window.bdfConfirm((data.finish === "close" ? "Close this campaign" : "Withdraw this request") + " and retain recorded contributions?")) return;
          await write(url + "/" + data.finish, "POST");
          ranks = null;
          banks = null;
          showToast(data.finish === "close" ? "Campaign closed." : "Request withdrawn.");
        } else return;
        onSelect(selected);
        await refresh();
      } catch (error) { showToast(error.message); }
      finally { busy = false; action.disabled = false; }
    });
    refresh().catch((error) => { container.textContent = error.message; });
    return async () => {
      if (busy || dirty || !container.isConnected) return;
      if (!selected) return refresh();
      busy = true;
      try { await refresh(true); }
      finally { busy = false; }
    };
  }
  return { showInbox, showInstitution };
};
