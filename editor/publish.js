// Publishing: commits the saved data files and pushes them to GitHub, which is
// where the app downloads them from. Only manifest.json and the season files
// are committed; anything else that has changed in the repository is left alone.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { validateAll } = require('./validate');

const BRANCH = 'main';
const REMOTE = 'origin';
const LIVE = `${REMOTE}/${BRANCH}`;
const SEASON_FILE = /^oscars\d{4}\.json$/;

function git(dataDir, args) {
  return execFileSync('git', ['-C', dataDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // Fail instead of waiting for a password nobody can type.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 64 * 1024 * 1024
  });
}

function gitMessage(error) {
  return String(error.stderr || error.message || error).trim().split('\n').slice(-3).join(' ');
}

/** The file as GitHub last had it, or null if it is not there. */
function liveJson(dataDir, filename) {
  try {
    return JSON.parse(git(dataDir, ['show', `${LIVE}:${filename}`]));
  } catch (e) {
    return null;
  }
}

function diskJson(dataDir, filename) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, filename), 'utf8'));
}

/** Why this folder cannot be published from, or null if it can. */
function refusal(dataDir) {
  let top;
  try {
    top = git(dataDir, ['rev-parse', '--show-toplevel']).trim();
  } catch (e) {
    return 'This folder is a copy of the data, not the repository, so there is nothing to publish from here.';
  }
  if (fs.realpathSync(top) !== fs.realpathSync(dataDir)) {
    return 'This folder is a copy of the data, not the repository, so there is nothing to publish from here.';
  }
  const branch = git(dataDir, ['branch', '--show-current']).trim();
  if (branch !== BRANCH) return `The repository is on the branch "${branch}". Publishing only works from ${BRANCH}.`;
  return null;
}

function seasonChange(id, before, after) {
  const key = film => String(film.id);
  const old = new Map((before || []).map(film => [key(film), JSON.stringify(film)]));
  const now = new Map(after.map(film => [key(film), JSON.stringify(film)]));
  let added = 0, removed = 0, changed = 0;
  for (const [filmId, text] of now) {
    if (!old.has(filmId)) added += 1;
    else if (old.get(filmId) !== text) changed += 1;
  }
  for (const filmId of old.keys()) if (!now.has(filmId)) removed += 1;
  return { id, before: before ? before.length : 0, after: after.length, added, removed, changed };
}

/** What a publish would send, and anything that stands in its way. */
function publishStatus(dataDir) {
  const reason = refusal(dataDir);
  if (reason) return { canPublish: false, reason };

  let offline = false;
  try {
    git(dataDir, ['fetch', '--quiet', REMOTE, BRANCH]);
  } catch (e) {
    offline = true;
  }

  const behind = parseInt(git(dataDir, ['rev-list', '--count', `HEAD..${LIVE}`]), 10);

  const manifest = diskJson(dataDir, 'manifest.json');
  const liveManifest = liveJson(dataDir, 'manifest.json');
  const manifestChanged = JSON.stringify(manifest) !== JSON.stringify(liveManifest);

  const seasons = [];
  for (const year of manifest.years) {
    const filename = `oscars${year.id}.json`;
    const before = liveJson(dataDir, filename);
    const after = diskJson(dataDir, filename);
    if (JSON.stringify(before) !== JSON.stringify(after)) seasons.push(seasonChange(year.id, before, after));
  }

  const report = validateAll(dataDir);
  const errors = report.flatMap(file => file.errors.map(message => `${file.name}: ${message}`));
  const warnings = report.reduce((sum, file) => sum + file.warnings.length, 0);

  const status = {
    canPublish: false,
    reason: null,
    liveVersion: liveManifest ? liveManifest.version : null,
    version: manifest.version,
    changelog: liveManifest && liveManifest.changelog === manifest.changelog ? '' : (manifest.changelog || ''),
    manifestChanged,
    seasons,
    errors,
    warnings
  };

  if (offline) status.reason = 'GitHub could not be reached. Check the connection and try again.';
  else if (behind > 0) status.reason = 'GitHub has changes this Mac does not have. Pull them first, then publish.';
  else if (errors.length > 0) status.reason = 'The data has errors. Fix them before publishing.';
  else if (!manifestChanged && seasons.length === 0) status.reason = 'Nothing to publish. GitHub already has everything saved here.';
  else status.canPublish = true;
  return status;
}

/** The data files that differ from the last commit. */
function uncommittedDataFiles(dataDir) {
  return git(dataDir, ['status', '--porcelain', '--', 'manifest.json', ':(glob)oscars*.json'])
    .split('\n')
    .filter(Boolean)
    .map(line => line.slice(3).trim())
    .filter(name => name === 'manifest.json' || SEASON_FILE.test(name));
}

/**
 * Commits the saved data files and pushes them. If the push fails the commit
 * stays, and publishing again sends it.
 */
function publish(dataDir, note, writeJson) {
  const status = publishStatus(dataDir);
  if (!status.canPublish) return { success: false, error: status.reason, errors: status.errors || [] };

  // The app only offers an update when the version is new.
  if (status.version === status.liveVersion) {
    const manifest = diskJson(dataDir, 'manifest.json');
    const parts = manifest.version.split('.');
    parts[2] = parseInt(parts[2], 10) + 1;
    manifest.version = parts.join('.');
    manifest.lastUpdated = new Date().toISOString();
    writeJson(path.join(dataDir, 'manifest.json'), manifest);
    status.version = manifest.version;
  }

  const files = uncommittedDataFiles(dataDir);
  let committed = false;
  if (files.length > 0) {
    const text = String(note || '').trim().replace(/\s+/g, ' ');
    const message = text ? `Data: ${text} (version ${status.version})` : `Data: version ${status.version}`;
    try {
      git(dataDir, ['add', '--', ...files]);
      git(dataDir, ['commit', '--quiet', '-m', message, '--', ...files]);
      committed = true;
    } catch (e) {
      return { success: false, error: `Not published. The commit failed: ${gitMessage(e)}` };
    }
  }

  try {
    git(dataDir, ['push', '--quiet', REMOTE, BRANCH]);
  } catch (e) {
    return {
      success: false,
      error: `Saved on this Mac but not sent to GitHub: ${gitMessage(e)} Publish again to retry.`
    };
  }
  return { success: true, version: status.version, committed };
}

module.exports = { publishStatus, publish };
