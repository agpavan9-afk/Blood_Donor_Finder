/* global window */
window.createDonorManagement = function ({ api, escapeHtml: esc, heading, showToast }, maps) {
  const root = "/donor-management";
  const groups = ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"];
  const labels = {
    name: "Full name", city: "City", blood_group: "Blood group", gender: "Gender", birth_date: "Date of birth",
    address: "Address", mobile: "Mobile number", email: "Email", username: "Username", institution_name: "Institution name",
    latitude: "Latitude", longitude: "Longitude"
  };
  const contacts = ["address", "mobile", "email"];
  const identity = ["name", "city", "blood_group", "gender", "birth_date"];
  const statusNames = { eligible: "Eligible", ineligible: "Ineligible", unknown: "Undetermined" };
  const reasons = {
    incomplete: "Eligibility data is missing or invalid.",
    interval: "The minimum donation interval has not elapsed.",
    restricted: "An institution has placed a medical restriction."
  };
  const text = (value) => esc(value == null || value === "" ? "—" : value);
  const detailsUrl = (ref) => root + "/" + encodeURIComponent(ref);
  const send = (url, method, body) => api(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const formData = (form) => Object.fromEntries(new FormData(form));
  const button = (label, style = "") => '<button type="submit" class="button ' + style + '">' + label + '</button>';
  const badge = window.bdfStatus.badge;
  const status = (label) => badge(label.toLowerCase(), label);
  const pill = (row) => badge(row.eligibility, statusNames[row.eligibility] || statusNames.unknown);
  const meta = (label, value) => '<div class="meta-row"><span>' + label + '</span><strong>' + text(value) + '</strong></div>';

  function field(key, value = "", options = {}) {
    const label = options.label || labels[key];
    const name = esc(key);
    const required = options.required ? " required" : "";
    let control;
    if (options.list) {
      control = '<select class="form-input" name="' + name + '"' + required + '><option value="">Select…</option>' +
        options.list.map(([item, title]) => '<option value="' + esc(item) + '"' + (value === item ? " selected" : "") + '>' + esc(title) + "</option>").join("") +
        "</select>";
    } else {
      control = '<input class="form-input" name="' + name + '" type="' + esc(options.type || "text") + '" value="' + esc(value) + '"' +
        (options.max ? ' max="' + esc(options.max) + '"' : '') +
        (options.autocomplete ? ' autocomplete="' + esc(options.autocomplete) + '"' : "") + required + '>';
    }
    return '<label class="form-field"><span class="form-label">' + label + "</span>" + control + "</label>";
  }

  function profileFields(keys, data, create = false) {
    return keys.map((key) => field(key, data[key] ?? "", {
      type: key === "birth_date" ? "date" : key === "email" ? "email" : key === "mobile" ? "tel" : "text",
      list: key === "gender" ? [["male", "Male"], ["female", "Female"]] : key === "blood_group" ? groups.map((group) => [group, group]) : undefined,
      required: ["name", "city", "blood_group", "username", "institution_name"].includes(key) ||
        (create && ["gender", "birth_date"].includes(key))
    })).join("");
  }

  function form(action, fields, label, hidden = "") {
    return '<form class="management-form" data-action="' + action + '">' + hidden +
      '<div class="form-grid">' + fields + '</div><div class="form-actions">' + button(label) +
      '</div><p class="form-message error" role="alert"></p></form>';
  }

  function panel(title, body, collapsible = false) {
    return collapsible
      ? '<details class="panel management-panel"><summary class="panel-head">' + title + '</summary><div class="panel-body">' + body + "</div></details>"
      : '<section class="panel management-panel"><div class="panel-head"><h2 class="panel-title">' + title + '</h2></div><div class="panel-body">' + body + "</div></section>";
  }

  function passwordForm() {
    return panel("Change password", form("password",
      field("current_password", "", { label: "Current password", type: "password", required: true, autocomplete: "current-password" }) +
      field("new_password", "", { label: "New password", type: "password", required: true, autocomplete: "new-password" }),
      "Change password"), true);
  }

  function history(row, staff, admin) {
    const records = row.history.map((entry) => '<tr><td>' + text(entry.date) + '</td><td>' + text(entry.recorder_name) +
      '</td><td>' + text(entry.institution) + '</td><td>' + (entry.corrected_by ? "Corrected by " + text(entry.corrected_by) : "—") +
      '</td>' + (staff ? '<td>' + (row.deactivated_at ? '' : '<button class="link-button" data-correct="' + entry.id + '" type="button">Correct</button>') +
        (admin ? ' <button class="link-button" data-delete-donation="' + entry.id + '" type="button">Delete donation</button>' : '') + '</td>' : "") + "</tr>").join("");
    return panel("Donation History", '<p class="donation-total"><strong>' + esc(row.donation_count) + '</strong> total donations</p>' +
      '<div class="table-wrap"><table><thead><tr><th>Date</th><th>Recorded by</th><th>Institution</th><th>Audit</th>' +
      (staff ? "<th>Action</th>" : "") + "</tr></thead><tbody>" +
      (records || '<tr><td colspan="5">No donations recorded.</td></tr>') + "</tbody></table></div>" +
      (row.deactivated_at ? '' : '<div data-correction></div>' + form("donation", field("date", row.application_date, {
        label: "Donation date", type: "date", required: true, max: row.application_date
      }), "Record donation")));
  }

  function proposals(row, staff) {
    if (!row.proposals.length) return "";
    return panel("Pending profile proposals", row.proposals.map((proposal) => {
      const changes = Object.keys(labels).filter((key) => key in proposal.new_values && proposal.old_values[key] !== proposal.new_values[key]);
      const diff = changes.map((key) => "<li><strong>" + labels[key] + "</strong> " + text(proposal.old_values[key]) +
        " → " + text(proposal.new_values[key]) + "</li>").join("");
      return '<div class="management-proposal"><strong>' + text(proposal.institution) + '</strong> ' +
        badge("approval", "Awaiting Approval") + "<ul>" + (diff || "<li>No field changes.</li>") + "</ul>" +
        (staff ? "" : '<div class="form-actions"><button class="button" data-decision="accepted" data-proposal="' + proposal.id +
          '" type="button">Accept changes</button><button class="button button-secondary" data-decision="rejected" data-proposal="' +
          proposal.id + '" type="button">Reject changes</button></div>') + "</div>";
    }).join(""));
  }

  function details(row, staff, admin) {
    const statuses = '<div class="management-statuses">' + status(row.available ? "Available" : "Unavailable") +
      status(row.verified ? "Verified" : "Unverified") + pill(row) + (row.deactivated_at ? badge("inactive", "Inactive") : "") + "</div>";
    const eligibilityNotes = row.reasons.map((reason) => "<li>" + esc(reasons[reason]) + "</li>").join("");
    const profile = panel("Donor details", statuses + '<div class="request-meta">' + meta("Reference", row.ref) + meta("Age", row.age) +
      meta("Gender", row.gender ? row.gender[0].toUpperCase() + row.gender.slice(1) : "") +
      [...identity.filter((key) => key !== "gender"), ...contacts].map((key) => meta(labels[key], row[key])).join("") +
      meta("Last donation", row.last_donation) + meta(row.medical_restriction ? "Next interval date" : "Next eligible date", row.next_eligible_date) +
      (row.waiting_days ? meta("Days remaining", row.waiting_days) : "") +
      (row.medical_restriction ? meta("Restriction reason", row.medical_restriction) : "") +
      "</div>" + (eligibilityNotes ? '<ul class="form-help">' + eligibilityNotes + "</ul>" : "") +
      (row.eligibility === "eligible" ? "" : '<p class="form-help">Availability is automatically restricted until eligibility is confirmed.</p>') +
      (staff ? "" : '<div class="form-actions"><button class="button button-secondary" type="button" data-availability="' +
        (row.availability_preference ? "0" : "1") + '">' +
        (row.availability_preference ? "Set preference to unavailable" : "Set preference to available") + "</button></div>"));
    const controls = staff && !row.deactivated_at
      ? panel("Verification and medical restriction",
        '<div class="form-actions"><button class="button button-secondary" type="button" data-verification="' + (row.verified ? "0" : "1") +
        '">' + (row.verified ? "Mark unverified" : "Mark verified") + "</button></div>" +
        form("restriction", field("reason", row.medical_restriction, { label: "Medical restriction reason" }), "Save restriction") +
        '<button type="button" class="link-button" data-remove-restriction>Remove restriction</button>', true) +
        (admin ? "" : panel("Propose profile or location changes", form("proposal",
          profileFields([...identity, "mobile", "email"], row) + '<div data-proposed-location></div>', "Send proposal")) +
          panel("Deactivate donor", '<p>Deactivation blocks sign-in and retains donation history.</p><button class="button button-secondary" type="button" data-deactivate>Deactivate donor</button>', true))
      : "";
    const identityCard = '<section class="donor-identity" aria-label="Donor identity"><span class="identity-group">' +
      text(row.blood_group) + '</span><div><p class="eyebrow">' + (staff ? 'Donor profile' : 'Your contribution matters') +
      '</p><h2>' + text(row.name) + '</h2><p>' + text(row.city) + ' · ' + text(row.ref) +
      '</p></div><div class="identity-status">' + pill(row) + '</div></section>';
    return identityCard + '<div class="donor-layout"><div>' + profile + proposals(row, staff) + controls +
      '</div><div>' + history(row, staff, admin) + '</div></div>';
  }

  function register(rows, filters) {
    const displayed = rows.filter((row) => (!filters.group || row.blood_group === filters.group) &&
      (filters.available === "" || String(row.available) === filters.available));
    const table = displayed.map((row) => '<tr><td><div class="person-name">' + text(row.name) + '</div><div class="person-ref">' + text(row.ref) +
      '</div></td><td>' + text(row.blood_group) + '</td><td>' + text(row.city) + '</td><td>' + status(row.available ? "Available" : "Unavailable") +
      '</td><td>' + status(row.verified ? "Verified" : "Unverified") + '</td><td>' + pill(row) +
      '</td><td><button class="link-button" type="button" data-donor="' + esc(row.ref) + '">Manage</button></td></tr>').join("");
    return panel("Shared donor register",
      form("search", field("q", filters.q, { label: "Search by name, reference or city", type: "search" }) +
        field("group", filters.group, { label: "Blood group filter", list: groups.map((group) => [group, group]) }) +
        field("available", filters.available, { label: "Availability filter", list: [["1", "Available"], ["0", "Unavailable"]] }), "Search") +
      '<div class="table-wrap"><table><thead><tr><th>Donor</th><th>Blood group</th><th>City</th><th>Availability</th><th>Verification</th><th>Eligibility</th><th>Action</th></tr></thead><tbody>' +
      (table || '<tr><td colspan="7">No matching donors.</td></tr>') + "</tbody></table></div>") +
      panel("Create a donor account", form("create",
        profileFields(["username"], {}, true) + field("password", "", { label: "Initial password", type: "password", required: true, autocomplete: "new-password" }) +
        profileFields([...identity, ...contacts], {}, true), "Create donor"), true);
  }

  async function show(container, page, user, initialRef = null) {
    const admin = page === "admin-donor";
    const staff = !["donor", "account"].includes(page);
    let selected = staff ? initialRef || "" : user.donorRef;
    let filters = { q: "", group: "", available: "" };
    let row;
    let busy = false;
    const refresh = async () => {
      if (page === "institution") {
        const account = await api("/institution-profile");
        container.innerHTML = heading("Account", "Institution profile", "Manage your own account and institution details.", "") +
          panel("Account and institution", form("institution", profileFields(["username", "institution_name", "mobile", "email"], account), "Save institution")) + passwordForm();
      } else if (page === "account") {
        row = await api(detailsUrl(selected));
        container.innerHTML = heading("Donor self-service", "Account Details", "Manage contact details, password, and personal location.", "") +
          panel("Contact details", form("contact", profileFields(["mobile", "email"], row), "Save contact details")) + passwordForm();
      } else if (selected) {
        row = await api(detailsUrl(selected));
        container.innerHTML = heading(staff ? "Donor maintenance" : "Donor self-service", staff ? "Donor profile" : "Donor dashboard",
          "Profile, eligibility and donation history", staff && !admin ? '<button class="button button-secondary" type="button" data-back>Back to register</button>' : "") + details(row, staff, admin);
        const pin = container.querySelector("[data-proposed-location]");
        if (pin) maps.picker(pin, row);
      } else {
        const rows = await api(root + "?q=" + encodeURIComponent(filters.q));
        container.innerHTML = heading("Donor maintenance", "Donor registry", "Search and maintain the shared donor register.", "") + register(rows, filters);
      }
    };
    const perform = async (action, feedback) => {
      if (busy) return;
      busy = true;
      try { await action(); }
      catch (error) {
        if (feedback) feedback.textContent = error.message;
        else showToast(error.message);
      } finally { busy = false; }
    };
    container.addEventListener("submit", (event) => {
      const target = event.target;
      if (!target.dataset.action) return;
      event.preventDefault();
      const submit = event.submitter;
      const feedback = target.querySelector('[role="alert"]');
      feedback.textContent = "";
      const data = formData(target);
      perform(async () => {
        if (submit) submit.disabled = true;
        try {
          const url = detailsUrl(selected);
          switch (target.dataset.action) {
            case "search": filters = data; break;
            case "contact": await send(url + "/contact", "PATCH", data); break;
            case "donation": await send(url + "/donations", "POST", data); break;
            case "correction": {
              const { id, ...change } = data;
              await send(url + "/donations/" + encodeURIComponent(id), "PATCH", change); break;
            }
            case "restriction": await send(url + "/restriction", "PUT", data); break;
            case "proposal": await send(url + "/proposals", "POST", data); break;
            case "create": selected = (await send(root, "POST", data)).ref; break;
            case "institution": await send("/institution-profile", "PATCH", data); break;
            case "password":
              await send("/account/password", "PUT", data);
              location.replace(user.role === "donor" ? "/login/donor" : "/login/organization");
              return;
          }
          if (target.dataset.action !== "search") showToast("Changes saved.");
          await refresh();
        } finally { if (submit) submit.disabled = false; }
      }, feedback);
    });
    container.addEventListener("click", (event) => {
      const target = event.target.closest("button");
      if (!target || target.type === "submit") return;
      const { donor, back, correct, availability, verification, decision, proposal, removeRestriction, deactivate, deleteDonation } = target.dataset;
      perform(async () => {
        if (correct) {
          const entry = row.history.find((record) => String(record.id) === correct);
          container.querySelector("[data-correction]").innerHTML = form("correction",
            field("date", entry.date, { label: "Corrected donation date", type: "date", required: true }) +
            field("reason", "", { label: "Correction reason", required: true }), "Save correction",
            '<input type="hidden" name="id" value="' + entry.id + '">');
          return;
        }
        const url = detailsUrl(selected);
        if (donor) selected = donor;
        else if (back !== undefined) selected = "";
        else if (availability !== undefined) await send("/donors/" + encodeURIComponent(selected) + "/availability", "PUT", { available: Number(availability) });
        else if (verification !== undefined) await send(url + "/verification", "PUT", { verified: verification === "1" });
        else if (decision) await send(url + "/proposals/" + encodeURIComponent(proposal), "PATCH", { decision });
        else if (deleteDonation) {
          if (!await window.bdfConfirm("Permanently delete this donation? Any linked request and Bank stock will be reconciled.")) return;
          await send(url + "/donations/" + encodeURIComponent(deleteDonation), "DELETE", { confirmation: deleteDonation });
          showToast("Donation deleted.");
        }
        else if (removeRestriction !== undefined) await send(url + "/restriction", "PUT", { reason: "" });
        else if (deactivate !== undefined) {
          if (!await window.bdfConfirm("Deactivate this donor account and retain its history?")) return;
          await api(url, { method: "DELETE" });
          selected = "";
        } else return;
        await refresh();
      });
    });
    try { await refresh(); }
    catch (error) { container.textContent = error.message; }
  }
  return { show, field, profileFields };
};
