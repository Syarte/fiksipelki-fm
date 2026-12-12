const get = (id) => document.getElementById(id);
const audio = get('audio');
const play = get('play');
const dialog = get('admin');
const empty = { mode: 'offline', updatedAt: 0, startedAt: 0, selectedId: null, tracks: [] };
const repoPattern = /^[\w.-]+\/[\w.-]+$/;
const extensions = /\.(mp3|wav|ogg|opus|m4a|aac|flac)$/i;
const trackPath = /^tracks\/[a-f0-9-]{36}\.(mp3|wav|ogg|opus|m4a|aac|flac)$/;
const pagesRepo = location.hostname.endsWith('.github.io')
  ? location.hostname.replace(/\.github\.io$/, '') + '/' +
    (location.pathname.split('/')[1]?.replace(/^index\.html$/, '') || location.hostname)
  : '';
const rawBase = pagesRepo && repoPattern.test(pagesRepo)
  ? 'https://raw.githubusercontent.com/' + pagesRepo + '/main/'
  : '';
const endpoint = './station.json';
const codec = new TextEncoder();
let station = empty;
let ready = false;
let listening = false;
let activeKey = '';
let renderedTrack = '';
let pendingSeek = null;
let updating = false;
let session = null;
let busy = false;
let pollGeneration = 0;

function validate(value) {
  if (!value || !['offline', 'loop', 'manual'].includes(value.mode) ||
      !Number.isFinite(value.updatedAt) ||
      !Number.isFinite(value.startedAt) || !Array.isArray(value.tracks) ||
      value.tracks.some((track) => !track || typeof track.id !== 'string' ||
        typeof track.title !== 'string' || !trackPath.test(track.path) ||
        !Number.isFinite(track.seconds) || track.seconds <= 0)) {
    throw new Error('Файл эфира имеет неверный формат.');
  }
  return value;
}

function onAir(data, time = Date.now()) {
  const { tracks, mode, selectedId, startedAt } = data;
  if (!tracks.length || mode === 'offline' || time < startedAt) return null;
  const elapsed = (time - startedAt) / 1000;
  if (mode === 'manual') {
    const track = tracks.find((item) => item.id === selectedId);
    return track && elapsed < track.seconds ? { track, offset: elapsed } : null;
  }
  const total = tracks.reduce((sum, track) => sum + track.seconds, 0);
  let offset = elapsed % total;
  for (const track of tracks) {
    if (offset < track.seconds) return { track, offset };
    offset -= track.seconds;
  }
  return { track: tracks[0], offset: 0 };
}

function formatTime(seconds) {
  const amount = Number.isFinite(seconds) ? Math.floor(seconds) : 0;
  return Math.floor(amount / 60) + ':' + String(amount % 60).padStart(2, '0');
}

function element(tag, className, value) {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = value;
  return item;
}

function renderQueue() {
  const list = get('playlist');
  list.replaceChildren();
  if (!station.tracks.length) {
    list.append(element('li', 'empty', 'Здесь появятся треки, которые загрузит DJ.'));
    return;
  }
  station.tracks.forEach((track, index) => {
    const row = element('li', '', '');
    row.dataset.track = track.id;
    row.append(element('span', 'track-index', String(index + 1).padStart(2, '0')),
      element('span', 'track-title', track.title),
      element('span', 'track-time', formatTime(track.seconds)));
    list.append(row);
  });
}

function setPlayingUI() {
  const playing = listening && !audio.paused;
  get('audio').closest('.console').classList.toggle('playing', playing);
  play.textContent = listening ? 'Ⅱ' : '▶';
  play.setAttribute('aria-label', listening ? 'Выключить звук эфира' : 'Слушать эфир');
}

function seek(offset) {
  try {
    audio.currentTime = Math.min(offset, Math.max(0, audio.duration - 0.05));
  } catch {
    // A media file can become unavailable while the browser loads it.
  }
}

function render(force = false) {
  const now = onAir(station);
  const track = now?.track;
  const status = get('listener-status');
  get('mode').textContent = !ready ? 'Подключение' : track ? 'В эфире' : 'Эфир выключен';
  get('signal').classList.toggle('live', Boolean(track));
  get('current').textContent = track?.title || 'FIKSIPELKI FM';
  get('queue-mode').textContent = station.mode === 'loop' ? '↻ По кругу' : track ? 'Выбор DJ' : 'Эфир закрыт';
  play.disabled = !ready || (!track && !listening);
  get('progress').max = track?.seconds || 1;
  get('progress').value = now?.offset || 0;
  get('elapsed').textContent = formatTime(now?.offset);
  get('duration').textContent = formatTime(track?.seconds);
  if (renderedTrack !== (track?.id || '') || force) {
    renderedTrack = track?.id || '';
    for (const row of get('playlist').children) {
      row.classList.toggle('active', Boolean(track && row.dataset.track === track.id));
    }
  }

  if (!track || !listening) {
    if (activeKey) {
      audio.pause();
      activeKey = '';
      pendingSeek = null;
    }
    setPlayingUI();
    return;
  }

  const key = track.id + ':' + station.startedAt;
  if (key !== activeKey || force) {
    const url = new URL(track.path, rawBase || location.href).href;
    activeKey = key;
    pendingSeek = key;
    status.textContent = '';
    if (audio.src !== url) audio.src = url;
    if (audio.readyState >= 1) {
      seek(now.offset);
      pendingSeek = null;
    }
    audio.play().catch((error) => {
      if (error.name === 'AbortError' || activeKey !== key || !listening) return;
      listening = false;
      activeKey = '';
      setPlayingUI();
      status.textContent = 'Звук не запустился. Нажми ▶, чтобы попробовать снова.';
      render();
    });
  } else if (audio.readyState >= 1 && (audio.ended || Math.abs(audio.currentTime - now.offset) > 2)) {
    seek(now.offset);
    if (audio.paused) audio.play().catch(() => {});
  }
  setPlayingUI();
}

async function refresh() {
  if (updating) return;
  updating = true;
  const generation = pollGeneration;
  try {
    const remote = rawBase && rawBase + 'station.json?t=' + Math.floor(Date.now() / 15000);
    let response;
    if (remote) response = await fetch(remote, { cache: 'no-store', signal: AbortSignal.timeout(7000) }).catch(() => null);
    if (!remote || (!response?.ok && !ready)) {
      response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(7000) });
    }
    if (!response?.ok) throw new Error('Плейлист недоступен.');
    const next = validate(await response.json());
    if (generation !== pollGeneration || next.updatedAt < station.updatedAt) return;
    ready = true;
    if (JSON.stringify(next) !== JSON.stringify(station)) {
      station = next;
      renderQueue();
    }
    if (!listening) get('listener-status').textContent = '';
  } catch {
    if (!ready) get('listener-status').textContent = 'Не удалось загрузить эфир. Повторяем подключение.';
  } finally {
    updating = false;
    render();
  }
}

audio.addEventListener('loadedmetadata', () => {
  const now = onAir(station);
  if (pendingSeek === activeKey && now && listening) seek(now.offset);
  pendingSeek = null;
});
audio.addEventListener('playing', setPlayingUI);
audio.addEventListener('pause', setPlayingUI);
audio.addEventListener('ended', () => render());
play.addEventListener('click', () => {
  listening = !listening;
  if (!listening) get('listener-status').textContent = '';
  render(true);
});
audio.volume = 0.75;
get('volume').addEventListener('input', (event) => { audio.volume = event.target.value / 100; });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    render();
    void refresh();
  }
});

async function github(connection, path, method = 'GET', body) {
  const response = await fetch('https://api.github.com/repos/' + connection.repo + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + connection.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json'
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90000)
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 409 || response.status === 422) {
      throw new Error('GitHub не сохранил изменение. Обнови студию и попробуй ещё раз. ' + (result.message || ''));
    }
    throw new Error('GitHub ' + response.status + '. ' + (result.message || 'Запрос отклонён.'));
  }
  return result;
}

function base64(bytes) {
  let binary = '';
  for (let from = 0; from < bytes.length; from += 16384) {
    binary += String.fromCharCode(...bytes.subarray(from, from + 16384));
  }
  return btoa(binary);
}

async function readStation(connection, ref = 'main') {
  const file = await github(connection, '/contents/station.json?ref=' + encodeURIComponent(ref));
  const bytes = Uint8Array.from(atob(file.content), (char) => char.charCodeAt(0));
  return validate(JSON.parse(new TextDecoder().decode(bytes)));
}

function drawAdmin() {
  get('connect').hidden = Boolean(session);
  get('controls').hidden = !session;
  const list = get('admin-list');
  list.replaceChildren();
  if (!session) return;
  for (const track of session.state.tracks) {
    const row = element('li', '', '');
    const button = element('button', '', 'В эфир');
    button.type = 'button';
    button.dataset.id = track.id;
    row.append(element('span', 'track-title', track.title),
      element('span', 'track-time', formatTime(track.seconds)), button);
    list.append(row);
  }
  get('loop').disabled = !session.state.tracks.length;
}

async function runAdmin(action) {
  if (busy) return;
  busy = true;
  const status = get('admin-status');
  status.textContent = 'Связываемся с GitHub…';
  dialog.setAttribute('aria-busy', 'true');
  try {
    await action(status);
  } catch (error) {
    status.textContent = error.message || 'Действие не выполнено.';
  } finally {
    busy = false;
    dialog.removeAttribute('aria-busy');
    drawAdmin();
  }
}

async function publish(change, uploads = []) {
  const connection = session;
  const commitRef = await github(connection, '/git/ref/heads/main');
  const head = commitRef.object.sha;
  const [parent, current] = await Promise.all([
    github(connection, '/git/commits/' + head), readStation(connection, head)
  ]);
  const tree = [];
  for (const { track, file } of uploads) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const blob = await github(connection, '/git/blobs', 'POST', { content: base64(bytes), encoding: 'base64' });
    tree.push({ path: track.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const next = { ...change(current), updatedAt: Math.max(Date.now(), current.updatedAt + 1) };
  tree.push({ path: 'station.json', mode: '100644', type: 'blob', content: JSON.stringify(next, null, 2) + '\n' });
  const savedTree = await github(connection, '/git/trees', 'POST', { base_tree: parent.tree.sha, tree });
  const commit = await github(connection, '/git/commits', 'POST', {
    message: uploads.length ? 'Add tracks to FIKSIPELKI FM' : 'Update FIKSIPELKI FM broadcast',
    tree: savedTree.sha,
    parents: [head]
  });
  await github(connection, '/git/refs/heads/main', 'PATCH', { sha: commit.sha, force: false });
  connection.state = next;
  if (rawBase && connection.repo.toLowerCase() === pagesRepo.toLowerCase()) {
    pollGeneration++;
    station = next;
    ready = true;
    renderQueue();
    render();
  }
}

function durationOf(file) {
  return new Promise((resolve, reject) => {
    const probe = document.createElement('audio');
    const url = URL.createObjectURL(file);
    const finish = (seconds) => {
      clearTimeout(timeout);
      probe.onloadedmetadata = null;
      probe.onerror = null;
      probe.removeAttribute('src');
      URL.revokeObjectURL(url);
      if (Number.isFinite(seconds) && seconds > 0) resolve(seconds);
      else reject(new Error('Не удалось прочитать «' + file.name + '». Попробуй MP3.'));
    };
    const timeout = setTimeout(() => finish(0), 15000);
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => finish(probe.duration);
    probe.onerror = () => finish(0);
    probe.src = url;
  });
}

get('open-admin').addEventListener('click', () => {
  get('repository').value ||= pagesRepo;
  dialog.showModal();
});
get('close-admin').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => { get('token').value = ''; });
get('connect').addEventListener('submit', (event) => {
  event.preventDefault();
  void runAdmin(async (status) => {
    const repo = get('repository').value.trim();
    if (!repoPattern.test(repo) || repo.split('/').some((part) => /^\.{1,2}$/.test(part))) {
      throw new Error('Введи имя в формате владелец/репозиторий.');
    }
    const candidate = { repo, token: get('token').value.trim() };
    get('token').value = '';
    candidate.state = await readStation(candidate);
    session = candidate;
    status.textContent = 'Подключено к ' + repo + '.';
  });
});
get('logout').addEventListener('click', () => {
  if (busy) return;
  session = null;
  get('admin-status').textContent = '';
  drawAdmin();
});

const publishedMessage = 'Изменение сохранено. У слушателей эфир обновится автоматически.';

get('upload').addEventListener('submit', (event) => {
  event.preventDefault();
  void runAdmin(async (status) => {
    const input = get('tracks');
    const files = Array.from(input.files);
    if (!files.length || files.length > 10) throw new Error('Выбери от 1 до 10 треков.');
    const uploads = [];
    for (const file of files) {
      const extension = file.name.match(extensions)?.[0].toLowerCase();
      if (!extension || !file.size || file.size > 15 * 1024 * 1024) {
        throw new Error('Нужен аудиофайл до 15 МБ. Лучше всего MP3.');
      }
      const id = crypto.randomUUID();
      uploads.push({ file, track: { id, title: file.name.slice(0, -extension.length),
        path: 'tracks/' + id + extension, seconds: await durationOf(file) } });
    }
    status.textContent = 'Загружаем треки в GitHub…';
    await publish((state) => {
      const now = onAir(state);
      let { startedAt } = state;
      if (state.mode === 'loop' && now) {
        let offset = now.offset;
        for (const track of state.tracks) {
          if (track.id === now.track.id) break;
          offset += track.seconds;
        }
        startedAt = Math.round(Date.now() - offset * 1000);
      }
      return { ...state, startedAt, tracks: [...state.tracks, ...uploads.map(({ track }) => track)] };
    }, uploads);
    input.value = '';
    status.textContent = publishedMessage;
  });
});

function changeMode(mode, selectedId = null) {
  void runAdmin(async (status) => {
    await publish((state) => {
      if (mode === 'loop' && !state.tracks.length) throw new Error('Сначала загрузи хотя бы один трек.');
      if (mode === 'manual' && !state.tracks.some(({ id }) => id === selectedId)) {
        throw new Error('Этого трека больше нет в плейлисте.');
      }
      return { ...state, startedAt: Date.now(), selectedId, mode };
    });
    status.textContent = publishedMessage;
  });
}

get('loop').addEventListener('click', () => changeMode('loop'));
get('offline').addEventListener('click', () => changeMode('offline'));
get('admin-list').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-id]');
  if (button) changeMode('manual', button.dataset.id);
});

renderQueue();
void refresh();
setInterval(() => void refresh(), 15000);
setInterval(() => render(), 500);
