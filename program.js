'use strict';

const themeSounds = {
  bumper: {
    seconds: 1.65, title: 'Джингл FIKSIPELKI FM',
    notes: [67, 74, 79, 74, 67, 79], beat: 0.24
  },
  news: {
    seconds: 2.4, title: 'Новости FIKSIPELKI FM',
    notes: [60, 67, 72, 67, 60, 69, 74, 72], beat: 0.265
  }
};

const soundUrls = new Map();
const trackPath = /^tracks\/[a-f0-9-]{36}\.(mp3|wav|ogg|opus|m4a|aac|flac)$/;

function validTrack(track) {
  return track && typeof track.id === 'string' && typeof track.title === 'string' &&
    trackPath.test(track.path) && Number.isFinite(track.seconds) && track.seconds > 0;
}

function validate(value) {
  if (!value || !['offline', 'loop', 'manual'].includes(value.mode) ||
      !Number.isFinite(value.updatedAt) || !Number.isFinite(value.startedAt) ||
      !Array.isArray(value.tracks) || value.tracks.some((track) => !validTrack(track)) ||
      (value.phase !== undefined && (!Number.isFinite(value.phase) || value.phase < 0)) ||
      ['intro', 'bumper', 'newsJingle'].some((key) => value[key] != null && !validTrack(value[key])) ||
      (value.news !== undefined && (!Array.isArray(value.news) || value.news.some((item) =>
        !item || typeof item.id !== 'string' || typeof item.title !== 'string' ||
        typeof item.text !== 'string' || !Number.isFinite(item.at) ||
        !Number.isFinite(item.seconds) || item.seconds <= 0 ||
        (item.lead != null && !validTrack(item.lead)) ||
        (item.clip !== null && !validTrack(item.clip)))))) {
    throw new Error('Файл эфира имеет неверный формат.');
  }
  return { ...value, phase: value.phase ?? 0, news: [...(value.news ?? [])].sort((a, b) => a.at - b.at) };
}

function jingle(kind, custom) {
  const segment = custom || { ...themeSounds[kind], id: kind, sound: kind };
  return { track: segment, kind };
}

function musicClock(data, time) {
  let elapsed = (time - data.startedAt) / 1000;
  for (const item of data.news || []) {
    const from = Math.max(data.startedAt, item.at);
    const to = Math.min(time, item.at + item.seconds * 1000);
    // Advance past the replaced bumper once, even for consecutive bulletins.
    if (item.replaceBumper && item.at > data.startedAt && item.at <= time && data.mode === 'loop') {
      elapsed += (data.bumper || themeSounds.bumper).seconds;
    }
    elapsed -= Math.max(0, to - from) / 1000;
  }
  return Math.max(0, elapsed) + (data.phase || 0);
}

function musicProgram(data) {
  if (data.mode === 'offline') return [];
  const tracks = data.mode === 'manual'
    ? data.tracks.filter((track) => track.id === data.selectedId) : data.tracks;
  if (!tracks.length) return [];
  const songs = tracks.map(track => ({ kind: 'song', track }));
  if (data.mode !== 'loop') return songs;
  const bumper = jingle('bumper', data.bumper);
  return songs.flatMap(song => [song, bumper]);
}

// Reserve the end of a complete song, leaving time for listeners to poll.
// Further bulletins can follow an existing bulletin without a music fragment.
function newsBoundary(state, earliest) {
  const last = state.news.at(-1);
  if (last && last.at + last.seconds * 1000 >= earliest)
    return { at: last.at + last.seconds * 1000, replaceBumper: false };
  const slot = onAir(state, earliest);
  if (!slot) return { at: earliest, replaceBumper: false };
  let remaining = slot.track.seconds - slot.offset;
  if (slot.kind === 'bumper') {
    if (slot.offset < 0.00001) remaining = 0;
    else {
      // The bumper has already started. Let its following song finish too.
      const following = onAir(state, earliest + remaining * 1000 + 0.1);
      remaining += following.track.seconds;
    }
  }
  return { at: earliest + remaining * 1000, replaceBumper: state.mode === 'loop' };
}

function alignNews(state, time) {
  const next = { ...state, news: state.news.filter(n => n.at <= time) };
  for (const n of state.news.filter(n => n.at > time)) {
    next.news.push({ ...n, ...newsBoundary(next, n.at) });
  }
  return next;
}

function programLength(data) {
  return musicProgram(data).reduce((sum, item) => sum + item.track.seconds, 0);
}

function onAir(data, time = Date.now()) {
  const item = (data.news || []).find((news) => news.at <= time && time < news.at + news.seconds * 1000);
  if (item) {
    const offset = (time - item.at) / 1000;
    const lead = jingle('news', item.lead);
    if (offset < lead.track.seconds) {
      return { ...lead, offset, key: item.id + ':lead', news: item };
    }
    return {
      kind: 'news', track: item.clip || { id: item.id, title: item.title, seconds: item.seconds - lead.track.seconds },
      offset: offset - lead.track.seconds, key: item.id + ':story', news: item
    };
  }

  const list = musicProgram(data);
  if (!list.length || time < data.startedAt) return null;
  const elapsed = Math.round(musicClock(data, time) * 1e6) / 1e6;
  const total = list.reduce((sum, slot) => sum + slot.track.seconds, 0);
  if (data.mode === 'manual' && elapsed >= total) return null;
  const cycle = Math.floor(elapsed / total);
  let offset = elapsed % total;
  for (const [index, slot] of list.entries()) {
    if (offset + 1e-6 < slot.track.seconds) {
      return { ...slot, offset, key: [data.startedAt, cycle, index, slot.track.id].join(':') };
    }
    offset = Math.max(0, offset - slot.track.seconds);
  }
  return { ...list[0], offset: 0, key: [data.startedAt, cycle + 1, 0, list[0].track.id].join(':') };
}

function soundUrl(kind) {
  if (soundUrls.has(kind)) return soundUrls.get(kind);
  const { seconds, notes, beat } = themeSounds[kind];
  const rate = 22050;
  const frames = Math.round(seconds * rate);
  const bytes = new ArrayBuffer(44 + frames * 2);
  const out = new DataView(bytes);
  const word = (offset, text) => [...text].forEach((letter, index) => out.setUint8(offset + index, letter.charCodeAt(0)));
  word(0, 'RIFF');
  out.setUint32(4, bytes.byteLength - 8, true);
  word(8, 'WAVE');
  word(12, 'fmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint32(28, rate * 2, true);
  out.setUint16(32, 2, true);
  out.setUint16(34, 16, true);
  word(36, 'data');
  out.setUint32(40, frames * 2, true);

  for (let frame = 0; frame < frames; frame++) {
    const time = frame / rate;
    const index = Math.floor(time / beat);
    const tick = time % beat;
    const note = notes[index];
    if (note === undefined) break;
    const fade = Math.min(tick / 0.016, Math.max(0, (beat - tick) / 0.045), 1);
    const hz = 440 * 2 ** ((note - 69) / 12);
    const pitch = 2 * Math.PI * hz * tick;
    const lead = fade * (0.18 * Math.sin(pitch) + 0.044 * Math.sin(2 * pitch) + 0.033 * Math.sin(3 * pitch));
    const bass = fade * 0.10 * Math.sin(pitch / 4);
    const kick = index % 2 === 0 ? 0.24 * Math.sin(2 * Math.PI * (48 * tick + 2.2 * (1 - Math.exp(-34 * tick)))) *
      Math.exp(-24 * tick) : 0;
    out.setInt16(44 + frame * 2, Math.round(32767 * (lead + bass + kick)), true);
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  soundUrls.set(kind, url);
  return url;
}

