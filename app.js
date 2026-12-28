const $ = (id) => document.getElementById(id);
const video = $('video');
const fullCrop = () => ({ x: 0, y: 0, w: 1, h: 1 });
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const clock = (seconds) => {
  const centiseconds = Math.floor(Math.max(0, seconds) * 100);
  return Math.floor(centiseconds / 6000) + ':' +
    (centiseconds % 6000 / 100).toFixed(2).padStart(5, '0');
};
const status = (message) => { $('status').textContent = message; };
let state;
let objectUrl;
let preparedFile;
for (const type of ['selectstart', 'contextmenu', 'dragstart']) {
  document.querySelector('main').addEventListener(type, event => event.preventDefault());
}
let cropping = false;
let requestedTime;
let playbackTick;
let exportBusy = false;
let activeConversion;
let seekTick;
let pendingSeek;
let timelineInput;
let libraryDb;
let mediaModule;

function media() {
  mediaModule ??= import('./mediabunny.mjs')
    .catch((error) => { mediaModule = undefined; throw error; });
  return mediaModule;
}

function database() {
  libraryDb ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('motion-loop', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('videos', { keyPath: 'id' });
      request.result.createObjectStore('moves', { keyPath: 'id' });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { libraryDb = undefined; };
      db.onversionchange = () => { db.close(); libraryDb = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => { libraryDb = undefined; throw error; });
  return libraryDb;
}

async function read(store, key) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const table = db.transaction(store).objectStore(store);
    const request = key === undefined ? table.getAll() : table.get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function clearExport() {
  if (activeConversion) {
    activeConversion.cancel().catch(error => console.warn('Cancel:', error));
    activeConversion = undefined;
  }
  preparedFile = undefined;
  if ($('export').textContent !== '写真に保存') $('export').textContent = '写真に保存';
  if ($('status').textContent) status('');
}

function openVideo(file, move) {
  video.pause();
  cancelAnimationFrame(seekTick);
  seekTick = undefined;
  pendingSeek = undefined;
  timelineInput?.dispose();
  timelineInput = undefined;
  clearExport();
  $('frames').replaceChildren();
  $('editor').hidden = true;
  $('choose').disabled = true;
  status('Opening video…');
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(file);
  const current = { file, sourceId: move?.sourceId, id: move?.id, name: move?.name,
    start: move?.start ?? 0, end: move?.end,
    crop: move?.crop ?? fullCrop(), rate: move?.rate ?? 1, cropInitialized: Boolean(move) };
  state = current;
  cropping = false;
  requestedTime = undefined;
  video.onloadedmetadata = () => {
    if (!Number.isFinite(video.duration) || !video.videoWidth || video.duration <= 0) {
      video.onerror();
      return;
    }
    current.start = clamp(current.start, 0, Math.max(0, video.duration - .001));
    current.end = clamp(current.end ?? video.duration, current.start + Math.min(.001, video.duration), video.duration);
    $('editor').hidden = false;
    $('choose').disabled = false;
    status('');
    setRate(current.rate);
    updateMode();
    layout();
    seek(current.start);
    prepareTimeline(current);
  };
  video.onerror = () => {
    $('editor').hidden = true;
    $('choose').disabled = false;
    status('Could not open this video. Choose a video your browser can play.');
  };
  video.src = objectUrl;
}

async function prepareTimeline(current) {
  let input;
  try {
    const lib = await media();
    if (state !== current) return;
    input = new lib.Input({ source: new lib.BlobSource(current.file), formats: lib.ALL_FORMATS });
    timelineInput = input;
    const track = await input.getPrimaryVideoTrack();
    if (!track) return;
    const thumbnails = new lib.CanvasSink(track, { width: 112, height: 64, fit: 'cover', poolSize: 2 });
    const duration = video.duration;
    for (let i = 0; i < 8; i++) {
      if (state !== current) return;
      const sample = await thumbnails.getCanvas(duration * (i + .5) / 8);
      if (state !== current) return;
      const canvas = document.createElement('canvas');
      canvas.width = 112;
      canvas.height = 64;
      if (sample) canvas.getContext('2d').drawImage(sample.canvas, 0, 0);
      $('frames').append(canvas);
    }
  } catch (error) {
    if (state === current) console.warn('Timeline:', error);
  } finally {
    if (timelineInput === input) timelineInput = undefined;
    input?.dispose();
  }
}

function layout() {
  if ($('editor').hidden) return;
  const rect = cropping ? fullCrop() : state.crop;
  const width = video.videoWidth * rect.w;
  const height = video.videoHeight * rect.h;
  const scale = Math.min($('stage').clientWidth / width, Math.min(540, innerHeight * .52) / height);
  $('picture').style.width = width * scale + 'px';
  $('picture').style.height = height * scale + 'px';
  video.style.width = video.videoWidth * scale + 'px';
  video.style.height = video.videoHeight * scale + 'px';
  video.style.left = -rect.x * video.videoWidth * scale + 'px';
  video.style.top = -rect.y * video.videoHeight * scale + 'px';
  updateCropBox();
}

function updateCropBox() {
  const box = $('cropBox');
  box.hidden = !cropping;
  $('picture').classList.toggle('cropping', cropping);
  if (cropping) {
    box.style.left = state.crop.x * 100 + '%';
    box.style.top = state.crop.y * 100 + '%';
    box.style.width = state.crop.w * 100 + '%';
    box.style.height = state.crop.h * 100 + '%';
  }
}

function updateTime(time = requestedTime ?? video.currentTime) {
  if (!state || $('editor').hidden) return;
  const percent = value => (100 * value / video.duration) + '%';
  if (state.renderedStart !== state.start || state.renderedEnd !== state.end) {
    state.renderedStart = state.start;
    state.renderedEnd = state.end;
    timeline.style.setProperty('--start', percent(state.start));
    timeline.style.setProperty('--end', percent(state.end));
    $('selection').style.left = $('start').style.left = percent(state.start);
    $('selection').style.right = percent(video.duration - state.end);
    $('end').style.left = percent(state.end);
    $('rangeText').value = clock(state.start) + ' – ' + clock(state.end);
  }
  const label = clock(time);
  if (state.renderedTime === label) return;
  state.renderedTime = label;
  $('cursor').style.left = percent(time);
  $('position').value = label;
  timeline.setAttribute('aria-valuenow', (100 * time / video.duration).toFixed(2));
  timeline.setAttribute('aria-valuetext', label);
}

// Keep only the newest drag target while the decoder finishes the previous seek.
function flushSeek(force = false) {
  if (pendingSeek === undefined || (video.seeking && !force)) return;
  const time = pendingSeek;
  pendingSeek = undefined;
  if (Math.abs(video.currentTime - time) > .0001) video.currentTime = time;
  else if (!video.seeking) requestedTime = undefined;
}

function seek(time) {
  requestedTime = pendingSeek = clamp(time, 0, video.duration);
  if (timeline.classList.contains('dragging')) {
    seekTick ??= requestAnimationFrame(() => {
      seekTick = undefined;
      updateTime();
      flushSeek();
    });
  } else {
    flushSeek(true);
    updateTime();
  }
}

function playbackLoop() {
  if (video.paused || $('editor').hidden) return;
  if (!video.seeking && video.currentTime >= state.end) seek(state.start);
  updateTime();
  playbackTick = requestAnimationFrame(playbackLoop);
}

function updateMode() {
  $('play').firstElementChild.textContent = video.paused ? '▶' : 'Ⅱ';
  $('play').setAttribute('aria-label', video.paused ? 'Play loop' : 'Pause loop');
  $('crop').textContent = cropping ? 'Done' : 'Crop';
  $('resetCrop').hidden = !cropping;
}

function setRate(rate) {
  state.rate = rate;
  video.playbackRate = rate;
  for (const button of $('rates').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.rate) === rate));
  }
}

async function play() {
  if (video.currentTime >= state.end || video.currentTime < state.start) seek(state.start);
  updateMode();
  try {
    await video.play();
  } catch (error) {
    if (error.name !== 'AbortError') status('Could not play this video.');
  }
}

function setBoundary(edge, time) {
  const gap = Math.min(.03, video.duration);
  if (edge === 'start') state.start = clamp(time, 0, Math.max(0, state.end - gap));
  else state.end = clamp(time, Math.min(video.duration, state.start + gap), video.duration);
  clearExport();
  seek(state[edge]);
}

function pointerDrag(element, begin, move, finish = () => {}) {
  const sessions = new Map();
  element.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const session = begin(event, sessions);
    if (session === undefined) return;
    sessions.set(event.pointerId, session);
    element.setPointerCapture(event.pointerId);
  });
  element.addEventListener('pointermove', (event) => {
    if (sessions.has(event.pointerId)) move(event, sessions.get(event.pointerId), sessions);
  });
  element.addEventListener('lostpointercapture', (event) => {
    if (!sessions.has(event.pointerId)) return;
    const session = sessions.get(event.pointerId);
    sessions.delete(event.pointerId);
    finish(event, session, sessions);
  });
}

function timelineTime(event) {
  const rect = $('timeline').getBoundingClientRect();
  return clamp((event.clientX - rect.left) / rect.width, 0, 1) * video.duration;
}

// Keep the source and its clip records consistent even if storage fills up.
async function editLibrary(edit) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['moves', 'videos'], 'readwrite');
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
    try {
      edit(tx.objectStore('moves'), tx.objectStore('videos'));
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

$('save').onclick = async () => {
  const current = state;
  const name = prompt('クリップ名（名前を変えると別のクリップとして保存）',
    current.name ?? current.file.name.replace(/\.[^.]+$/, ''))?.trim();
  if (!name) return;
  const move = {
    id: current.name === name && current.id ? current.id : crypto.randomUUID(),
    sourceId: current.sourceId ?? crypto.randomUUID(), name, used: Date.now(),
    start: current.start, end: current.end, crop: current.crop, rate: current.rate,
  };
  $('save').disabled = true;
  $('saved').inert = true;
  status('サイトに保存中…');
  try {
    await editLibrary((moves, videos) => {
      if (!current.sourceId) videos.add({ id: move.sourceId, file: current.file });
      moves.put(move);
    });
    Object.assign(current, { id: move.id, sourceId: move.sourceId, name });
    if (current === state) status('「' + name + '」をこのブラウザに保存しました。');
    await refreshLibrary();
  } catch (error) {
    if (current === state) status('保存に失敗しました。空き容量を確認してください。');
  } finally {
    $('save').disabled = false;
    $('saved').inert = false;
  }
};

async function deleteClip(move) {
  if (!confirm('「' + move.name + '」をサイトから削除しますか？')) return;
  $('save').disabled = true;
  $('saved').inert = true;
  let lastSource = false;
  try {
    await editLibrary((moves, videos) => {
      moves.delete(move.id);
      const remaining = moves.getAll();
      remaining.onsuccess = () => {
        if (!remaining.result.some(item => item.sourceId === move.sourceId)) {
          lastSource = true;
          videos.delete(move.sourceId);
        }
      };
    });
    if (lastSource && state?.sourceId === move.sourceId) state.sourceId = undefined;
    if (state?.id === move.id) state.id = undefined;
    status('クリップを削除しました。');
    await refreshLibrary();
  } catch {
    status('削除できませんでした。');
  } finally {
    $('save').disabled = false;
    $('saved').inert = false;
  }
}

async function refreshLibrary() {
  const moves = await read('moves');
  moves.sort((a, b) => b.used - a.used);
  $('library').hidden = !moves.length;
  $('saved').replaceChildren(...moves.map((move) => {
    const item = document.createElement('li');
    const open = document.createElement('button');
    open.textContent = move.name + ' · ' + clock(move.end - move.start);
    open.onclick = async () => {
      try {
        if ($('choose').disabled) return;
        const source = await read('videos', move.sourceId);
        if ($('choose').disabled) return;
        if (!source) throw new Error('Could not find the saved video.');
        openVideo(source.file, move);
      } catch (error) { status(error.message); }
    };
    const remove = document.createElement('button');
    remove.textContent = '削除';
    remove.setAttribute('aria-label', move.name + 'を削除');
    remove.onclick = () => deleteClip(move);
    item.append(open, remove);
    return item;
  }));
}

// Conversion normalizes rotation before process(). Clip the displayed frame
// at a uniform scale so the encoder receives square pixels and no rotation tag.
function cropOutput(crop, width, height) {
  const canvas = document.createElement('canvas');
  const even = value => Math.max(2, Math.round(value / 2) * 2);
  canvas.width = even(width * crop.w);
  canvas.height = even(height * crop.h);
  const ctx = canvas.getContext('2d', { alpha: false });
  return {
    processedWidth: canvas.width, processedHeight: canvas.height,
    process(sample) {
      const scale = Math.max(canvas.width / (sample.displayWidth * crop.w),
        canvas.height / (sample.displayHeight * crop.h));
      const w = sample.displayWidth * scale, h = sample.displayHeight * scale;
      const x = canvas.width / 2 - (crop.x + crop.w / 2) * w;
      const y = canvas.height / 2 - (crop.y + crop.h / 2) * h;
      sample.draw(ctx, x, y, w, h);
      return canvas;
    },
  };
}

async function saveToPhotos() {
  if (!navigator.share || !navigator.canShare) {
    status('iPhoneのSafariでHTTPSのページを開いてください。');
    return;
  }
  if (!preparedFile) await exportVideo();
  if (!preparedFile) return;
  const { file, warning } = preparedFile;
  if (!navigator.canShare({ files: [file] })) {
    status('この動画を共有できません。範囲を短くしてお試しください。');
    return;
  }
  const hint = '共有シートで「ビデオを保存」を選んでください。';
  status(warning + hint);
  if (navigator.userActivation?.isActive === false) {
    status(warning + '「共有シートを開く」を押し、「ビデオを保存」を選んでください。');
    return;
  }
  try {
    await navigator.share({ files: [file] });
  } catch (error) {
    if (preparedFile?.file === file && error.name !== 'AbortError') {
      status(warning + '「共有シートを開く」をタップしてください。');
    }
  }
}

async function exportVideo() {
  if (exportBusy) return;
  if (!globalThis.VideoEncoder || !globalThis.VideoDecoder) {
    status('MP4 export is unavailable in this browser.');
    return;
  }

  const current = state;
  const { file, start, end, crop } = current;
  const width = video.videoWidth;
  const height = video.videoHeight;
  const trimmed = start > 0 || end < video.duration;
  const cropped = crop.x > 0 || crop.y > 0 || crop.w < 1 || crop.h < 1;
  const name = (file.name.replace(/\.[^.]+$/, '') || 'Motion Clip')
    .replace(/[<>:"/\\|?*]/g, '_');
  let input;
  video.pause();
  exportBusy = true;
  $('export').disabled = true;
  clearExport();
  status('動画を準備中…');
  try {
    const lib = await media();
    input = new lib.Input({ source: new lib.BlobSource(file), formats: lib.ALL_FORMATS });
    const target = new lib.BufferTarget();
    const output = new lib.Output({ format: new lib.Mp4OutputFormat(), target });
    const conversion = await lib.Conversion.init({
      input, output, tracks: 'primary',
      trim: trimmed ? { start, end } : undefined,
      video: { codec: 'avc', forceTranscode: trimmed || cropped,
        allowTransformationMetadata: !cropped,
        ...(cropped ? cropOutput(crop, width, height) : {}) },
      audio: { codec: 'aac' },
    });
    if (!conversion.isValid || conversion.discardedTracks.some((entry) => entry.track.type === 'video')) {
      throw new Error('This device cannot convert the video to MP4.');
    }
    const audioDiscarded = conversion.discardedTracks.some((entry) => entry.track.type === 'audio');
    const unchanged = () => state === current && current.start === start && current.end === end && current.crop === crop;
    if (!unchanged()) return;
    activeConversion = conversion;
    let lastProgress;
    conversion.onProgress = (progress) => {
      const percent = Math.round(progress * 100);
      if (unchanged() && percent !== lastProgress) status('動画を作成中… ' + percent + '%');
      lastProgress = percent;
    };
    await conversion.execute();
    if (!unchanged()) return;
    const result = new File([target.buffer], name + '.mp4', { type: 'video/mp4' });
    preparedFile = { file: result, warning: audioDiscarded ? '音声なしの動画です。' : '' };
    $('export').textContent = '共有シートを開く';
  } catch (error) {
    console.warn('Export:', error);
    if (state === current && current.start === start && current.end === end && current.crop === crop) {
      status('書き出せませんでした。範囲を短くしてお試しください。');
    }
  } finally {
    input?.dispose();
    activeConversion = undefined;
    exportBusy = false;
    $('export').disabled = false;
  }
}

$('choose').onclick = () => $('file').click();
$('file').onchange = () => {
  const file = $('file').files[0];
  $('file').value = '';
  if (file) openVideo(file);
};
$('play').onclick = () => video.paused ? play() : video.pause();
$('rates').onclick = (event) => {
  const rate = Number(event.target.dataset.rate);
  if (!rate) return;
  setRate(rate);
  if (video.paused) play().then(() => setRate(state.rate));
};
video.addEventListener('seeked', () => {
  if (pendingSeek !== undefined) flushSeek();
  else if (!video.seeking) requestedTime = undefined;
  updateTime();
});
video.addEventListener('timeupdate', () => {
  if (video.paused) updateTime();
});
video.addEventListener('play', () => {
  cancelAnimationFrame(playbackTick);
  updateMode();
  playbackLoop();
});
video.addEventListener('pause', () => {
  cancelAnimationFrame(playbackTick);
  updateMode();
});
video.addEventListener('ended', () => {
  seek(state.start);
  play();
});

const timeline = $('timeline');
function scrub(time) {
  seek(clamp(time, state.start, Math.max(state.start, state.end - .001)));
}

pointerDrag(timeline, (event, sessions) => {
  if (sessions.size) return;
  const edge = ['start', 'end'].includes(event.target.id) ? event.target.id : null;
  const drag = { edge, width: timeline.clientWidth, resume: !video.paused, x: event.clientX, y: event.clientY,
    time: edge ? state[edge] : timelineTime(event) };
  video.pause();
  timeline.classList.add('dragging');
  if (!edge) scrub(drag.time);
  return drag;
}, (event, drag) => {
  const fine = drag.y - event.clientY > 44;
  const delta = (event.clientX - drag.x) / drag.width;
  drag.x = event.clientX;
  drag.time = clamp(drag.time + delta * (fine ? Math.min(3, video.duration / 5) : video.duration),
    drag.edge ? 0 : state.start, drag.edge ? video.duration : state.end);
  if (fine !== drag.fine) $('scrubHint').textContent = fine ? '微調整中 · 指を下に戻すと通常速度' : '上にずらすと微調整';
  drag.fine = fine;
  if (drag.edge) {
    setBoundary(drag.edge, drag.time);
    drag.time = state[drag.edge];
  } else scrub(drag.time);
}, (_event, drag) => {
  timeline.classList.remove('dragging');
  cancelAnimationFrame(seekTick);
  seekTick = undefined;
  flushSeek(true);
  updateTime();
  $('scrubHint').textContent = '左右になぞって移動 · 指を上にずらすと微調整';
  if (drag.resume) play();
});
timeline.onkeydown = event => {
  if (event.target !== timeline || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  scrub((requestedTime ?? video.currentTime) + (event.key === 'ArrowLeft' ? -.1 : .1));
};
for (const edge of ['start', 'end']) {
  $(edge).onkeydown = (event) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    setBoundary(edge, state[edge] + (event.key === 'ArrowLeft' ? -.1 : .1));
  };
}

$('crop').onclick = () => {
  cropping = !cropping;
  if (cropping) {
    video.pause();
    if (!state.cropInitialized) {
      state.crop = { x: .1, y: .1, w: .8, h: .8 };
      state.cropInitialized = true;
      clearExport();
    }
  }
  updateMode();
  layout();
};
$('resetCrop').onclick = () => {
  state.crop = fullCrop();
  clearExport();
  layout();
};
let pinch;
function resizeCrop(box, edge, dx, dy) {
  let { x, y } = box;
  let right = x + box.w;
  let bottom = y + box.h;
  if (edge.includes('w')) x = clamp(x + dx, 0, right - .08);
  if (edge.includes('n')) y = clamp(y + dy, 0, bottom - .08);
  if (edge.includes('e')) right = clamp(right + dx, x + .08, 1);
  if (edge.includes('s')) bottom = clamp(bottom + dy, y + .08, 1);
  return { x, y, w: right - x, h: bottom - y };
}

for (const handle of $('cropBox').querySelectorAll('button')) {
  handle.addEventListener('keydown', (event) => {
    const dx = { ArrowLeft: -.01, ArrowRight: .01 }[event.key] ?? 0;
    const dy = { ArrowUp: -.01, ArrowDown: .01 }[event.key] ?? 0;
    if (!dx && !dy) return;
    event.preventDefault();
    state.crop = resizeCrop(state.crop, handle.dataset.edge, dx, dy);
    clearExport();
    layout();
  });
}

function pinchGeometry(sessions) {
  const [a, b] = sessions.values();
  return {
    distance: Math.hypot(a.x - b.x, a.y - b.y),
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  };
}

pointerDrag($('picture'), (event, sessions) => {
  if (!cropping || sessions.size >= 2) return;
  if (!sessions.size && !$('cropBox').contains(event.target)) return;
  if (sessions.size === 1) {
    pinch = { ...pinchGeometry(new Map([...sessions, [event.pointerId, { x: event.clientX, y: event.clientY }]])), box: state.crop };
  }
  return { picture: $('picture').getBoundingClientRect(), x: event.clientX, y: event.clientY, edge: event.target.dataset.edge };
}, (event, drag, sessions) => {
  const picture = drag.picture;
  const dx = (event.clientX - drag.x) / picture.width;
  const dy = (event.clientY - drag.y) / picture.height;
  drag.x = event.clientX;
  drag.y = event.clientY;
  const { x, y, w, h } = state.crop;
  if (pinch && sessions.size === 2) {
    const geometry = pinchGeometry(sessions);
    const box = pinch.box;
    const scale = pinch.distance / Math.max(1, geometry.distance);
    const nextW = clamp(box.w * scale, .08, 1);
    const nextH = clamp(box.h * scale, .08, 1);
    state.crop = {
      x: clamp(box.x + (box.w - nextW) / 2 + (geometry.x - pinch.x) / picture.width, 0, 1 - nextW),
      y: clamp(box.y + (box.h - nextH) / 2 + (geometry.y - pinch.y) / picture.height, 0, 1 - nextH),
      w: nextW, h: nextH,
    };
  } else if (drag.edge) {
    state.crop = resizeCrop(state.crop, drag.edge, dx, dy);
  } else {
    state.crop = { x: clamp(x + dx, 0, 1 - w), y: clamp(y + dy, 0, 1 - h), w, h };
  }
  clearExport();
  updateCropBox();
}, () => { pinch = undefined; });

$('export').onclick = saveToPhotos;
window.addEventListener('resize', layout);
refreshLibrary().catch(() => status('Could not open Saved Clips in this browser.'));
