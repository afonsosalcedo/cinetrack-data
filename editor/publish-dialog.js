// The Publish dialog: shows what would be sent to GitHub, then sends it.
// Saving writes to this Mac only. The app sees nothing until it is published.

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function seasonLine(season) {
  const parts = [];
  if (season.added) parts.push(`${season.added} added`);
  if (season.removed) parts.push(`${season.removed} removed`);
  if (season.changed) parts.push(`${season.changed} changed`);
  return `<li><strong>${esc(season.id)} season:</strong> ${plural(season.after, 'film')}, was ${season.before}
    <span class="entry-secondary">(${parts.join(', ') || 'reordered'})</span></li>`;
}

function publishBody(status) {
  const close = '<button type="button" class="secondary" onclick="document.getElementById(\'publishDialog\').close()">Close</button>';
  if (!status.canPublish) {
    return `
      <h3>Publish</h3>
      <p>${esc(status.reason || 'Not ready to publish.')}</p>
      <ul class="season-errors">${(status.errors || []).slice(0, 12).map(message => `<li>${esc(message)}</li>`).join('')}</ul>
      <div class="row">${close}</div>`;
  }
  const lines = status.seasons.map(seasonLine);
  if (status.manifestChanged && status.seasons.length === 0) lines.push('<li>Season settings changed</li>');
  return `
    <form method="dialog" onsubmit="event.preventDefault(); confirmPublish()">
      <h3>Publish to the app</h3>
      <p class="entry-secondary">Version ${esc(status.liveVersion || 'none')} is live. This sends version ${esc(status.version)}.</p>
      <ul class="publish-list">${lines.join('')}</ul>
      ${status.warnings ? `<p class="entry-secondary">${plural(status.warnings, 'warning')} from the checks. Warnings do not stop a publish.</p>` : ''}
      <input type="text" class="publish-note" id="publishNote" maxlength="120"
             placeholder="What changed? For example: the shortlists" value="${esc(status.changelog)}">
      <p class="entry-secondary">Only saved changes are sent. Everyone with the app is offered this update within a few minutes, and it cannot be taken back.</p>
      <ul class="season-errors" id="publishErrors"></ul>
      <div class="row">
        <button type="submit" id="publishConfirm">Publish version ${esc(status.version)}</button>
        ${close}
      </div>
    </form>`;
}

async function openPublishDialog() {
  const dialog = document.getElementById('publishDialog');
  dialog.innerHTML = '<h3>Publish</h3><p class="entry-secondary">Checking what has changed…</p>';
  dialog.showModal();
  try {
    const status = await (await fetch('/api/publish')).json();
    dialog.innerHTML = publishBody(status);
  } catch (e) {
    dialog.innerHTML = publishBody({ canPublish: false, reason: e.message });
  }
}

async function confirmPublish() {
  const button = document.getElementById('publishConfirm');
  const errorList = document.getElementById('publishErrors');
  button.disabled = true;
  button.textContent = 'Publishing…';
  try {
    const response = await fetch('/api/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: document.getElementById('publishNote').value })
    });
    const data = await response.json();
    if (data.success) {
      document.getElementById('publishDialog').close();
      showStatus(`Published version ${data.version}`, 'success');
      return;
    }
    errorList.innerHTML = [data.error, ...(data.errors || [])].filter(Boolean)
      .map(message => `<li>${esc(message)}</li>`).join('');
  } catch (e) {
    errorList.innerHTML = `<li>${esc(e.message)}</li>`;
  }
  button.disabled = false;
  button.textContent = 'Try again';
}
