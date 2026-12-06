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
let exportUrl;
let mode = 'play';
let cropping = false;
let requestedTime;
let playbackTick;
let exportBusy = false;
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
    request.onsuccess = () => resolve(request.result);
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

async function write(stores, operation) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error('Save was interrupted.'));
    try { operation(tx); } catch (error) { tx.abort(); reject(error); }
  });
}

function clearExport() {
  if (exportUrl) URL.revokeObjectURL(exportUrl);
  exportUrl = undefined;
  $('download').hidden = $('share').hidden = true;
  $('share').onclick = null;
}

function openVideo(file, move, sourceId = crypto.randomUUID()) {
  video.pause();
  clearExport();
  $('frames').replaceChildren();
  $('editor').hidden = true;
  $('choose').disabled = true;
  status('Opening video…');
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(file);
  const current = { file, sourceId, id: move?.id, name: move?.name ?? '',
    start: move?.start ?? 0, end: move?.end, crop: move?.crop ?? fullCrop(),
    rate: move?.rate ?? 1, frames: [], cropInitialized: Boolean(move) };
  state = current;
  mode = 'play';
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
    const track = await input.getPrimaryVideoTrack();
    if (!track) return;
    const timestamps = [];
    const sink = new lib.EncodedPacketSink(track);
    for await (const packet of sink.packets(undefined, undefined, { metadataOnly: true })) {
      if (state !== current) return;
      if (packet.timestamp >= 0) timestamps.push(packet.timestamp);
    }
    current.frames = [...new Set(timestamps.sort((a, b) => a - b))];
    if (state === current) updateMode();
    const thumbnails = new lib.CanvasSink(track, { width: 112, height: 64, fit: 'cover', poolSize: 2 });
    const duration = video.duration;
    for (let i = 0; i < 8; i++) {
      if (state !== current) return;
      const sample = await thumbnails.getCanvas(duration * (i + .5) / 8);
      if (state !== current) return;
      const image = new Image();
      image.alt = '';
      if (sample) {
        const canvas = document.createElement('canvas');
        canvas.width = sample.canvas.width;
        canvas.height = sample.canvas.height;
        canvas.getContext('2d').drawImage(sample.canvas, 0, 0);
        image.src = canvas.toDataURL('image/jpeg', .7);
      }
      $('frames').append(image);
    }
  } catch (error) {
    console.warn('Timeline:', error);
  } finally {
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
  const percent = (value) => (100 * value / video.duration) + '%';
  $('selection').style.left = percent(state.start);
  $('selection').style.right = percent(video.duration - state.end);
  $('cursor').style.left = percent(time);
  $('start').style.left = percent(state.start);
  $('end').style.left = percent(state.end);
  $('position').value = clock(time);
  $('rangeText').value = clock(state.start) + ' – ' + clock(state.end);

}

function seek(time) {
  requestedTime = clamp(time, 0, video.duration);
  if (Math.abs(video.currentTime - requestedTime) > .0001) video.currentTime = requestedTime;
  else if (!video.seeking) requestedTime = undefined;
  updateTime();
}

function playbackLoop() {
  if (video.paused || $('editor').hidden) return;
  if (!video.seeking && video.currentTime >= state.end) seek(state.start);
  updateTime();
  playbackTick = requestAnimationFrame(playbackLoop);
}

function updateMode() {
  $('flipControls').hidden = mode !== 'flip';
  $('loopControls').hidden = mode !== 'play';
  $('loopMode').setAttribute('aria-pressed', String(mode === 'play'));
  $('flip').setAttribute('aria-pressed', String(mode === 'flip'));
  $('play').firstElementChild.textContent = video.paused ? '▶' : 'Ⅱ';
  $('play').setAttribute('aria-label', video.paused ? 'Play loop' : 'Pause loop');
  $('crop').textContent = cropping ? 'Done' : 'Crop';
  $('resetCrop').hidden = !cropping;
  const frameStepAvailable = state?.frames.length > 0;
  $('prev').disabled = $('next').disabled = !frameStepAvailable;
  $('prev').title = $('next').title = frameStepAvailable ? '' : 'Frame stepping requires readable frame timing.';
}

function setRate(rate) {
  state.rate = rate;
  video.playbackRate = rate;
  for (const button of $('rates').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.rate) === rate));
  }
}

async function play() {
  mode = 'play';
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

function frameIndex(time) {
  const frames = state.frames;
  let lower = 0;
  let upper = frames.length;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    if (frames[middle] < time) lower = middle + 1;
    else upper = middle;
  }
  return lower;
}

function stepFrame(direction) {
  const time = requestedTime ?? video.currentTime;
  const frames = state.frames;
  const index = direction > 0 ? frameIndex(time + .001) : frameIndex(time - .001) - 1;
  const target = frames[index];
  if (target !== undefined && target >= state.start && target < state.end) seek(target + .0001);
}

async function refreshLibrary() {
  const moves = await read('moves');
  moves.sort((a, b) => b.used - a.used);
  $('empty').hidden = moves.length > 0;
  $('saved').replaceChildren(...moves.map((move) => {
    const item = document.createElement('li');
    const open = document.createElement('button');
    const remove = document.createElement('button');
    open.textContent = move.name + ' · ' + clock(move.end - move.start);
    remove.textContent = 'Delete';
    remove.setAttribute('aria-label', 'Delete ' + move.name);
    open.onclick = async () => {
      try {
        if ($('choose').disabled) return;
        const source = await read('videos', move.sourceId);
        if ($('choose').disabled) return;
        if (!source) throw new Error('Could not find the saved video.');
        openVideo(source.file, move, source.id);
        await write(['moves'], (tx) => {
          const table = tx.objectStore('moves');
          const request = table.get(move.id);
          request.onsuccess = () => {
            if (request.result) table.put({ ...request.result, used: Date.now() });
          };
        });
        await refreshLibrary();
      } catch (error) { status(error.message); }
    };
    remove.onclick = async () => {
      if (!confirm('Delete “' + move.name + '”?')) return;
      try {
        await write(['moves', 'videos'], (tx) => {
          const table = tx.objectStore('moves');
          table.delete(move.id);
          const request = table.getAll();
          request.onsuccess = () => {
            if (!request.result.some((entry) => entry.sourceId === move.sourceId)) {
              tx.objectStore('videos').delete(move.sourceId);
            }
          };
        });
        if (state?.id === move.id) state.id = undefined;
        await refreshLibrary();
      } catch { status('Could not delete this clip.'); }
    };
    item.append(open, remove);
    return item;
  }));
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
  const even = (value) => Math.floor(value / 2) * 2;
  const left = even(crop.x * width);
  const top = even(crop.y * height);
  const area = { left, top, width: even(crop.w * width), height: even(crop.h * height) };
  const name = (current.name || file.name.replace(/\.[^.]+$/, '') || 'Motion Clip')
    .replace(/[<>:"/\\|?*]/g, '_');
  let input;
  exportBusy = true;
  $('export').disabled = true;
  clearExport();
  status('Preparing MP4…');
  try {
    const lib = await media();
    input = new lib.Input({ source: new lib.BlobSource(file), formats: lib.ALL_FORMATS });
    const target = new lib.BufferTarget();
    const output = new lib.Output({ format: new lib.Mp4OutputFormat(), target });
    const conversion = await lib.Conversion.init({
      input, output, tracks: 'primary',
      trim: trimmed ? { start, end } : undefined,
      video: { codec: 'avc', forceTranscode: trimmed || cropped,
        allowTransformationMetadata: !cropped, crop: cropped ? area : undefined },
      audio: { codec: 'aac' },
    });
    if (!conversion.isValid || conversion.discardedTracks.some((entry) => entry.track.type === 'video')) {
      throw new Error('This device cannot convert the video to MP4.');
    }
    const audioDiscarded = conversion.discardedTracks.some((entry) => entry.track.type === 'audio');
    const unchanged = () => state === current && current.start === start && current.end === end && current.crop === crop;
    conversion.onProgress = (progress) => {
      if (unchanged()) status('Exporting MP4… ' + Math.round(progress * 100) + '%');
    };
    await conversion.execute();
    if (!unchanged()) return;
    const result = new File([target.buffer], name + '.mp4', { type: 'video/mp4' });
    exportUrl = URL.createObjectURL(result);
    const download = $('download');
    download.href = exportUrl;
    download.download = result.name;
    download.hidden = false;
    const share = $('share');
    if (navigator.canShare?.({ files: [result] })) {
      share.hidden = false;
      share.onclick = async () => {
        try { await navigator.share({ files: [result] }); }
        catch (error) {
          if (error.name !== 'AbortError') status('Could not share this file. Use Download MP4.');
        }
      };
    }
    status(audioDiscarded ? 'MP4 is ready. This device could not convert the audio track.' : 'MP4 is ready.');
  } catch (error) {
    console.warn('Export:', error);
    if (state === current) status('Could not export this clip. Try a shorter range or another video format.');
  } finally {
    input?.dispose();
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
$('flip').onclick = () => {
  mode = 'flip';
  video.pause();
  seek(clamp(requestedTime ?? video.currentTime, state.start, Math.max(state.start, state.end - .001)));
  updateMode();
};
$('rates').onclick = (event) => {
  const rate = Number(event.target.dataset.rate);
  if (!rate) return;
  setRate(rate);
  if (video.paused) play().then(() => setRate(state.rate));
};
function scrubTo(time) {
  const index = frameIndex(Math.min(time, state.end - .0001) + .00001) - 1;
  seek(clamp(state.frames[index] ?? time, state.start, Math.max(state.start, state.end - .0001)));
}
$('loopMode').onclick = () => {
  mode = 'play';
  updateMode();
};
for (const [id, direction] of [['prev', -1], ['next', 1]]) {
  const button = $(id);
  let heldPointer;
  let timer;
  let repeated = false;

  function stop() {
    clearTimeout(timer);
    heldPointer = undefined;
  }

  function repeat() {
    if (heldPointer === undefined || button.disabled || mode !== 'flip') {
      stop();
      return;
    }
    repeated = true;
    stepFrame(direction);
    timer = setTimeout(repeat, 100);
  }

  button.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    stop();
    repeated = false;
    heldPointer = event.pointerId;
    button.setPointerCapture(event.pointerId);
    timer = setTimeout(repeat, 350);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    button.addEventListener(type, (event) => {
      if (event.pointerId === heldPointer) stop();
    });
  }
  button.addEventListener('contextmenu', (event) => event.preventDefault());
  window.addEventListener('blur', stop);
  button.addEventListener('click', (event) => {
    if (!repeated || event.detail === 0) stepFrame(direction);
    repeated = false;
  });
}
video.addEventListener('seeked', () => {
  requestedTime = undefined;
  updateTime();
});
video.addEventListener('timeupdate', () => updateTime());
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

function scrubTimeline(time) {
  const position = clamp(time, state.start, state.end);
  if (mode === 'flip') scrubTo(position);
  else seek(position);
}

pointerDrag($('timeline'), (event) => {
  const edge = ['start', 'end'].includes(event.target.id) ? event.target.id : null;
  const drag = { edge, resume: !video.paused && Boolean(edge) };
  video.pause();
  if (edge) {
    drag.offset = state[edge] - timelineTime(event);
  } else {
    scrubTimeline(timelineTime(event));
  }
  return drag;
}, (event, drag) => {
  if (drag.edge) setBoundary(drag.edge, timelineTime(event) + drag.offset);
  else scrubTimeline(timelineTime(event));
}, (_event, drag) => {
  if (drag.resume) play();
});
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
  return { x: event.clientX, y: event.clientY, edge: event.target.dataset.edge };
}, (event, drag, sessions) => {
  const picture = $('picture').getBoundingClientRect();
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
  layout();
}, () => { pinch = undefined; });

function captureThumbnail() {
  if (video.readyState < 2) return undefined;
  const { x, y, w, h } = state.crop;
  const width = video.videoWidth;
  const height = video.videoHeight;
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 56;
  const ctx = canvas.getContext('2d');
  const scale = Math.min(canvas.width / (w * width), canvas.height / (h * height));
  const dw = w * width * scale;
  const dh = h * height * scale;
  ctx.drawImage(video, x * width, y * height, w * width, h * height,
    (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
  return canvas.toDataURL('image/jpeg', .7);
}

$('save').onclick = () => {
  video.pause();
  $('name').value = state.name || state.file.name.replace(/\.[^.]+$/, '').slice(0, 80);
  $('saveDialog').showModal();
  $('name').select();
};
$('cancelSave').onclick = () => $('saveDialog').close();
$('saveForm').onsubmit = async (event) => {
  event.preventDefault();
  const name = $('name').value.trim();
  if (!name) return;
  const current = state;
  const id = current.name === name && current.id ? current.id : crypto.randomUUID();
  const move = { id, name, sourceId: current.sourceId, start: current.start, end: current.end,
    crop: current.crop, rate: current.rate, used: Date.now(), thumbnail: captureThumbnail() };
  $('saveDialog').close();
  $('save').disabled = true;
  try {
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    await write(['moves', 'videos'], (tx) => {
      const videos = tx.objectStore('videos');
      const lookup = videos.getKey(current.sourceId);
      lookup.onsuccess = () => {
        if (!lookup.result) videos.put({ id: current.sourceId, file: current.file });
      };
      tx.objectStore('moves').put(move);
    });
    current.id = id;
    current.name = name;
    await refreshLibrary();
    status('Saved “' + name + '” on this device.');
  } catch {
    status('Could not save on this device. Check available storage or export an MP4.');
  } finally {
    $('save').disabled = false;
  }
};
$('export').onclick = exportVideo;
window.addEventListener('resize', layout);
refreshLibrary().catch(() => status('Could not open Saved Clips in this browser.'));
