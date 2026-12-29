"use strict";
window.createAdminManagement = function (ui, maps) {
  const { api, escapeHtml: esc, heading, showToast } = ui;
  const donors = window.createDonorManagement(ui, maps);
  const root = "/admin/accounts";
  const roleNames = { donor: "Donor", hospital: "Hospital", "blood-bank": "Blood Bank", admin: "Admin" };
  const donorKeys = ["name", "city", "blood_group", "gender", "birth_date", "address", "mobile", "email"];
  const institutionKeys = ["institution_name", "address", "mobile", "email"];
  const statisticsLabels = { accounts: "Active accounts", donors: "Active donors", hospitals: "Hospitals", blood_banks: "Blood Banks",
    requests: "Requests", contributions: "Contributions", inventory_units: "Active inventory units" };
  const send = (path, method, data) => api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });

  function form(action, fields, label) {
    return '<form data-admin-action="' + action + '"><div class="form-grid">' + fields + '</div>' +
      '<div class="form-actions"><button class="button" type="submit">' + label + '</button></div><p role="alert" class="form-message error"></p></form>';
  }

  function panel(label, body, collapsible = false) {
    if (collapsible) return '<details class="panel management-panel"><summary class="panel-head">' + label +
      '</summary><div class="panel-body">' + body + '</div></details>';
    return '<section class="panel location-panel"><h2 class="panel-title">' + label + '</h2>' + body + '</section>';
  }

  function profile(role, row = {}, creating = false) {
    return donors.profileFields(["username"], row, creating) +
      (creating ? donors.field("password", "", { label: "Initial password", type: "password", required: true, autocomplete: "new-password" }) : "") +
      donors.profileFields((role === "donor" ? donorKeys : institutionKeys).filter((key) => key !== "address"), row, creating) +
      (role === "donor" ? "" : donors.field("website", row.website || "", { label: "Website", type: "url" })) +
      (creating ? '<div data-create-location data-location-picker></div>' : "");
  }

  function show(host) {
    let selected, query = "", createRole = "donor", busy = false;
    async function refresh() {
      if (!host.isConnected) return;
      const stats = await api("/admin/statistics");
      const metrics = '<div class="admin-metrics">' + Object.entries(statisticsLabels)
        .map(([key, label]) => '<span>' + esc(label) + ' <strong>' + esc(stats[key]) + '</strong></span>').join("") + '</div>';
      if (!selected) {
        const rows = await api(root + "?q=" + encodeURIComponent(query));
        const accounts = rows.map((row) => '<tr><td>' + esc(row.username) + '</td><td>' + esc(row.name || row.institution_name || "—") +
          '</td><td>' + esc(roleNames[row.role]) + '</td><td>' +
          (row.demo_archived_at ? window.bdfStatus.badge("archived", "Archived") : row.disabled_at ?
            window.bdfStatus.badge("inactive", "Inactive") : window.bdfStatus.badge("active", "Active")) + '</td><td>' +
          '<button class="button button-secondary" data-admin-account="' + esc(row.id) + '">Open account</button></td></tr>').join("");
        host.innerHTML = heading("Administration", "Admin dashboard", "Accounts, records, requests and inventory.", "") +
          metrics + panel("Account registry",
            form("search", '<label>Search accounts<input class="form-input" name="q" value="' + esc(query) + '"></label>', "Search") +
            '<div class="table-wrap"><table><thead><tr><th>Username</th><th>Name</th><th>Role</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
            (accounts || '<tr><td colspan="5">No matching accounts.</td></tr>') + '</tbody></table></div>') +
          panel("Create account", '<label>Account role<select class="form-input" data-admin-role>' +
            ["donor", "hospital", "blood-bank"].map((role) => '<option value="' + role + '"' +
              (role === createRole ? " selected" : "") + '>' + roleNames[role] + '</option>').join("") +
            '</select></label>' + form("create", profile(createRole, {}, true), "Create account"), true);
        const createPanel = host.querySelector("details");
        createPanel.open = Boolean(host.dataset.creating);
        createPanel.addEventListener("toggle", () => { host.dataset.creating = createPanel.open ? "1" : ""; });
        maps.picker(host.querySelector("[data-create-location]"));
        return;
      }
      const endpoint = root + "/" + selected;
      const row = await api(endpoint);
      if (!host.isConnected) return;
      host.innerHTML = heading("Administration", esc(row.username), esc(roleNames[row.role]),
        '<button class="button button-secondary" data-admin-back>Back to accounts</button>');
      if (row.role === "admin" || row.demo_archived_at) {
        host.insertAdjacentHTML("beforeend", panel("Protected account", ""));
        if (row.role === "donor") {
          host.insertAdjacentHTML("beforeend", '<div data-admin-record></div>');
          donors.show(host.querySelector("[data-admin-record]"), "admin-donor", { role: "admin" }, row.donor_ref);
        }
        return;
      }
      host.insertAdjacentHTML("beforeend",
        panel("Correct profile", form("edit", profile(row.role, row), "Save profile correction")) +
        panel("Account access", form("password", donors.field("password", "", {
          label: "New password", type: "password", required: true, autocomplete: "new-password"
        }), "Reset password") + '<button class="button button-secondary" data-admin-state="' + (row.disabled_at ? 'restore' : 'deactivate') +
          '">' + (row.disabled_at ? 'Restore account' : 'Deactivate account') + '</button>') +
        '<div data-admin-location></div><div data-admin-record></div>');
      maps.editor(host.querySelector("[data-admin-location]"), endpoint + "/location", row);
      const record = host.querySelector("[data-admin-record]");
      if (row.role === "donor") donors.show(record, "admin-donor", { role: "admin" }, row.donor_ref);
      if (row.role === "blood-bank") window.createBankManagement(ui).show(record, "inventory", () => {}, "/admin/banks/" + row.id);
    }
    async function handle(operation, feedback) {
      if (busy) return;
      busy = true;
      try { await operation(); await refresh(); }
      catch (error) { if (feedback) feedback.textContent = error.message; else showToast(error.message); }
      finally { busy = false; }
    }
    host.addEventListener("change", (event) => {
      if (!event.target.matches("[data-admin-role]")) return;
      createRole = event.target.value;
      handle(async () => {});
    });
    host.addEventListener("submit", (event) => {
      const action = event.target.dataset.adminAction;
      if (!action) return;
      event.preventDefault();
      const data = Object.fromEntries(new FormData(event.target));
      handle(async () => {
        const endpoint = root + "/" + selected;
        if (action === "search") { query = data.q; return; }
        if (action === "create") selected = (await send(root, "POST", { ...data, role: createRole })).id;
        if (action === "edit") await send(endpoint, "PATCH", data);
        if (action === "password") await send(endpoint + "/password", "PUT", data);
        showToast("Changes saved");
      }, event.target.querySelector("[role=alert]"));
    });
    host.addEventListener("click", (event) => {
      const button = event.target.closest("[data-admin-account], [data-admin-back], [data-admin-state]");
      if (!button) return;
      handle(async () => {
        if (button.hasAttribute("data-admin-back")) selected = undefined;
        if (button.dataset.adminAccount) selected = button.dataset.adminAccount;
        if (button.dataset.adminState) {
          if (!await window.bdfConfirm(button.textContent + "?")) return;
          await send(root + "/" + selected + "/state", "PUT", { action: button.dataset.adminState });
          showToast("Account status updated");
        }
      });
    });
    refresh().catch((error) => { host.textContent = error.message; });
  }
  return { show };
};
