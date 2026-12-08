const MAX_BYTES = 100 * 1024 * 1024;
const CONFIG_KEY = 'postroom.workspace.v1';
const API = 'https://api.github.com';
const $ = (selector) => document.querySelector(selector);
const state = { owner: '', repo: '', token: '', branch: 'main', queue: [] };

function loadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(CONFIG_KEY) || '{}');
    state.owner = saved.owner || '';
    state.repo = saved.repo || '';
  } catch { localStorage.removeItem(CONFIG_KEY); }
  if (state.owner && state.repo) $('#connection-label').textContent = `${state.owner}/${state.repo}`;
}

function pathFor(path) { return path.split('/').map(encodeURIComponent).join('/'); }
async function github(path, options = {}) {
  const response = await fetch(`${API}/repos/${encodeURIComponent(state.owner)}/${encodeURIComponent(state.repo)}/contents/${pathFor(path)}`, {
    ...options,
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${state.token}`, 'X-GitHub-Api-Version': '2022-11-28', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
  });
  const data = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `GitHub returned ${response.status}`);
  return data;
}

function encodeBytes(bytes) {
  let binary = '';
  const block = 3 * 8192;
  for (let offset = 0; offset < bytes.length; offset += block) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + block, bytes.length)));
  }
  return btoa(binary);
}

async function saveFile(path, content, message, sha) {
  const body = { message, content: btoa(unescape(encodeURIComponent(content))), branch: state.branch };
  if (sha) body.sha = sha;
  return github(path, { method: 'PUT', body: JSON.stringify(body) });
}

function statusLabel(value) {
  return ({ scheduled: 'scheduled', publishing: 'publishing', published: 'published', failed: 'failed', needs_review: 'needs review', cancelled: 'cancelled' })[value] || value;
}

function formatDate(value) {
  try { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value)); }
  catch { return value; }
}

function renderQueue(posts) {
  state.queue = posts.sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  $('#queue-count').textContent = String(posts.length);
  const host = $('#queue-list');
  if (!posts.length) {
    host.innerHTML = '<div class="empty-queue"><span class="empty-orbit" aria-hidden="true"><i></i><i></i><i></i></span><h3>Your queue is clear.</h3><p>Once you schedule a video, its progress will appear here.</p></div>';
    return;
  }
  host.innerHTML = posts.map((post) => {
    const targets = Object.entries(post.platforms || {}).map(([platform, result]) => `<span class="mini-platform ${escapeHtml(result.status)}">${escapeHtml(platform)} · ${escapeHtml(statusLabel(result.status))}</span>`).join('');
    const canCancel = Object.values(post.platforms || {}).some((result) => result.status === 'scheduled');
    return `<article class="queue-card"><div class="queue-thumb" aria-hidden="true">▶</div><div><h3>${escapeHtml(post.title || 'Untitled video')}</h3><div class="queue-card-meta">${escapeHtml(formatDate(post.scheduled_at))} · ${post.file_size ? formatBytes(post.file_size) : 'Video'}</div><div class="queue-platforms">${targets}</div><div class="queue-card-actions"><span class="queue-time">${post.last_error ? escapeHtml(post.last_error) : 'Local schedule time saved as UTC'}</span>${canCancel ? `<button type="button" data-cancel="${escapeHtml(post.id)}">Cancel</button>` : ''}</div></div></article>`;
  }).join('');
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function formatBytes(bytes) { return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`; }
function setMessage(node, message, ok = false) { node.textContent = message; node.style.color = ok ? 'var(--green)' : ''; }

async function readPost(path) {
  const item = await github(path);
  const raw = atob(item.content.replace(/\n/g, ''));
  const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  const content = new TextDecoder().decode(bytes);
  return { post: JSON.parse(content), sha: item.sha };
}

async function refreshQueue() {
  if (!state.token) return;
  $('#refresh-button').disabled = true;
  try {
    const response = await github('queue/posts');
    if (!Array.isArray(response)) { renderQueue([]); return; }
    const posts = await Promise.all(response.filter((entry) => entry.type === 'file' && entry.name.endsWith('.json')).map(async (entry) => {
      try { return (await readPost(entry.path)).post; } catch { return null; }
    }));
    renderQueue(posts.filter(Boolean));
  } catch (error) {
    if (!String(error.message).includes('Not Found')) setMessage($('#form-message'), `Could not load queue: ${error.message}`);
  } finally { $('#refresh-button').disabled = false; }
}

async function connectWorkspace(event) {
  event.preventDefault();
  const message = $('#connect-message');
  state.owner = $('#repo-owner').value.trim();
  state.repo = $('#repo-name').value.trim();
  state.token = $('#github-token').value.trim();
  setMessage(message, 'Checking private repository…', true);
  try {
    const repoInfo = await fetch(`${API}/repos/${encodeURIComponent(state.owner)}/${encodeURIComponent(state.repo)}`, { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${state.token}`, 'X-GitHub-Api-Version': '2022-11-28' } });
    const data = await repoInfo.json();
    if (!repoInfo.ok) throw new Error(data.message || `GitHub returned ${repoInfo.status}`);
    state.branch = data.default_branch;
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ owner: state.owner, repo: state.repo }));
    $('#connection-label').textContent = `${state.owner}/${state.repo}`;
    $('.sync-state').classList.add('is-connected');
    $('#secrets-link').href = `https://github.com/${encodeURIComponent(state.owner)}/${encodeURIComponent(state.repo)}/settings/secrets/actions`;
    $('#workspace-dialog').close();
    $('#github-token').value = '';
    setMessage($('#form-message'), 'Workspace connected for this session.', true);
    await refreshQueue();
  } catch (error) {
    state.token = '';
    setMessage(message, `Could not connect: ${error.message}`);
  }
}

function selectedFile(file) {
  if (!file) return false;
  const title = $('#file-title');
  const hint = $('#file-hint');
  const zone = $('#dropzone');
  if (!file.type.startsWith('video/')) { setMessage($('#form-message'), 'Choose a video file.'); return false; }
  if (file.size > MAX_BYTES) { setMessage($('#form-message'), 'This video is over the 100 MB private repository limit.'); return false; }
  Object.defineProperty($('#video-file'), 'selectedFile', { configurable: true, value: file });
  title.textContent = file.name;
  hint.textContent = `${formatBytes(file.size)} · ready to queue`;
  zone.classList.add('has-file');
  setMessage($('#form-message'), '');
  return true;
}

async function submitPost(event) {
  event.preventDefault();
  const message = $('#form-message');
  const file = $('#video-file').selectedFile || $('#video-file').files[0];
  const platforms = [...document.querySelectorAll('input[name="platform"]:checked')].map((el) => el.value);
  if (!state.token) { setMessage(message, 'Connect your private GitHub workspace first.'); $('#workspace-dialog').showModal(); return; }
  if (!file) { setMessage(message, 'Choose a video to upload.'); return; }
  if (!platforms.length) { setMessage(message, 'Choose at least one destination.'); return; }
  const localTime = new Date($('#schedule-time').value);
  if (!Number.isFinite(localTime.getTime()) || localTime.getTime() <= Date.now()) { setMessage(message, 'Choose a time in the future.'); return; }
  const button = $('#schedule-button');
  button.disabled = true;
  button.querySelector('span').textContent = 'Saving video…';
  setMessage(message, 'Saving video to your private repository. Large videos can take a moment.', true);
  try {
    const id = crypto.randomUUID();
    const safeName = file.name.normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(-80) || 'video.mp4';
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mediaPath = `media/${id}_${safeName}`;
    await github(mediaPath, { method: 'PUT', body: JSON.stringify({ message: `Add scheduled media ${id}`, content: encodeBytes(bytes), branch: state.branch }) });
    const post = {
      schema_version: 1,
      id,
      title: $('#post-title').value.trim(),
      description: $('#post-description').value.trim(),
      scheduled_at: localTime.toISOString(),
      created_at: new Date().toISOString(),
      media_path: mediaPath,
      file_name: safeName,
      mime_type: file.type || 'video/mp4',
      file_size: file.size,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      platforms: Object.fromEntries(platforms.map((platform) => [platform, { status: 'scheduled' }])),
    };
    await saveFile(`queue/posts/${id}.json`, JSON.stringify(post, null, 2), `Schedule ${post.title || id}`);
    renderQueue([...state.queue, post]);
    $('#post-form').reset();
    $('#file-title').innerHTML = 'Drop a video here, or <u>browse</u>';
    $('#file-hint').textContent = 'MP4 or MOV · up to 100 MB';
    $('#dropzone').classList.remove('has-file');
    delete $('#video-file').selectedFile;
    setMessage(message, 'Added to your queue. GitHub Actions will check it within 5 minutes.', true);
  } catch (error) { setMessage(message, `Could not schedule this post: ${error.message}`); }
  finally { button.disabled = false; button.querySelector('span').textContent = 'Add to queue'; }
}

async function cancelPost(id) {
  const postPath = `queue/posts/${id}.json`;
  try {
    const { post, sha } = await readPost(postPath);
    const pending = Object.values(post.platforms || {}).filter((result) => result.status === 'scheduled');
    if (!pending.length) throw new Error('Publishing has already started.');
    for (const [platform, result] of Object.entries(post.platforms)) if (result.status === 'scheduled') post.platforms[platform] = { ...result, status: 'cancelled' };
    post.cancelled_at = new Date().toISOString();
    await saveFile(postPath, JSON.stringify(post, null, 2), `Cancel ${post.title || id}`, sha);
    await refreshQueue();
    setMessage($('#form-message'), 'Scheduled destinations cancelled.', true);
  } catch (error) { setMessage($('#form-message'), `Could not cancel: ${error.message}`); }
}

$('#workspace-button').addEventListener('click', () => $('#workspace-dialog').showModal());
$('#connect-form').addEventListener('submit', connectWorkspace);
$('#post-form').addEventListener('submit', submitPost);
$('#refresh-button').addEventListener('click', refreshQueue);
$('#queue-list').addEventListener('click', (event) => { const id = event.target.closest('[data-cancel]')?.dataset.cancel; if (id) cancelPost(id); });
$('#help-button').addEventListener('click', () => { window.open('README.md', '_blank', 'noopener'); });
$('#video-file').addEventListener('change', (event) => selectedFile(event.target.files[0]));
$('#post-description').addEventListener('input', (event) => { $('#char-count').textContent = String(event.target.value.length); });
$('#dropzone').addEventListener('dragover', (event) => { event.preventDefault(); event.currentTarget.classList.add('dragover'); });
$('#dropzone').addEventListener('dragleave', (event) => event.currentTarget.classList.remove('dragover'));
$('#dropzone').addEventListener('drop', (event) => { event.preventDefault(); event.currentTarget.classList.remove('dragover'); selectedFile(event.dataTransfer.files[0]); });

loadConfig();
$('#repo-owner').value = state.owner;
$('#repo-name').value = state.repo;
if (state.owner && state.repo) $('#workspace-button').textContent = 'Reconnect workspace';
if (!state.token) window.setTimeout(() => $('#workspace-dialog').showModal(), 320);
