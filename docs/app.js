import { LocalStore, validateMapping, sampleFrame, locatePoint, hsvToHex, hexToHsv } from './core.mjs';
import { NanoLink } from './ble.mjs';
import { FastDecoder, combineCameraFrames, cropPixels, resizeCrop } from './mapping.mjs';
import { MAX_FRAMES, MAX_FILE, MAX_MS, animationDocument, validateAnimation, packShow, filename } from './animation.mjs';
import { strings } from './strings.mjs';
import { createScenePanel } from './scenes.mjs';

const $ = id => document.getElementById(id);
const views = ['home', 'settings', 'mapping', 'load', 'draw', 'animation', 'scenes'];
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
let lastNanoStatus = '';
let calibration = { mapping: null, preview: null };
let camera = null;
let cameraTicket = 0;
let measurement = null;
const fullCrop = { left: 0, top: 0, right: 1, bottom: 1 };
let crop = { ...fullCrop };
let animation = { frames: [], loop: true };
let animationTransfer = null;
let animationMessage = '';
let animationDrag;
let lastDrawSave = Number(prefs.lastDrawSave) || 0;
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

const scenes = createScenePanel({
  getDevice: () => device,
  getMapping: () => calibration.mapping,
  blocked: () => measurement || uploading || animationTransfer,
  t, failure,
});

function mappingStats() {
  const points = calibration.mapping?.points;
  return points ? { found: points.filter(Boolean).length, total: points.length } : null;
}

function status() {
  const stats = mappingStats();
  const online = device?.online;
  $('device-badge').dataset.state = online ? 'online' : connecting ? 'busy' : 'offline';
  $('ble-unsupported').hidden = !!navigator.bluetooth;
  $('ble-last').hidden = !!online;
  $('ble-last').disabled = connecting || !navigator.bluetooth;
  $('ble-last-status').hidden = !lastNanoStatus || !!online;
  if (lastNanoStatus) $('ble-last-status').textContent = t(lastNanoStatus);
  $('ble-connect').disabled = connecting || !navigator.bluetooth;
  $('ble-scan-all').hidden = !!online;
  $('ble-scan-all').disabled = connecting || !navigator.bluetooth;
  $('ble-connect').textContent = t(online ? 'disconnect' : connecting ? 'connecting' : 'connect');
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
  $('measure').disabled = $('fast-measure').disabled = !camera || !online || !!measurement;
  $('crop-reset').disabled = !!measurement;
  $('crop-box').classList.toggle('locked', !!measurement);
  $('load-to-animation').disabled = !pictureReady;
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
  animationStatus();
  scenes.refresh();
}

function translate() {
  document.documentElement.lang = language;
  $('language').value = language;
  document.querySelectorAll('[data-t]').forEach(element => { element.textContent = t(element.dataset.t); });
  document.querySelectorAll('[data-label]').forEach(element => { element.setAttribute('aria-label', t(element.dataset.label)); });
  renderPalette();
  renderAnimation();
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

async function connectDevice(mode) {
  if (connecting) return;
  if (device?.online) { device.close(); return; }
  lastNanoStatus = '';
  connecting = true;
  const link = new NanoLink(() => { if (device === link) status(); }, () => {
    if (device !== link) return;
    if (!link.info.powered) measurement?.abort();
    status();
  });
  device = link;
  lastLiveFrame = null;
  status();
  try {
    if (mode === 'last' && prefs.lastNanoId && typeof navigator.bluetooth?.getDevices === 'function') {
      try { await link.openLast(prefs.lastNanoId); }
      catch (error) {
        lastNanoStatus = error.message;
        return;
      }
    } else {
      // The chooser must open in the original click when Chrome has no remembered grant.
      await link.open(mode === 'all');
    }
    if (link.device.id) preference({ lastNanoId: link.device.id });
    if (drawingActivated) queueLive(true);
  } finally {
    connecting = false;
    status();
    if (lastNanoStatus) $('ble-connect').focus();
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
  refreshCameraResult();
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
    scenes.release();
    await device.upload(packShow([frame], map.points.length));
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
      facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 }, frameRate: { ideal: 60 },
    } });
    if (ticket !== cameraTicket || route !== 'mapping') {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    camera = stream;
    refreshCameraResult();
    video.srcObject = stream;
    video.hidden = false;
    $('camera-placeholder').hidden = true;
    await video.play();
    if (ticket !== cameraTicket) return;
    if (!video.videoWidth || !video.videoHeight) throw new Error('cameraError');
    $('camera-stage').style.setProperty('--media-aspect', `${video.videoWidth} / ${video.videoHeight}`);
    $('camera-crop').hidden = $('crop-actions').hidden = false;
    layoutCrop();
  } catch {
    if (ticket === cameraTicket) {
      stopCamera();
      throw new Error('cameraError');
    }
  } finally {
    if (ticket === cameraTicket) status();
  }
}

function refreshCameraResult() {
  const result = $('camera-result');
  result.hidden = !!camera || !backgroundURL;
  if (backgroundURL) result.src = backgroundURL;
  else result.removeAttribute('src');
  $('camera-placeholder').hidden = !!camera || !result.hidden;
  if (!camera && calibration.viewAspect) $('camera-stage').style.setProperty('--media-aspect', calibration.viewAspect);
}

function stopCamera() {
  cameraTicket++;
  camera?.getTracks().forEach(track => track.stop());
  camera = null;
  video.srcObject = null;
  video.hidden = cameraPoints.hidden = $('camera-crop').hidden = $('crop-actions').hidden = true;
  refreshCameraResult();
  status();
}

function layoutCrop() {
  if (!camera || !video.videoWidth) return;
  const region = $('camera-crop');
  const width = video.clientWidth, height = video.clientHeight;
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  const fittedWidth = video.videoWidth * scale, fittedHeight = video.videoHeight * scale;
  Object.assign(region.style, { left: `${(width - fittedWidth) / 2}px`, top: `${(height - fittedHeight) / 2}px`,
    width: `${fittedWidth}px`, height: `${fittedHeight}px` });
  const box = { left: `${crop.left * 100}%`, top: `${crop.top * 100}%`,
    width: `${(crop.right - crop.left) * 100}%`, height: `${(crop.bottom - crop.top) * 100}%` };
  Object.assign($('crop-box').style, box);
  Object.assign(cameraPoints.style, box);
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
  if (!video.requestVideoFrameCallback) return delay(40, signal).then(() => performance.now());
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const frame = video.requestVideoFrameCallback(now => finish(resolve, now));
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

async function measure(mode) {
  if (!camera || !device?.online || measurement) return;
  const link = device;
  const controller = new AbortController();
  const signal = controller.signal;
  measurement = controller;
  const sourceWidth = video.videoWidth, sourceHeight = video.videoHeight;
  const area = cropPixels(crop, sourceWidth, sourceHeight);
  const [width, height] = fitSize(area.width, area.height, 640);
  const capture = document.createElement('canvas');
  capture.width = cameraPoints.width = width;
  capture.height = cameraPoints.height = height;
  const captureContext = capture.getContext('2d', { willReadFrequently: true });
  const markers = cameraPoints.getContext('2d');
  const settle = clamp(Number($('settle').value) || 150, 20, 1500);
  const threshold = clamp(Number($('threshold').value) || 20, 5, 200);
  const samples = Number($('camera-samples').value) === 3 ? 3 : 2;
  const total = link.info.pixels;
  const bits = Math.ceil(Math.log2(total + 1));
  const states = mode === 'slow' ? total : 2 + bits * (mode === 'temporal' ? 1 : 2);
  const progress = $('measure-progress');
  const message = $('measure-status');
  let previewBase, points, completed = false;
  const start = performance.now();
  progress.max = states;
  progress.value = 0;
  progress.hidden = message.hidden = cameraPoints.hidden = false;
  status();

  async function snapshot(wait) {
    await delay(wait, signal);
    const frames = [];
    for (let i = 0; i < samples; i++) {
      await freshFrame(signal);
      signal.throwIfAborted();
      if (video.videoWidth !== sourceWidth || video.videoHeight !== sourceHeight) throw new Error('cameraChanged');
      captureContext.drawImage(video, area.x, area.y, area.width, area.height, 0, 0, width, height);
      frames.push(captureContext.getImageData(0, 0, width, height).data);
    }
    return new ImageData(combineCameraFrames(frames), width, height);
  }

  function step(index) {
    message.textContent = t('measuringFast', { current: index + 1, total: states });
  }

  try {
    scenes.release();
    await link.beginMeasurement();
    status();
    if (mode === 'slow') {
      points = [];
      let found = 0;
      for (let index = 0; index < total; index++) {
        signal.throwIfAborted();
        message.textContent = t('measuring', { current: index + 1, total, found });
        if (index) await link.off();
        const dark = await snapshot(index ? settle : Math.max(500, settle));
        if (!index) previewBase = dark;
        await link.pixel(index);
        const lit = await snapshot(settle);
        const point = locatePoint(dark.data, lit.data, width, height, threshold);
        points.push(point);
        if (point) { markPoint(markers, point, index, width); found++; }
        progress.value = index + 1;
      }
    } else {
      let decoder, firstColor;
      async function processPhase(phase, wait) {
        step(phase);
        const frame = await snapshot(wait);
        if (phase === 0) previewBase = frame;
        else if (phase === 1) decoder = new FastDecoder(previewBase.data, frame.data, width, height, total, threshold);
        else if (mode === 'temporal') decoder.bit(phase - 2, frame.data);
        else if (phase % 2 === 0) firstColor = frame.data;
        else decoder.bit((phase - 3) / 2, firstColor, frame.data);
        progress.value = phase + 1;
      }
      if (mode === 'burst') {
        await delay(500, signal);
        const first = await freshFrame(signal);
        for (let index = 0; index < 3; index++) await freshFrame(signal);
        const interval = clamp((performance.now() - first) / 3, 16, 200);
        const period = Math.min(2500, Math.ceil(settle + (samples + 2) * interval + 35));
        await link.burst(period, states, phase => processPhase(phase, settle), signal);
      } else {
        const variant = mode === 'temporal' ? 1 : 2;
        await processPhase(0, Math.max(500, settle));
        await link.pattern(variant, 255);
        await processPhase(1, settle);
        for (let bit = 0; bit < bits; bit++) {
          signal.throwIfAborted();
          await link.pattern(variant, bit);
          await processPhase((variant === 1 ? bit : 2 * bit) + 2, settle);
          if (variant === 2) {
            await link.pattern(variant, bit, true);
            await processPhase(2 * bit + 3, settle);
          }
        }
      }
      points = decoder.points();
      points.forEach((point, index) => { if (point) markPoint(markers, point, index, width); });
    }
    signal.throwIfAborted();
    completed = true;
    const found = points.filter(Boolean).length;
    if (!found) { message.textContent = t('noneFound'); return; }
    const mapping = validateMapping({ version: 1, width, height, points });
    captureContext.putImageData(previewBase, 0, 0);
    captureContext.drawImage(cameraPoints, 0, 0, width, height);
    const preview = await imageBlob(capture);
    signal.throwIfAborted();
    await saveCalibration({ mapping, preview, viewAspect: `${sourceWidth} / ${sourceHeight}` });
    const seconds = new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format((performance.now() - start) / 1000);
    message.textContent = `${t('mappingTimed', { found, total, seconds })}${found < total ? ` · ${t('someMissing')}` : ''}`;
  } catch (error) {
    if (signal.aborted) message.textContent = t('measureCancelled');
    else { message.textContent = t(error.message); throw error; }
  } finally {
    if (link.online) await link.endMeasurement().catch(() => {});
    measurement = null;
    if (completed) stopCamera();
    else cameraPoints.hidden = true;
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
    scenes.release();
    device.off().catch(failure);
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
    const previous = lastLiveFrame;
    lastLiveFrame = frame;
    if (frame.every(channel => channel === 0)) {
      if (previous?.some(Boolean) || !previous) {
        scenes.release();
        await link.off();
      }
    } else {
      scenes.release();
      await link.frame(frame, previous);
    }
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
  const blob = await imageBlob(blackCanvas(drawing));
  lastDrawSave = Math.max(Math.floor(Date.now() / 1000) * 1000, lastDrawSave + 1000);
  preference({ lastDrawSave });
  download(blob, filename(new Date(lastDrawSave), 'RGBFrame', 'png'));
  toast('savedPng');
}

function blackCanvas(source) {
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = fitSize(source.width, source.height, 1200);
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#000';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function animationStatus() {
  const count = animation.frames.length, busy = !!animationTransfer;
  $('home-animation').textContent = count ? t('animationCount', { count }) : t('animationHint');
  $('animation-empty').hidden = !!count;
  $('animation-loop').checked = animation.loop;
  $('animation-loop').disabled = $('animation-open').disabled = busy;
  $('animation-clear').disabled = $('animation-save').disabled = !count || busy;
  const matching = device?.online && calibration.mapping?.points.length === device.info.pixels &&
    calibration.mapping.points.some(Boolean);
  $('animation-upload').disabled = !count || !matching || busy;
  $('animation-cancel').hidden = !busy;
  const message = animationMessage || (count && !matching ? !device?.online ? t('disconnected') : t('mappingRequired') : '');
  $('animation-status').hidden = !message;
  $('animation-status').textContent = message;
}

function addAnimationFrame(source) {
  if (animationTransfer) return;
  if (animation.frames.length >= MAX_FRAMES) throw new Error('animationFull');
  const image = blackCanvas(source).toDataURL('image/png');
  if (animation.frames.reduce((bytes, frame) => bytes + frame.image.length, image.length) + 128 * (animation.frames.length + 1) > MAX_FILE) {
    throw new Error('animationFull');
  }
  animation.frames.push({ image, hold: 3000, fade: 0, pause: 0 });
  animationMessage = '';
  renderAnimation();
  toast('frameAdded');
}

function moveAnimationFrame(from, to, focus = false) {
  if (animationTransfer || from === to || to < 0 || to >= animation.frames.length) return;
  const [frame] = animation.frames.splice(from, 1);
  animation.frames.splice(to, 0, frame);
  animationMessage = '';
  renderAnimation();
  if (focus) $('animation-list').children[to]?.querySelector('.frame-grip').focus();
}

function deleteAnimationFrame(index) {
  if (animationTransfer) return;
  animation.frames.splice(index, 1);
  animationMessage = '';
  renderAnimation();
}

function wireFrameGestures(row, card, grip, index) {
  grip.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    moveAnimationFrame(index, index + (event.key === 'ArrowUp' ? -1 : 1), true);
  });
  grip.addEventListener('pointerdown', event => {
    if (animationTransfer || event.button !== 0) return;
    grip.setPointerCapture(event.pointerId);
    animationDrag = { id: event.pointerId, to: index };
    row.classList.add('dragging');
  });
  grip.addEventListener('pointermove', event => {
    if (animationDrag?.id !== event.pointerId) return;
    if (event.clientY < 60) window.scrollBy(0, -16);
    if (event.clientY > window.innerHeight - 60) window.scrollBy(0, 16);
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-frame]');
    if (!target) return;
    animationDrag.to = Number(target.dataset.frame);
    $('animation-list').querySelector('.drop-target')?.classList.remove('drop-target');
    if (target !== row) target.classList.add('drop-target');
  });
  function finishDrag(event) {
    if (animationDrag?.id !== event.pointerId) return;
    const { to } = animationDrag;
    animationDrag = null;
    row.classList.remove('dragging');
    $('animation-list').querySelector('.drop-target')?.classList.remove('drop-target');
    if (event.type === 'pointerup') moveAnimationFrame(index, to);
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) grip.addEventListener(type, finishDrag);

  let swipe;
  card.addEventListener('pointerdown', event => {
    if (animationTransfer || event.pointerType !== 'touch' || event.target.closest('button,input,label')) return;
    swipe = { x: event.clientX, y: event.clientY, id: event.pointerId };
    card.setPointerCapture(event.pointerId);
  });
  card.addEventListener('pointermove', event => {
    if (swipe?.id !== event.pointerId) return;
    const dx = event.clientX - swipe.x, dy = Math.abs(event.clientY - swipe.y);
    if (dy < Math.abs(dx)) card.style.transform = `translateX(${clamp(dx, -100, 0)}px)`;
  });
  function finishSwipe(event) {
    if (swipe?.id !== event.pointerId) return;
    const remove = event.type === 'pointerup' && swipe.x - event.clientX > 82 && Math.abs(event.clientY - swipe.y) < 60;
    swipe = null;
    card.style.transform = '';
    if (remove) deleteAnimationFrame(index);
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) card.addEventListener(type, finishSwipe);
}

function renderAnimation() {
  const list = $('animation-list');
  list.replaceChildren(...animation.frames.map((frame, index) => {
    const row = document.createElement('li');
    row.dataset.frame = index;
    const card = document.createElement('article');
    card.className = 'animation-card';
    const preview = document.createElement('div');
    preview.className = 'animation-thumb';
    const image = new Image();
    image.alt = '';
    image.loading = 'lazy';
    image.src = frame.image;
    const number = document.createElement('span');
    number.textContent = t('frameNumber', { number: index + 1 });
    preview.append(image, number);
    const fields = document.createElement('div');
    fields.className = 'frame-timings';
    for (const [key, title] of [['hold', 'holdTime'], ['fade', 'fadeTime'], ['pause', 'pauseTime']]) {
      const label = document.createElement('label');
      const name = document.createElement('span');
      name.textContent = t(title);
      const input = document.createElement('input');
      input.type = 'number';
      input.inputMode = 'decimal';
      input.min = key === 'hold' ? '.001' : '0';
      input.max = MAX_MS / 1000;
      input.step = '.001';
      input.value = frame[key] / 1000;
      input.dataset.timing = key;
      input.addEventListener('change', () => {
        const valid = Number.isFinite(input.valueAsNumber);
        if (valid) frame[key] = clamp(Math.round(input.valueAsNumber * 1000), key === 'hold' ? 1 : 0, MAX_MS);
        input.value = frame[key] / 1000;
        animationMessage = '';
        animationStatus();
      });
      label.append(name, input);
      fields.append(label);
    }
    const actions = document.createElement('div');
    actions.className = 'frame-actions';
    const grip = document.createElement('button');
    grip.type = 'button';
    grip.className = 'frame-grip';
    grip.textContent = '☰';
    grip.setAttribute('aria-label', t('moveFrame', { number: index + 1 }));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'frame-delete';
    remove.textContent = '×';
    remove.setAttribute('aria-label', t('deleteFrame', { number: index + 1 }));
    remove.addEventListener('click', () => deleteAnimationFrame(index));
    actions.append(grip, remove);
    card.append(preview, fields, actions);
    row.append(card);
    wireFrameGestures(row, card, grip, index);
    return row;
  }));
  animationStatus();
}

async function uploadAnimation() {
  const map = requireMapping();
  const link = device;
  const draft = animationDocument(animation.frames, animation.loop);
  const transfer = new AbortController();
  animationTransfer = transfer;
  const signal = transfer.signal;
  animationMessage = t('uploading');
  animationStatus();
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const frames = [];
    for (const frame of draft.frames) {
      signal.throwIfAborted();
      const bitmap = await decode(await (await fetch(frame.image, { signal })).blob());
      [canvas.width, canvas.height] = fitSize(bitmap.width, bitmap.height, 1200);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
      frames.push(sampleFrame(context.getImageData(0, 0, canvas.width, canvas.height), map));
    }
    const data = packShow(frames, map.points.length, draft.frames, draft.loop);
    scenes.release();
    await link.upload(data, signal, (written, total) => {
      animationMessage = t('animationProgress', { percent: Math.floor(written / total * 100) });
      animationStatus();
    });
    if (!link.info.powered) await link.power(true);
    animationMessage = t('animationSent');
    toast('animationSent');
  } catch (error) {
    animationMessage = t(signal.aborted ? 'uploadCancelled' : error.message);
    if (!signal.aborted) throw error;
  } finally {
    animationTransfer = null;
    status();
  }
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
window.addEventListener('pagehide', () => { measurement?.abort(); animationTransfer?.abort(); stopCamera(); device?.close(); });
bind('home-button', 'click', () => { location.hash = 'home'; });
bind('ble-last', 'click', () => connectDevice('last'));
bind('ble-connect', 'click', () => connectDevice('chooser'));
bind('ble-scan-all', 'click', () => connectDevice('all'));
bind('persist', 'click', persist);
bind('language', 'change', event => { language = event.target.value; preference({ language }); translate(); });
bind('power', 'click', async () => {
  if (!device?.online) return;
  toggling = true;
  status();
  try { await device.power(!device.info.powered); } finally { toggling = false; status(); }
});
bind('camera-start', 'click', toggleCamera);
bind('measure', 'click', () => measure('slow'));
bind('fast-measure', 'click', () => $('fast-dialog').showModal());
for (const mode of ['temporal', 'colors', 'burst']) {
  bind(`fast-${mode}`, 'click', () => { $('fast-dialog').close(); return measure(mode); });
}
bind('measure-cancel', 'click', () => measurement?.abort());
bind('crop-reset', 'click', () => { crop = { ...fullCrop }; layoutCrop(); });
new ResizeObserver(layoutCrop).observe($('camera-stage'));
video.addEventListener('resize', layoutCrop);
document.querySelectorAll('[data-corner]').forEach(handle => {
  let grab;
  function move(event) {
    const rect = $('camera-crop').getBoundingClientRect();
    crop = resizeCrop(crop, handle.dataset.corner, (event.clientX - rect.x) / rect.width + grab.x,
      (event.clientY - rect.y) / rect.height + grab.y);
    layoutCrop();
  }
  handle.addEventListener('pointerdown', event => {
    if (measurement || event.button !== 0) return;
    const rect = $('camera-crop').getBoundingClientRect();
    const corner = handle.dataset.corner;
    grab = { x: crop[corner.includes('w') ? 'left' : 'right'] - (event.clientX - rect.x) / rect.width,
      y: crop[corner.includes('n') ? 'top' : 'bottom'] - (event.clientY - rect.y) / rect.height };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => { if (handle.hasPointerCapture(event.pointerId)) move(event); });
  handle.addEventListener('keydown', event => {
    const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = directions[event.key];
    if (measurement || !direction) return;
    event.preventDefault();
    const corner = handle.dataset.corner;
    const x = crop[corner.includes('w') ? 'left' : 'right'];
    const y = crop[corner.includes('n') ? 'top' : 'bottom'];
    crop = resizeCrop(crop, corner, x + direction[0] * .02, y + direction[1] * .02);
    layoutCrop();
  });
});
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
bind('load-to-animation', 'click', () => { if (pictureReady) addAnimationFrame(picture); });
bind('draw-to-animation', 'click', () => { finishStroke(); addAnimationFrame(drawing); });
bind('animation-loop', 'change', event => { animation.loop = event.target.checked; });
bind('animation-clear', 'click', () => {
  if (window.confirm(t('confirmClearAnimation'))) {
    animation.frames = [];
    animationMessage = '';
    renderAnimation();
  }
});
bind('animation-save', 'click', () => {
  const document = JSON.stringify(animationDocument(animation.frames, animation.loop));
  download(new Blob([document], { type: 'application/json' }), filename(new Date(), 'RGBAnimation', 'json'));
});
filePicker('animation-open', 'animation-file', async file => {
  if (file.size > MAX_FILE) throw new Error('animationInvalid');
  let value;
  try { value = JSON.parse(await file.text()); } catch { throw new Error('animationInvalid'); }
  animation = validateAnimation(value);
  animationMessage = '';
  renderAnimation();
});
bind('animation-upload', 'click', uploadAnimation);
bind('animation-cancel', 'click', () => animationTransfer?.abort());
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
  if ('host' in prefs || 'token' in prefs) { delete prefs.host; delete prefs.token; preference({}); }
  updateBrush();
  updateOpacity();
  updateColor();
  translate();
  navigate();
  try {
    const restored = await store.read('calibration');
    if (restored) calibration = { mapping: restored.mapping ? validateMapping(restored.mapping) : null, preview: restored.preview, viewAspect: restored.viewAspect };
    applyCalibration();
    if (await navigator.storage?.persisted?.()) storageMode = 'storageGranted';
    status();
  } catch (error) { failure(error); }
}

initialize().catch(failure);
