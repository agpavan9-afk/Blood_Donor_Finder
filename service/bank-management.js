/* global window */
window.createBankManagement = function ({ api, escapeHtml: esc, heading, showToast }) {
  const root = "/bank";
  const groups = ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"];
  const kinds = { manual: "Manual adjustment", "donor-credit": "Donor contribution", "request-transfer": "Hospital transfer",
    "donor-credit-reversal": "Donation credit reversal" };
  const { badge, stock } = window.bdfStatus;
  const val = (value) => esc(value == null || value === "" ? "—" : value);
  const title = (value) => value ? value[0].toUpperCase() + value.slice(1) : "";
  const write = (url, method, body = {}, base = root) => api(base + url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const button = (label, attributes = "") => '<button type="button" class="button button-secondary" ' + attributes + '>' + label + '</button>';
  const panel = (title, html) => '<section class="panel management-panel"><div class="panel-head"><h2 class="panel-title">' +
    title + '</h2></div><div class="panel-body">' + html + '</div></section>';
  const table = (headers, rows, empty) => '<div class="table-wrap"><table><thead><tr>' +
    headers.map((label) => '<th scope="col">' + label + '</th>').join('') + '</tr></thead><tbody>' +
    (rows || '<tr><td class="table-empty" colspan="' + headers.length + '">' + empty + '</td></tr>') + '</tbody></table></div>';
  const input = (label, name, attrs = "", value = "") => '<label class="form-field"><span class="form-label">' + label +
    '</span><input class="form-input" name="' + name + '" value="' + esc(value) + '" ' + attrs + '></label>';
  const select = (label, name, choices) => '<label class="form-field"><span class="form-label">' + label +
    '</span><select class="form-input" name="' + name + '" required>' +
    choices.map(([value, caption]) => '<option value="' + esc(value) + '">' + esc(caption) + '</option>').join('') + '</select></label>';
  const form = (action, html, label) => '<form class="management-form" data-bank-action="' + action + '"><div class="form-grid">' +
    html + '</div><div class="form-actions"><button type="submit" class="button">' + label +
    '</button></div><p class="form-message error" role="alert" data-bank-error></p></form>';

  function inventory(data) {
    const balances = '<div class="inventory-grid">' + data.stock.map((row) =>
      '<article class="stock-card" aria-label="' + val(row.blood_group) + ' inventory"><strong>' + val(row.blood_group) +
      '</strong><span class="stock-count">' + val(row.available_units) + '</span><small>available units</small>' +
      stock(row.available_units) + '</article>').join('') + '</div>';
    const history = table(["Transaction date", "Blood group", "Change", "Balance after entry", "Actor", "Reason", "Links"],
      data.history.map((row) => '<tr><td>' + val(row.transaction_date) + '</td><td>' + val(row.blood_group) +
      '</td><td>' + (row.quantity_change > 0 ? '+' : '') + val(row.quantity_change) + '</td><td>' + val(row.balance_after) +
      '</td><td>' + val(row.actor_name) + '</td><td>' + val(kinds[row.kind]) + '<div class="person-ref">' + val(row.reason) +
      '</div></td><td>' + [row.request_id && 'Request #' + val(row.request_id), row.donation_id && 'Donation #' + val(row.donation_id),
        row.contribution_id && 'Contribution #' + val(row.contribution_id), row.removed_request_id && 'Deleted request #' + val(row.removed_request_id),
        row.removed_donation_id && 'Deleted donation #' + val(row.removed_donation_id),
        row.removed_contribution_id && 'Deleted contribution #' + val(row.removed_contribution_id),
        row.reverses_transaction_id && 'Reverses transaction #' + val(row.reverses_transaction_id)].filter(Boolean).join('<br>') + '</td></tr>').join(''),
    "No inventory transactions.");
    const adjustment = form("adjustment",
      select("Blood group", "blood_group", groups.map((group) => [group, group])) +
      select("Adjustment", "direction", [["add", "Add stock"], ["remove", "Remove stock"]]) +
      input("Units", "quantity", 'type="number" min="1" max="2147483647" step="1" required') +
      input("Transaction date", "transaction_date", 'type="date" max="' + esc(data.today) + '" required', data.today) +
      input("Reason", "reason", 'required maxlength="240"'), "Record stock adjustment");
    return heading("Blood Bank", "Inventory", "Simulated stock and transactions.", button("Refresh", "data-bank-refresh")) +
      '<div class="request-layout">' + panel("Current stock", balances) + panel("Adjust stock", adjustment) + '</div>' +
      panel("Transaction history", history);
  }

  function notification(row) {
    const choices = row.compatible_stock.map((entry) => [entry.blood_group, entry.blood_group + " · " + entry.available_units + " available"]);
    const transfer = row.can_respond && row.max_transfer > 0
      ? form("transfer", select("Actual stock group", "blood_group", choices) +
        input("Units to contribute", "quantity", 'type="number" step="1" min="1" max="' + val(row.max_transfer) + '" required'), "Contribute stock")
      : row.can_respond ? '<p class="form-help">There is no compatible stock available to contribute.</p>' : '';
    const progress = [
      ["Total Requested Units", row.units_needed], ["Total Fulfilled Units", row.fulfilled_units],
      ["Remaining Units", row.remaining_units], ["Units requested from this Bank", row.requested_units],
      ["Units already supplied by this Bank", row.contributed_units]
    ].map(([label, units]) => '<div><dt>' + esc(label) + '</dt><dd>' + val(units) + '</dd></div>').join("");
    const partial = row.status === "pending" && row.fulfilled_units > 0;
    return '<article class="request-notification" data-bank-request="' + val(row.id) + '"><div class="availability-line"><strong>' +
      val(row.hospital_name) + ' · Request #' + val(row.id) + '</strong>' +
      (row.unread ? badge("info", "Unread") : '') + '</div><p class="form-help">' + val(row.location_city) + ' · ' +
      val(row.blood_group) + ' · ' + badge(row.purpose, window.bdfRequestLabels.purpose(row.purpose)) + ' · ' + val(row.opened_on) +
      '</p><div class="management-statuses">' + badge(partial ? "partial" : row.status, partial ? "Partially Fulfilled" : title(row.status)) +
      badge(row.invitation_status, "Invitation " + (row.invitation_status === "partial" ? "Partially Fulfilled" : title(row.invitation_status))) +
      '</div><dl class="invitation-metrics">' + progress + '</dl>' +
      '<progress class="invitation-progress" aria-label="Total request fulfilment" value="' + val(row.fulfilled_units) + '" max="' +
      val(row.units_needed) + '"></progress><p class="form-help">Current compatible inventory ' + (choices.length ?
        row.compatible_stock.map((entry) => val(entry.blood_group) + ' ' + stock(entry.available_units)).join(' ') : stock(0)) + '</p>' +
      transfer + (row.can_respond ? button("Reject remaining invitation", "data-bank-reject") : '') + ' ' +
      (row.unread ? button("Mark read", "data-bank-read") : '') + '<p role="alert" class="form-message error" data-bank-error></p></article>';
  }

  function notifications(data) {
    const list = (name, rows, empty) => panel(name, rows.map(notification).join('') || '<p class="form-help">' + empty + '</p>');
    return heading("Blood Bank", "Hospital invitations", data.unread + ' unread', button("Refresh", "data-bank-refresh")) +
      list("Incoming invitations", data.notifications.filter((row) => row.can_respond), "No open invitations.") +
      list("Invitation history", data.notifications.filter((row) => !row.can_respond), "No completed, declined or closed invitations.");
  }

  function show(container, view, onUnread, inventoryRoot = root) {
    const isInbox = view === "bank-inbox";
    const pending = new Map();
    let busy = false;
    let dirty = false;
    let previous = "";
    const refresh = async (force = false) => {
      const data = await api(isInbox ? root + "/notifications" : inventoryRoot + "/inventory");
      if (!container.isConnected) return;
      if (isInbox) onUnread(data.unread);
      const serialized = JSON.stringify(data);
      if (force || (isInbox || !dirty) && serialized !== previous) {
        const drafts = new Map();
        const focused = document.activeElement;
        let focus;
        if (isInbox && dirty && !force) {
          container.querySelectorAll('[data-bank-action="transfer"]').forEach((form) => {
            const id = form.closest("[data-bank-request]").dataset.bankRequest;
            drafts.set(id, Object.fromEntries(new FormData(form)));
            if (form.contains(focused)) focus = { id, field: focused.name };
          });
        }
        container.innerHTML = isInbox ? notifications(data) : inventory(data);
        container.querySelectorAll('[data-bank-action="transfer"]').forEach((form) => {
          const id = form.closest("[data-bank-request]").dataset.bankRequest;
          const draft = drafts.get(id);
          if (!draft) return;
          const { blood_group, quantity } = form.elements;
          if ([...blood_group.options].some((item) => item.value === draft.blood_group)) blood_group.value = draft.blood_group;
          quantity.value = draft.quantity;
          if (id === focus?.id) form.elements.namedItem(focus.field)?.focus({ preventScroll: true });
        });
        dirty = drafts.size > 0;
        previous = serialized;
      }
    };
    container.addEventListener("input", () => { dirty = true; });
    async function perform(action, control, feedback) {
      if (busy) return;
      busy = true;
      if (control) control.disabled = true;
      if (feedback) feedback.textContent = "";
      try {
        await action();
        await refresh(true);
      } catch (error) {
        if (feedback) feedback.textContent = error.message;
        else showToast(error.message);
      } finally { busy = false; if (control) control.disabled = false; }
    }
    container.addEventListener("submit", (event) => {
      const target = event.target;
      const operation = target.dataset.bankAction;
      if (!operation) return;
      event.preventDefault();
      const data = Object.fromEntries(new FormData(target));
      perform(async () => {
        if (operation === "transfer") {
          const ref = target.closest("[data-bank-request]").dataset.bankRequest;
          const signature = JSON.stringify(data);
          if (pending.get(ref)?.signature !== signature) pending.set(ref, { signature, key: crypto.randomUUID() });
          await write("/notifications/" + encodeURIComponent(ref) + "/transfer", "POST", {
            ...data, submission_key: pending.get(ref).key
          });
          pending.delete(ref);
        } else if (operation === "adjustment") await write("/inventory/adjustments", "POST", data, inventoryRoot);
        showToast("Changes saved.");
      }, event.submitter, target.querySelector("[data-bank-error]"));
    });
    container.addEventListener("click", (event) => {
      const control = event.target.closest("button");
      if (!control || control.type === "submit") return;
      const card = control.closest("[data-bank-request]");
      perform(async () => {
        if (!card) return;
        const action = control.hasAttribute("data-bank-reject") ? "reject" : "read";
        await write("/notifications/" + encodeURIComponent(card.dataset.bankRequest) + "/" + action, "POST");
      }, control, card?.querySelector("[data-bank-error]"));
    });
    refresh(true).catch((error) => { container.textContent = error.message; });
    return () => { if (!busy && container.isConnected) return refresh(); };
  }
  return { show };
};
