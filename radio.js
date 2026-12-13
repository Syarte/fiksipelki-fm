const get = (id) => document.getElementById(id);
const audio = get('audio');
const play = get('play');
const dialog = get('admin');
const empty = validate({ mode: 'offline', updatedAt: 0, startedAt: 0, selectedId: null, tracks: [] });
const repoPattern = /^[\w.-]+\/[\w.-]+$/;
const extensions = /\.(mp3|wav|ogg|opus|m4a|aac|flac)$/i;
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
let pendingSeek = null;
let updating = false;
let session = null;
let busy = false;
let pollGeneration = 0;
let speaking = false;
let newsShown = '';
let lastQueue = '';
let lastNewsList = '';
let currentCover = '';
let shownSoundCloud = '';
const soundPreview = new Audio();
class BranchAdvanced extends Error {}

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

function upcomingSongs(data, time, now) {
  if (data.mode === 'offline') return [];
  const slots = musicProgram(data);
  if (!slots.length) return [];
  const duration = programLength(data);
  const elapsed = Math.round(musicClock(data, time) * 1e6) / 1e6;
  if (data.mode === 'manual' && elapsed >= duration) return [];
  let remainder = elapsed % duration;
  const index = slots.findIndex(({ track }) => {
    if (remainder < track.seconds) return true;
    remainder -= track.seconds;
    return false;
  });
  const start = index + (now?.kind === 'song' ? 1 : 0);
  const next = slots.slice(start);
  if (data.mode === 'loop') next.push(...slots.slice(0, start));
  return next.filter(({ kind }) => kind === 'song').map(({ track }) => track);
}

function renderQueue(tracks) {
  const signature = JSON.stringify(tracks);
  if (signature === lastQueue) return;
  lastQueue = signature;
  const list = get('playlist');
  list.replaceChildren();
  if (!tracks.length) {
    list.append(element('li', 'empty', 'Следующие песни пока не запланированы.'));
    return;
  }
  tracks.forEach((track, index) => {
    const row = element('li', '', '');
    const art = coverInfo(track, 'song');
    const cover = element('span', 'cover cover--' + art.style, art.symbol);
    cover.setAttribute('aria-hidden', 'true');
    row.append(element('span', 'track-index', String(index + 1).padStart(2, '0')), cover,
      element('span', 'track-title', track.title),
      element('span', 'track-time', formatTime(track.seconds)));
    list.append(row);
  });
}

function coverInfo(track, kind) {
  if (track?.cover === 'blue' || track?.cover === 'violet') return { style: track.cover, symbol: '♫' };
  if (kind === 'song') return { style: 'music', symbol: '♪' };
  if (kind === 'news') return { style: 'station', symbol: 'Н' };
  return { style: 'station', symbol: 'FM' };
}

function renderCurrentCover(track, kind) {
  const art = coverInfo(track, kind);
  if (currentCover === art.style + art.symbol) return;
  currentCover = art.style + art.symbol;
  const cover = get('current-cover');
  cover.className = 'cover cover--' + art.style;
  cover.textContent = art.symbol;
}

function soundCloudPlaylist(value) {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/$/, '');
    if (url.protocol === 'https:' && ['soundcloud.com', 'www.soundcloud.com'].includes(url.host) &&
        !url.username && !url.password && /^\/[\w-]+\/sets\/[\w-]+$/.test(path)) {
      return 'https://soundcloud.com' + path;
    }
  } catch {
    // An unset or malformed playlist stays hidden.
  }
  return '';
}

function renderSoundCloud() {
  const playlist = soundCloudPlaylist(station.soundCloud);
  if (playlist === shownSoundCloud) return;
  shownSoundCloud = playlist;
  get('soundcloud').hidden = !playlist;
  get('soundcloud-menu').hidden = !playlist;
  const player = get('soundcloud-player');
  player.replaceChildren();
  if (!playlist) return;
  get('soundcloud-source').href = playlist;
  const widget = new URL('https://w.soundcloud.com/player/');
  widget.search = new URLSearchParams({ url: playlist, auto_play: 'false', show_artwork: 'true', visual: 'true' });
  const frame = document.createElement('iframe');
  frame.title = 'Плейлист SoundCloud';
  frame.loading = 'lazy';
  frame.src = widget.href;
  player.append(frame);
}

const newsTime = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit'
});
const newsDate = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: 'numeric', month: 'short'
});

function renderNewsList(time) {
  const items = station.news.filter((item) => item.at + item.seconds * 1000 > time).slice(0, 4);
  const timing = items.map((item) => item.at <= time ? 'В эфире' : '');
  const signature = JSON.stringify([items, timing]);
  if (signature === lastNewsList) return;
  lastNewsList = signature;
  const list = get('upcoming-news');
  list.replaceChildren();
  if (!items.length) {
    list.append(element('li', 'empty', 'Новые выпуски пока не запланированы.'));
    return;
  }
  for (const [index, item] of items.entries()) {
    const row = element('li', '', '');
    const stamp = element('time', 'news-time', newsTime.format(item.at));
    stamp.dateTime = new Date(item.at).toISOString();
    stamp.title = newsDate.format(item.at) + ' · ' + newsTime.format(item.at) + ' МСК';
    row.append(stamp, element('span', 'track-title', item.title));
    if (timing[index]) row.append(element('span', 'news-timing', timing[index]));
    list.append(row);
  }
}

function setPlayingUI() {
  const playing = listening && (!audio.paused || speaking);
  get('audio').closest('.console').classList.toggle('playing', playing);
  play.textContent = listening ? '■' : '▶︎';
  const label = listening ? 'Остановить звук' : 'Слушать эфир';
  play.setAttribute('aria-label', label);
  play.title = label;
  const hero = get('hero-play');
  hero.disabled = play.disabled;
  hero.textContent = listening ? '■   Остановить' : '▶︎   Слушать эфир';
  get('live').classList.toggle('playing', playing);
}

function stopVoice() {
  if (!speaking) return;
  speaking = false;
  window.speechSynthesis?.cancel();
}

function speakNews(news) {
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return false;
  const speech = new SpeechSynthesisUtterance(news.text || news.title);
  speech.lang = 'ru-RU';
  speech.volume = Number(get('volume').value) / 100;
  const voice = speechSynthesis.getVoices().find((item) => item.lang.toLowerCase().startsWith('ru'));
  if (voice) speech.voice = voice;
  speaking = true;
  speech.onend = speech.onerror = () => {
    speaking = false;
    setPlayingUI();
  };
  speechSynthesis.speak(speech);
  return true;
}

function seek(offset) {
  try {
    audio.currentTime = Math.min(offset, Math.max(0, audio.duration - 0.05));
  } catch {
    // A media file can become unavailable while the browser loads it.
  }
}

// Prefer the station's own host. Newly published files can appear on raw
// before the Pages deployment completes, so keep it as a second source.
function mediaUrls(path) {
  const local = new URL(path, location.href).href;
  return rawBase ? [local, new URL(path, rawBase).href] : [local];
}

let playbackAttempt = 0;
function playSource(urls, key, offset) {
  const attempt = ++playbackAttempt;
  const [url, ...other] = urls;
  pendingSeek = key;
  if (audio.src !== url || audio.error) audio.src = url;
  if (audio.readyState >= 1) {
    seek(offset);
    pendingSeek = null;
  }
  const current = () => listening && activeKey === key && attempt === playbackAttempt;
  function failed(error) {
    if (!current() || error?.name === 'AbortError') return;
    const now = onAir(station);
    if (now?.key !== key) return render();
    if (other.length && error?.name !== 'NotAllowedError') {
      playSource(other, key, now.offset);
      return;
    }
    listening = false;
    activeKey = '';
    setPlayingUI();
    get('listener-status').textContent = 'Звук не запустился. Нажми ▶︎, чтобы попробовать снова.';
    render();
  }
  audio.onerror = () => { if (audio.error) failed(audio.error); };
  audio.play().catch(failed);
  if (other.length) setTimeout(() => {
    if (current() && audio.readyState < 2) failed();
  }, 6000);
}

function render(force = false) {
  const time = Date.now();
  const now = onAir(station, time);
  const track = now?.track;
  const status = get('listener-status');
  get('hero-status').textContent = (now?.kind === 'bumper' ? 'FIKSIPELKI FM' : now?.news?.title || track?.title) || (ready ? 'Эфир выключен' : 'Подключение…');
  const labels = { bumper: 'Джингл', news: 'Новости в эфире', song: 'В эфире' };
  get('mode').textContent = !ready ? 'Подключение' : labels[now?.kind] || 'Эфир выключен';
  get('signal').classList.toggle('live', Boolean(track));
  get('current').textContent = (now?.kind === 'bumper' ? 'FIKSIPELKI FM' : now?.news?.title || track?.title) || 'FIKSIPELKI FM';
  renderCurrentCover(track, now?.kind);
  get('queue-mode').textContent = station.mode === 'loop' ? '↻ По кругу' : '';
  renderQueue(upcomingSongs(station, time, now));
  renderNewsList(time);
  renderSoundCloud();
  if (newsShown !== (now?.news?.id || '')) {
    newsShown = now?.news?.id || '';
    get('news-card').hidden = !newsShown;
    get('news-title').textContent = now?.news?.title || '';
    get('news-text').textContent = now?.news?.text || '';
  }
  play.disabled = !ready || (!track && !listening);
  get('progress').max = track?.seconds || 1;
  get('progress').value = now?.offset || 0;
  get('elapsed').textContent = formatTime(now?.offset);
  get('duration').textContent = formatTime(track?.seconds);
  if (!track || !listening) {
    if (activeKey) {
      audio.pause();
      stopVoice();
      activeKey = '';
      pendingSeek = null;
    }
    setPlayingUI();
    return;
  }

  const key = now.key;
  const textOnly = Boolean(now.news && !track.path && !track.sound);
  if (key !== activeKey || force) {
    stopVoice();
    activeKey = key;
    status.textContent = '';
    if (textOnly) {
      audio.pause();
      pendingSeek = null;
      if (!speakNews(now.news)) status.textContent = 'Текст новости доступен под плеером.';
      setPlayingUI();
      return;
    }

    const urls = track.sound ? [soundUrl(track.sound)] : mediaUrls(track.path);
    playSource(urls, key, now.offset);
  } else if (!textOnly && audio.readyState >= 1 && (audio.ended || Math.abs(audio.currentTime - now.offset) > 2)) {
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
    if (!response?.ok) {
      response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(7000) });
    }
    if (!response?.ok) throw new Error('Плейлист недоступен.');
    const next = validate(await response.json());
    if (generation !== pollGeneration || next.updatedAt < station.updatedAt) return;
    ready = true;
    if (JSON.stringify(next) !== JSON.stringify(station)) station = next;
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
get('hero-play').addEventListener('click', () => play.click());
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
    cache: 'no-store',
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
    if (response.status === 403 && result.message?.includes('Resource not accessible')) {
      throw new Error('GitHub 403. Проверь, что у токена выбран этот репозиторий и разрешено Contents → Read and write. Затем заново подключись к студии.');
    }
    if (method === 'PATCH' && path === '/git/refs/heads/main' &&
        /not a fast.?forward/i.test(result.message || '')) {
      throw new BranchAdvanced('Ветка GitHub обновилась во время сохранения.');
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
  const scheduled = session.state.news.filter((item) => item.at + item.seconds * 1000 > Date.now());
  const next = scheduled[0];
  get('news-schedule').textContent = next
    ? 'Ближайший выпуск · ' + newsTime.format(next.at) + ' МСК' + ' · ' + next.title +
      (scheduled.length > 1 ? ' · в очереди ' + scheduled.length : '')
    : '';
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
  const uploadedTracks = [];
  for (const { track, file } of uploads) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const blob = await github(connection, '/git/blobs', 'POST', { content: base64(bytes), encoding: 'base64' });
    uploadedTracks.push({ path: track.path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const commitRef = await github(connection, '/git/ref/heads/main');
    const head = commitRef.object.sha;
    const [parent, current] = await Promise.all([
      github(connection, '/git/commits/' + head), readStation(connection, head)
    ]);
    const next = { ...change(current), updatedAt: Math.max(Date.now(), current.updatedAt + 1) };
    const tree = [...uploadedTracks, {
      path: 'station.json', mode: '100644', type: 'blob', content: JSON.stringify(next, null, 2) + '\n'
    }];
    const savedTree = await github(connection, '/git/trees', 'POST', { base_tree: parent.tree.sha, tree });
    const commit = await github(connection, '/git/commits', 'POST', {
      message: uploads.length ? 'Add tracks to FIKSIPELKI FM' : 'Update FIKSIPELKI FM broadcast',
      tree: savedTree.sha,
      parents: [head]
    });
    try {
      await github(connection, '/git/refs/heads/main', 'PATCH', { sha: commit.sha, force: false });
    } catch (error) {
      if (error instanceof BranchAdvanced) continue;
      throw error;
    }
    applyPublishedState(connection, next);
    return;
  }
  throw new Error('Эфир несколько раз изменился во время сохранения. Нажми кнопку ещё раз.');
}

function applyPublishedState(connection, next) {
  connection.state = next;
  if (rawBase && connection.repo.toLowerCase() === pagesRepo.toLowerCase()) {
    pollGeneration++;
    station = next;
    ready = true;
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

async function prepareClip(file) {
  const extension = file.name.match(extensions)?.[0].toLowerCase();
  if (!extension || !file.size || file.size > 15 * 1024 * 1024) {
    throw new Error('Нужен аудиофайл до 15 МБ. Лучше всего MP3.');
  }
  const id = crypto.randomUUID();
  const track = { id, title: file.name.slice(0, -extension.length), path: 'tracks/' + id + extension,
    seconds: await durationOf(file) };
  return { file, track };
}

function refreshMusicPhase(state, next, time = Date.now()) {
  const length = programLength(state);
  if (state.mode !== 'loop' || !length) return next;
  const offset = musicClock(state, time) % length;
  const before = musicProgram(state);
  const after = musicProgram(next);
  let previous = 0;
  let current = 0;
  for (const [index, slot] of before.entries()) {
    if (offset < previous + slot.track.seconds) {
      const progress = (offset - previous) / slot.track.seconds;
      return alignNews({ ...next, startedAt: time, phase: current + progress * after[index].track.seconds,
        news: next.news.filter((item) => item.at + item.seconds * 1000 > time) }, time);
    }
    previous += slot.track.seconds;
    current += after[index].track.seconds;
  }
  return next;
}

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
    get('cloud-url').value = soundCloudPlaylist(candidate.state.soundCloud);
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

function addSongs(uploads) {
  return publish(state => refreshMusicPhase(state, {
    ...state, tracks: [...state.tracks, ...uploads.map(({ track }) => track)]
  }), uploads);
}

function parseLinks(text) {
  const values = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!values.length || values.length > 10) throw new Error('Вставь от 1 до 10 ссылок.');
  const links = values.map((value, i) => {
    let url;
    try { url = new URL(value); } catch {}
    if (!url || url.protocol !== 'https:' || url.username || url.password)
      throw new Error('Строка ' + (i + 1) + '. Нужна ссылка HTTPS без логина и пароля.');
    url.hash = '';
    return url.href;
  });
  return [...new Set(links)];
}

async function importAudio(href, index) {
  const limit = 15 * 1024 * 1024;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  let file;
  try {
    let response;
    try {
      response = await fetch(href, { credentials: 'omit', referrerPolicy: 'no-referrer',
        signal: controller.signal, mode: 'cors' });
    } catch {
      throw new Error('Нет доступа к файлу. Проверь ссылку и разрешение CORS на сервере.');
    }
    if (!response.ok || !response.body) throw new Error('Файл недоступен. HTTP ' + response.status);
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const types = { 'audio/mpeg':'mp3', 'audio/mp3':'mp3', 'audio/wav':'wav', 'audio/x-wav':'wav',
      'audio/ogg':'ogg', 'application/ogg':'ogg', 'audio/opus':'opus', 'audio/mp4':'m4a',
      'audio/x-m4a':'m4a', 'audio/aac':'aac', 'audio/flac':'flac', 'audio/x-flac':'flac' };
    let name = new URL(href).pathname.split('/').pop();
    try { name = decodeURIComponent(name); } catch {}
    name = name.replace(/[\\/\x00-\x1f?#]/g, ' ').trim();
    const ext = name.match(extensions)?.[0] || (types[type] && '.' + types[type]);
    if (!ext || (type && !types[type] && !type.startsWith('audio/') && type !== 'application/octet-stream'))
      throw new Error('Нужна прямая ссылка на аудиофайл. Страницы музыкальных сервисов не подходят.');
    const title = name.replace(extensions, '').slice(0, 120).trim() || 'Трек ' + index;
    const tooBig = () => new Error('Размер трека превышает 15 МБ.');
    if (Number(response.headers.get('content-length')) > limit) throw tooBig();
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw tooBig();
      parts.push(value);
    }
    if (!size) throw new Error('Файл пуст.');
    file = new File(parts, title + ext, { type: type.startsWith('audio/') ? type : '' });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return prepareClip(file);
}

get('link-form').addEventListener('submit', event => {
  event.preventDefault();
  void runAdmin(async status => {
    const input = get('track-links');
    const report = get('link-status');
    const original = input.value;
    report.textContent = '';
    try {
      const links = parseLinks(original);
      const uploads = [];
      for (const [i, href] of links.entries()) {
        report.textContent = 'Проверяем трек ' + (i + 1) + ' из ' + links.length + '…';
        try { uploads.push(await importAudio(href, i + 1)); }
        catch (error) { throw new Error('Трек ' + (i + 1) + '. ' + error.message); }
      }
      report.textContent = 'Сохраняем музыку в плейлисте…';
      await addSongs(uploads);
      if (input.value === original) input.value = '';
      report.textContent = 'Добавлено треков — ' + uploads.length + '.';
      status.textContent = publishedMessage;
    } catch (error) {
      report.textContent = error.message;
      throw error;
    }
  });
});

get('upload').addEventListener('submit', (event) => {
  event.preventDefault();
  void runAdmin(async (status) => {
    const input = get('tracks');
    const files = Array.from(input.files);
    if (!files.length || files.length > 10) throw new Error('Выбери от 1 до 10 треков.');
    const uploads = [];
    for (const file of files) {
      uploads.push(await prepareClip(file));
    }
    status.textContent = 'Загружаем треки в GitHub…';
    await addSongs(uploads);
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
      const time = Date.now();
      const news = mode === 'offline' ? [] : state.news.filter((item) => item.at + item.seconds * 1000 > time);
      return alignNews({ ...state, startedAt: time, selectedId, mode, phase: 0, news }, time);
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

get('news-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const random = event.submitter?.value === 'random';
  void runAdmin(async (status) => {
    const title = get('news-headline').value.trim();
    const text = get('news-copy').value.trim();
    const file = get('news-file').files[0];
    if (!title || !(text || file)) throw new Error('Добавь заголовок и текст или аудиозапись новости.');
    const upload = file ? await prepareClip(file) : null;
    const readSeconds = Math.max(12, Math.ceil(text.length / 9) + 4);
    const storySeconds = upload ? upload.track.seconds : readSeconds;
    const delay = random ? 45 + Math.floor(Math.random() * 76) : 18;
    let scheduled;
    await publish((state) => {
      const lead = state.newsJingle || null;
      const seconds = (lead || themeSounds.news).seconds + storySeconds;
      if (seconds > 180) throw new Error('Выпуск вместе с джинглом должен быть не длиннее трёх минут.');
      const { at, replaceBumper } = newsBoundary(state, Date.now() + delay * 1000);
      scheduled = { id: crypto.randomUUID(), title, text, at, replaceBumper, seconds, lead, clip: upload?.track || null };
      return { ...state, news: [...state.news, scheduled].sort((a, b) => a.at - b.at) };
    }, upload ? [upload] : []);
    event.target.reset();
    status.textContent = 'Новость запланирована на ' + newsTime.format(scheduled.at) + ' МСК.';
  });
});

function changeSound(state, kind, track) {
  const next = { ...state, [kind]: track };
  return kind === 'bumper' ? refreshMusicPhase(state, next) : next;
}

get('sound-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void runAdmin(async (status) => {
    const kind = get('sound-type').value;
    const file = get('sound-file').files[0];
    if (!file) throw new Error('Выбери аудиофайл для загрузки.');
    const upload = await prepareClip(file);
    if (upload.track.seconds > 30) throw new Error('Джингл должен быть до 30 секунд.');
    await publish((state) => changeSound(state, kind, upload.track), [upload]);
    get('sound-file').value = '';
    status.textContent = publishedMessage;
  });
});

get('sound-default').addEventListener('click', () => {
  void runAdmin(async (status) => {
    const kind = get('sound-type').value;
    await publish((state) => changeSound(state, kind, null));
    status.textContent = 'Встроенный звук восстановлен.';
  });
});

get('sound-preview').addEventListener('click', () => {
  if (!session) return;
  const kind = get('sound-type').value;
  const custom = session.state[kind];
  soundPreview.src = custom ? mediaUrls(custom.path)[0] : soundUrl(kind === 'bumper' ? 'bumper' : 'news');
  soundPreview.volume = Number(get('volume').value) / 100;
  soundPreview.play().catch(() => { get('admin-status').textContent = 'Не удалось воспроизвести звук.'; });
});
get('cloud-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void runAdmin(async (status) => {
    const playlist = soundCloudPlaylist(get('cloud-url').value.trim());
    if (!playlist) throw new Error('Нужна полная ссылка вида https://soundcloud.com/имя/sets/плейлист.');
    await publish((state) => ({ ...state, soundCloud: playlist }));
    status.textContent = 'Плейлист SoundCloud добавлен.';
  });
});
dialog.addEventListener('close', () => soundPreview.pause());
dialog.dataset.ready = 'true';
get('connect-submit').disabled = false;

render();
void refresh();
setInterval(() => void refresh(), 15000);
setInterval(() => render(), 500);
