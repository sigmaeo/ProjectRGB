import { DEFAULT_HOST, NanoLink, LocalStore, address, discoverDevice, validateMapping, sampleFrame,
  locatePoint, hsvToHex, hexToHsv } from './core.mjs';
import { strings } from './strings.mjs';

const $ = id => document.getElementById(id);
const views = ['home', 'settings', 'mapping', 'load', 'draw'];
const store = new LocalStore();
const preferenceKey = 'projectrgb.settings';
const defaultPalette = ['#F04460', '#FF793F', '#F6CD5A', '#9DEE51', '#52F49D', '#42D6EA', '#5298FF', '#997DFF',
  '#E277F4', '#FFABD5', '#B46A45', '#82A989', '#BABFC4', '#FFFFFF', '#565E59', '#000000'];
const brushPresets = [6, 14, 28, 48, 76];
const isHex = value => /^#[0-9A-F]{6}$/i.test(value);
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

let prefs = {};
try { prefs = JSON.parse(localStorage.getItem(preferenceKey)) || {}; } catch { /* Start with defaults. */ }
let language = prefs.language === 'en' ? 'en' : 'de';
let route = 'home';
let device = null;
let connecting = false;
let calibration = { mapping: null, preview: null };
let camera = null;
let cameraTicket = 0;
let measurement = null;
let pictureReady = false;
let uploading = false;
let pictureSent = false;
let toggling = false;
let toastTimer;
let backgroundURL;
let storageMode = 'storageDefault';

const video = $('camera');
const cameraPoints = $('camera-points');
const drawing = $('drawing');
const drawContext = drawing.getContext('2d');
const sampling = document.createElement('canvas');
const sampleContext = sampling.getContext('2d', { willReadFrequently: true });
const picture = $('picture');
const pictureContext = picture.getContext('2d', { willReadFrequently: true });
const operations = [];
let cursor = 0;
let stroke = null;
let brush = clamp(Number(prefs.brush) || 28, 1, 90);
let ink = isHex(prefs.ink) ? prefs.ink : '#52F49D';
let hsv = hexToHsv(ink);
let recent = Array.isArray(prefs.recent) ? prefs.recent.filter(isHex).slice(0, 8) : [];
let opacity = Number.isFinite(prefs.opacity) ? clamp(prefs.opacity, 0, 100) : 35;
let drawingActivated = false;
let liveTimer;
let liveBusy = false;
let liveDirty = false;
let lastLiveFrame;

function t(key, fields = {}) {
  return (strings[language][key] || strings[language].genericError).replace(/\{(\w+)\}/g, (_, field) => fields[field] ?? '');
}

function preference(change) {
  Object.assign(prefs, change);
  try { localStorage.setItem(preferenceKey, JSON.stringify(prefs)); } catch { /* The active session can still work. */ }
}

function toast(key, fields = {}, error = false) {
  const message = $('toast');
  message.textContent = t(key, fields);
  message.dataset.kind = error ? 'error' : 'info';
  message.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { message.hidden = true; }, error ? 6200 : 3600);
}

function failure(error) {
  if (error?.name !== 'AbortError') toast(error?.message, {}, true);
}

function mappingStats() {
  const points = calibration.mapping?.points;
  return points ? { found: points.filter(Boolean).length, total: points.length } : null;
}

function status() {
  const stats = mappingStats();
  const online = device?.online;
  $('device-badge').dataset.state = online ? 'online' : connecting ? 'busy' : 'offline';
  $('device-label').textContent = t(online ? 'online' : connecting ? 'connecting' : 'offline');
  $('power').setAttribute('aria-checked', String(!!(online && device.info.powered)));
  $('power').disabled = !online || toggling;
  $('power-description').textContent = t(online ? device.info.powered ? 'on' : 'off' : 'offline');
  $('home-map').textContent = stats ? t('mappingShort', stats) : t('mappingHint');
  $('mapping-state').textContent = stats ? t('mappingFound', stats) : t('mappingEmpty');
  $('mapping-export').disabled = !stats;
  $('preview-export').disabled = !calibration.preview;
  const canMap = !!navigator.mediaDevices?.getUserMedia;
  $('camera-restriction').hidden = canMap;
  $('camera-start').disabled = !canMap || !!measurement;
  $('camera-start').textContent = t(camera ? 'cameraStop' : 'cameraStart');
  $('measure').disabled = !camera || !online || !!measurement;
  $('measure-cancel').hidden = !measurement;
  const matching = online && stats?.total === device.info.pixels;
  $('upload-picture').disabled = !pictureReady || !matching || !stats?.found || uploading;
  const pictureStatus = pictureSent ? 'pictureSent' : !stats?.found ? 'mappingRequired' : !online ? 'disconnected' :
    !matching ? 'pixelMismatch' : '';
  $('load-status').hidden = !pictureStatus;
  if (pictureStatus) $('load-status').textContent = t(pictureStatus);
  const drawState = !online ? 'drawOffline' : !stats?.found ? 'drawNoMap' : !matching ? 'drawMismatch' :
    device.info.powered ? 'drawLive' : 'drawPoweredOff';
  $('draw-status').textContent = t(drawState);
  $('draw-status').dataset.state = drawState === 'drawLive' ? 'online' : 'offline';
  $('storage-state').textContent = t(storageMode);
}

function translate() {
  document.documentElement.lang = language;
  $('language').value = language;
  document.querySelectorAll('[data-t]').forEach(element => { element.textContent = t(element.dataset.t); });
  document.querySelectorAll('[data-label]').forEach(element => { element.setAttribute('aria-label', t(element.dataset.label)); });
  renderPalette();
  status();
}

function navigate() {
  const hash = location.hash.slice(1);
  const next = views.includes(hash) ? hash : 'home';
  if (route === 'mapping' && next !== 'mapping') {
    measurement?.abort();
    stopCamera();
  }
  if (route === 'draw' && next !== 'draw') finishStroke();
  route = next;
  views.forEach(name => { $(`${name}-view`).hidden = name !== route; });
  window.scrollTo(0, 0);
  if (route === 'draw' && drawingActivated) queueLive(true);
  status();
}

async function connectDevice(host, token) {
  if (connecting) return;
  connecting = true;
  const old = device;
  const link = new NanoLink(() => { if (device === link) status(); });
  device = link;
  old?.close();
  lastLiveFrame = null;
  status();
  try {
    await link.open(host, token);
    if (drawingActivated) queueLive(true);
  } finally {
    connecting = false;
    status();
  }
}

async function settings(event) {
  event.preventDefault();
  const host = address($('address').value);
  const token = $('token').value.trim();
  if (!/^[\w-]{32}$/.test(token)) throw new Error('tokenError');
  preference({ host, token });
  $('address').value = host;
  await connectDevice(host, token);
}

async function discover() {
  const button = $('discover');
  button.disabled = true;
  button.textContent = t('locating');
  try {
    const host = await discoverDevice([$('address').value, prefs.host, location.host]);
    $('address').value = host;
    preference({ host });
    toast('discoveryFound', { host });
  } finally {
    button.disabled = false;
    button.textContent = t('discover');
  }
}

async function persist() {
  if (!navigator.storage?.persist) {
    storageMode = 'storageUnavailable';
  } else {
    storageMode = await navigator.storage.persist() ? 'storageGranted' : 'storageDenied';
  }
  status();
}

function requireMapping() {
  if (!device?.online) throw new Error('disconnected');
  if (!calibration.mapping?.points.some(Boolean)) throw new Error('mappingRequired');
  if (device.info.pixels !== calibration.mapping.points.length) throw new Error('pixelMismatch');
  return calibration.mapping;
}

async function saveCalibration(next) {
  // Keep the result available for download even if the browser blocks storage.
  calibration = next;
  applyCalibration();
  await store.write('calibration', calibration);
}

function applyCalibration() {
  if (backgroundURL) URL.revokeObjectURL(backgroundURL);
  backgroundURL = calibration.preview ? URL.createObjectURL(calibration.preview) : '';
  const background = $('draw-background');
  background.hidden = !backgroundURL;
  if (backgroundURL) background.src = backgroundURL;
  else background.removeAttribute('src');
  const map = calibration.mapping;
  const width = map?.width ?? 600, height = map?.height ?? 780;
  const scale = 900 / Math.max(width, height);
  drawing.width = Math.max(2, Math.round(width * scale));
  drawing.height = Math.max(2, Math.round(height * scale));
  $('draw-stage').style.setProperty('--work-aspect', String(width / height));
  renderDrawing();
  status();
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function imageBlob(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('imageError')), 'image/png'));
}

async function decode(file) {
  try { return await createImageBitmap(file); } catch { throw new Error('imageError'); }
}

function fitSize(width, height, max) {
  const scale = Math.min(1, max / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

async function loadPicture(file) {
  const bitmap = await decode(file);
  [picture.width, picture.height] = fitSize(bitmap.width, bitmap.height, 1500);
  pictureContext.drawImage(bitmap, 0, 0, picture.width, picture.height);
  bitmap.close();
  pictureReady = true;
  pictureSent = false;
  picture.hidden = false;
  $('load-placeholder').hidden = true;
  $('load-preview').style.setProperty('--media-aspect', `${picture.width} / ${picture.height}`);
  status();
}

async function uploadPicture() {
  const map = requireMapping();
  uploading = true;
  $('upload-picture').textContent = t('uploading');
  status();
  try {
    const frame = sampleFrame(pictureContext.getImageData(0, 0, picture.width, picture.height), map);
    await device.frame(frame, true);
    if (!device.info.powered) await device.power(true);
    pictureSent = true;
    toast('pictureSent');
  } finally {
    uploading = false;
    $('upload-picture').textContent = t('upload');
    status();
  }
}

async function toggleCamera() {
  if (camera) { stopCamera(); return; }
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('cameraSecure');
  const ticket = ++cameraTicket;
  $('camera-start').disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
      facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 },
    } });
    if (ticket !== cameraTicket || route !== 'mapping') {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    camera = stream;
    video.srcObject = stream;
    video.hidden = false;
    $('camera-placeholder').hidden = true;
    await video.play();
    if (ticket !== cameraTicket) return;
    if (!video.videoWidth || !video.videoHeight) throw new Error('cameraError');
    $('camera-stage').style.setProperty('--media-aspect', `${video.videoWidth} / ${video.videoHeight}`);
  } catch {
    if (ticket === cameraTicket) {
      stopCamera();
      throw new Error('cameraError');
    }
  } finally {
    if (ticket === cameraTicket) status();
  }
}

function stopCamera() {
  cameraTicket++;
  camera?.getTracks().forEach(track => track.stop());
  camera = null;
  video.srcObject = null;
  video.hidden = true;
  cameraPoints.hidden = true;
  $('camera-placeholder').hidden = false;
  status();
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    function abort() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function freshFrame(signal) {
  if (!video.requestVideoFrameCallback) return delay(40, signal);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const frame = video.requestVideoFrameCallback(() => finish(resolve));
    const timeout = setTimeout(() => finish(reject, new Error('cameraTimeout')), 1800);
    const abort = () => finish(reject, signal.reason);
    function finish(callback, value) {
      clearTimeout(timeout);
      video.cancelVideoFrameCallback(frame);
      signal.removeEventListener('abort', abort);
      callback(value);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function markPoint(context, point, index, width) {
  const dot = Math.max(3, width / 135);
  const [x, y] = point;
  context.beginPath();
  context.arc(x, y, dot, 0, Math.PI * 2);
  context.strokeStyle = '#0a1c10';
  context.lineWidth = 3.5;
  context.stroke();
  context.strokeStyle = '#70ff9e';
  context.lineWidth = 1.6;
  context.stroke();
  context.font = `600 ${Math.max(9, dot * 2.8)}px system-ui`;
  context.textBaseline = 'middle';
  context.lineWidth = 2.5;
  context.strokeStyle = '#0a1c10';
  context.fillStyle = '#bbffc9';
  context.strokeText(index, x + dot + 2, Math.max(7, y - dot - 2));
  context.fillText(index, x + dot + 2, Math.max(7, y - dot - 2));
}

async function measure() {
  if (!camera || !device?.online || measurement) return;
  const link = device;
  const controller = new AbortController();
  const signal = controller.signal;
  measurement = controller;
  const sourceWidth = video.videoWidth, sourceHeight = video.videoHeight;
  const [width, height] = fitSize(sourceWidth, sourceHeight, 640);
  const capture = document.createElement('canvas');
  capture.width = cameraPoints.width = width;
  capture.height = cameraPoints.height = height;
  const captureContext = capture.getContext('2d', { willReadFrequently: true });
  const markers = cameraPoints.getContext('2d');
  const settle = clamp(Number($('settle').value) || 150, 60, 1500);
  const threshold = clamp(Number($('threshold').value) || 20, 5, 200);
  const total = link.info.pixels;
  const points = [];
  let found = 0, previewBase;
  const progress = $('measure-progress');
  progress.max = total;
  progress.value = 0;
  progress.hidden = $('measure-status').hidden = cameraPoints.hidden = false;
  status();

  async function captureFrame(wait) {
    await delay(wait, signal);
    await freshFrame(signal);
    signal.throwIfAborted();
    if (video.videoWidth !== sourceWidth || video.videoHeight !== sourceHeight) throw new Error('cameraChanged');
    captureContext.drawImage(video, 0, 0, width, height);
    return captureContext.getImageData(0, 0, width, height);
  }

  try {
    await link.request('OFF');
    await link.power(true);
    status();
    for (let index = 0; index < total; index++) {
      signal.throwIfAborted();
      $('measure-status').textContent = t('measuring', { current: index + 1, total, found });
      if (index) await link.request('OFF');
      const dark = await captureFrame(index ? settle : Math.max(500, settle));
      if (!index) previewBase = dark;
      await link.request(`PIXEL ${index} C0C0C000 1`);
      const lit = await captureFrame(settle);
      const point = locatePoint(dark.data, lit.data, width, height, threshold);
      points.push(point);
      if (point) { markPoint(markers, point, index, width); found++; }
      progress.value = index + 1;
    }
    signal.throwIfAborted();
    if (!found) {
      $('measure-status').textContent = t('noneFound');
      return;
    }
    const mapping = validateMapping({ version: 1, width, height, points });
    captureContext.putImageData(previewBase, 0, 0);
    captureContext.drawImage(cameraPoints, 0, 0);
    await link.request('OFF');
    const preview = await imageBlob(capture);
    signal.throwIfAborted();
    await saveCalibration({ mapping, preview });
    $('measure-status').textContent = `${t('mappingFound', { found, total })}${found < total ? ` · ${t('someMissing')}` : ''}`;
  } catch (error) {
    if (signal.aborted) $('measure-status').textContent = t('measureCancelled');
    else {
      $('measure-status').textContent = t(error.message);
      throw error;
    }
  } finally {
    if (link.online) await link.request('OFF').catch(() => {});
    measurement = null;
    status();
    if (route === 'draw' && drawingActivated) queueLive(true);
  }
}

function paint(operation, previous, point) {
  const width = drawing.width, height = drawing.height;
  const size = operation.size * Math.min(width, height);
  drawContext.fillStyle = drawContext.strokeStyle = operation.ink;
  drawContext.lineWidth = size;
  drawContext.lineCap = 'round';
  drawContext.beginPath();
  if (previous && (previous[0] !== point[0] || previous[1] !== point[1])) {
    drawContext.moveTo(previous[0] * width, previous[1] * height);
    drawContext.lineTo(point[0] * width, point[1] * height);
    drawContext.stroke();
  } else {
    drawContext.arc(point[0] * width, point[1] * height, size / 2, 0, Math.PI * 2);
    drawContext.fill();
  }
}

function renderDrawing() {
  drawContext.clearRect(0, 0, drawing.width, drawing.height);
  let first = cursor;
  while (first && operations[first - 1].type !== 'clear') first--;
  for (let i = first; i < cursor; i++) {
    const op = operations[i];
    op.points.forEach((point, index) => paint(op, op.points[index - 1], point));
  }
  if (stroke) stroke.points.forEach((point, index) => paint(stroke, stroke.points[index - 1], point));
  $('undo').disabled = cursor === 0;
  $('redo').disabled = cursor === operations.length;
}

function addOperation(operation) {
  operations.splice(cursor, operations.length - cursor, operation);
  cursor++;
  $('undo').disabled = false;
  $('redo').disabled = true;
}

function addPoint(event, bounds) {
  const point = [clamp((event.clientX - bounds.left) / bounds.width, 0, 1), clamp((event.clientY - bounds.top) / bounds.height, 0, 1)];
  const previous = stroke.points.at(-1);
  if (previous?.[0] === point[0] && previous?.[1] === point[1]) return;
  stroke.points.push(point);
  paint(stroke, previous, point);
}

function beginStroke(event) {
  if (stroke || event.button !== 0) return;
  drawing.setPointerCapture(event.pointerId);
  const bounds = drawing.getBoundingClientRect();
  stroke = { type: 'stroke', ink, size: brush / Math.min(bounds.width, bounds.height), id: event.pointerId, points: [] };
  addPoint(event, bounds);
  rememberColor(ink);
  drawingActivated = true;
  queueLive();
}

function moveStroke(event) {
  if (stroke?.id !== event.pointerId) return;
  const events = event.getCoalescedEvents?.();
  const bounds = drawing.getBoundingClientRect();
  for (const sample of events?.length ? events : [event]) addPoint(sample, bounds);
  queueLive();
}

function finishStroke(event) {
  if (!stroke || (event && stroke.id !== event.pointerId)) return;
  if (event?.type === 'pointerup') addPoint(event, drawing.getBoundingClientRect());
  addOperation(stroke);
  stroke = null;
  queueLive();
}

function changeHistory(delta) {
  finishStroke();
  cursor = clamp(cursor + delta, 0, operations.length);
  renderDrawing();
  queueLive(true);
}

function clearDrawing() {
  finishStroke();
  addOperation({ type: 'clear' });
  drawingActivated = true;
  renderDrawing();
  if (device?.online && (!calibration.mapping?.points.some(Boolean) ||
      device.info.pixels !== calibration.mapping.points.length)) {
    device.request('OFF').catch(failure);
  } else {
    queueLive(true);
  }
}

function queueLive(force = false) {
  if (force) lastLiveFrame = null;
  liveDirty = true;
  if (liveTimer || liveBusy || route !== 'draw' || measurement || !device?.online ||
      !calibration.mapping?.points.some(Boolean) || device.info.pixels !== calibration.mapping.points.length) return;
  liveTimer = setTimeout(sendLive, 23);
}

async function sendLive() {
  liveTimer = null;
  if (route !== 'draw' || measurement || !liveDirty || !device?.online) return;
  liveDirty = false;
  liveBusy = true;
  const link = device;
  try {
    const map = requireMapping();
    const [width, height] = fitSize(drawing.width, drawing.height, 420);
    if (sampling.width !== width || sampling.height !== height) [sampling.width, sampling.height] = [width, height];
    sampleContext.clearRect(0, 0, width, height);
    sampleContext.drawImage(drawing, 0, 0, width, height);
    const frame = sampleFrame(sampleContext.getImageData(0, 0, width, height), map);
    if (lastLiveFrame && frame.every((channel, index) => channel === lastLiveFrame[index])) return;
    lastLiveFrame = frame;
    await link.frame(frame);
  } catch (error) {
    lastLiveFrame = null;
    failure(error);
  } finally {
    liveBusy = false;
    if (liveDirty) queueLive();
  }
}

async function saveDrawing() {
  finishStroke();
  const canvas = document.createElement('canvas');
  canvas.width = drawing.width;
  canvas.height = drawing.height;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#000';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(drawing, 0, 0);
  download(await imageBlob(canvas), `projectrgb-${new Date().toISOString().slice(0, 10)}.png`);
  toast('savedPng');
}

function updateBrush() {
  $('brush-size').value = brush;
  $('brush-value').textContent = `${brush} px`;
  $('brush-chip').style.setProperty('--dot', `${6 + brush / 10}px`);
  for (const button of $('brush-presets').children) button.setAttribute('aria-pressed', String(Number(button.dataset.size) === brush));
}

function updateOpacity() {
  $('background-opacity').value = opacity;
  $('opacity-value').textContent = `${opacity}%`;
  $('draw-background').style.opacity = opacity / 100;
}

function renderPalette() {
  function swatch(hex) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.style.setProperty('--swatch', hex);
    button.title = hex;
    button.setAttribute('aria-label', hex);
    button.setAttribute('aria-pressed', String(ink === hex));
    button.addEventListener('click', () => setColor(hex));
    return button;
  }
  $('palette').replaceChildren(...defaultPalette.map(swatch));
  if (recent.length) $('recent-colors').replaceChildren(...recent.map(swatch));
  else {
    const label = document.createElement('small');
    label.style.gridColumn = '1 / -1';
    label.textContent = t('noRecent');
    $('recent-colors').replaceChildren(label);
  }
}

function updateColor() {
  $('color-chip').style.background = ink;
  $('hex').value = ink;
  $('hue').value = Math.floor(hsv[0]);
  $('color-area').style.setProperty('--hue', hsv[0]);
  $('color-target').style.left = `${100 * hsv[1]}%`;
  $('color-target').style.top = `${100 * (1 - hsv[2])}%`;
  for (const swatch of document.querySelectorAll('.swatch')) swatch.setAttribute('aria-pressed', String(swatch.title === ink));
}

function setColor(hex) {
  if (!isHex(hex)) { updateColor(); return; }
  ink = hex.toUpperCase();
  hsv = hexToHsv(ink, hsv[0]);
  preference({ ink });
  updateColor();
}

function updateFromHsv() {
  ink = hsvToHex(...hsv);
  preference({ ink });
  updateColor();
}

function rememberColor(hex) {
  if (recent[0] === hex) return;
  recent = [hex, ...recent.filter(value => value !== hex)].slice(0, 8);
  preference({ recent });
  renderPalette();
}

function bind(id, event, handler) {
  $(id).addEventListener(event, async data => {
    try { await handler(data); } catch (error) { failure(error); }
  });
}

function filePicker(button, id, callback) {
  bind(button, 'click', () => $(id).click());
  if (callback) bind(id, 'change', async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) await callback(file);
  });
}

document.querySelectorAll('[data-route]').forEach(button => button.addEventListener('click', () => { location.hash = button.dataset.route; }));
window.addEventListener('hashchange', navigate);
window.addEventListener('pagehide', () => { measurement?.abort(); stopCamera(); device?.close(!!measurement); });
window.addEventListener('pageshow', event => {
  if (event.persisted && prefs.host && prefs.token) connectDevice(prefs.host, prefs.token).catch(failure);
});
bind('home-button', 'click', () => { location.hash = 'home'; });
bind('settings-form', 'submit', settings);
bind('discover', 'click', discover);
bind('persist', 'click', persist);
bind('language', 'change', event => { language = event.target.value; preference({ language }); translate(); });
bind('power', 'click', async () => {
  if (!device?.online) return;
  toggling = true;
  status();
  try { await device.power(!device.info.powered); } finally { toggling = false; status(); }
});
bind('camera-start', 'click', toggleCamera);
bind('measure', 'click', measure);
bind('measure-cancel', 'click', () => measurement?.abort());
bind('mapping-export', 'click', () => download(new Blob([JSON.stringify(calibration.mapping, null, 2) + '\n'], { type: 'application/json' }), 'mapping.json'));
bind('preview-export', 'click', () => download(calibration.preview, 'led-punkte.png'));
filePicker('mapping-import', 'mapping-file', async file => {
  let map;
  try { map = validateMapping(JSON.parse(await file.text())); } catch { throw new Error('mappingInvalid'); }
  await saveCalibration({ mapping: map, preview: null });
  toast('mappingSaved');
});
filePicker('preview-import', 'background-file', async file => {
  const bitmap = await decode(file);
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = fitSize(bitmap.width, bitmap.height, 1500);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  await saveCalibration({ ...calibration, preview: await imageBlob(canvas) });
  $('background-dialog').close();
  if (route === 'draw' && drawingActivated) queueLive(true);
  toast('backgroundSaved');
});
filePicker('draw-background-import', 'background-file');
filePicker('choose-picture', 'image-file', loadPicture);
bind('upload-picture', 'click', uploadPicture);
bind('undo', 'click', () => changeHistory(-1));
bind('redo', 'click', () => changeHistory(1));
bind('clear', 'click', clearDrawing);
bind('save', 'click', saveDrawing);
drawing.addEventListener('pointerdown', beginStroke);
drawing.addEventListener('pointermove', moveStroke);
['pointerup', 'pointercancel', 'lostpointercapture'].forEach(event => drawing.addEventListener(event, finishStroke));

document.querySelectorAll('[data-dialog]').forEach(button => button.addEventListener('click', () => $(button.dataset.dialog).showModal()));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); }));
brushPresets.forEach(size => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'brush-option';
  button.dataset.size = size;
  button.setAttribute('aria-label', `${size} px`);
  const dot = document.createElement('span');
  dot.className = 'brush-dot';
  dot.style.setProperty('--dot', `${4 + size / 3}px`);
  button.append(dot);
  button.addEventListener('click', () => { brush = size; preference({ brush }); updateBrush(); });
  $('brush-presets').append(button);
});
bind('brush-size', 'input', event => { brush = Number(event.target.value); preference({ brush }); updateBrush(); });
bind('background-opacity', 'input', event => { opacity = Number(event.target.value); preference({ opacity }); updateOpacity(); });
bind('hue', 'input', event => { hsv[0] = Number(event.target.value); updateFromHsv(); });
bind('hex', 'change', event => {
  const value = event.target.value.trim();
  setColor(value.startsWith('#') ? value : `#${value}`);
});
const colorArea = $('color-area');
function colorPointer(event) {
  const bounds = colorArea.getBoundingClientRect();
  hsv[1] = clamp((event.clientX - bounds.left) / bounds.width, 0, 1);
  hsv[2] = 1 - clamp((event.clientY - bounds.top) / bounds.height, 0, 1);
  updateFromHsv();
}
colorArea.addEventListener('pointerdown', event => { colorArea.setPointerCapture(event.pointerId); colorPointer(event); });
colorArea.addEventListener('pointermove', event => { if (colorArea.hasPointerCapture(event.pointerId)) colorPointer(event); });

async function initialize() {
  let current;
  try { current = address(location.host); } catch { current = ''; }
  $('address').value = prefs.host || current || DEFAULT_HOST;
  $('token').value = prefs.token || '';
  updateBrush();
  updateOpacity();
  updateColor();
  translate();
  navigate();
  try {
    const restored = await store.read('calibration');
    if (restored) calibration = { mapping: restored.mapping ? validateMapping(restored.mapping) : null, preview: restored.preview };
    applyCalibration();
    if (await navigator.storage?.persisted?.()) storageMode = 'storageGranted';
    status();
  } catch (error) { failure(error); }
  if (prefs.host && prefs.token) await connectDevice(prefs.host, prefs.token);
}

initialize().catch(failure);
