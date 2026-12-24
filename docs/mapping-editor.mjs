import { validateMapping } from './core.mjs';
import { bindCropHandles, cropStyle } from './mapping.mjs';

const markerColors = {
  measured: ['#70ff9e', '#bbffc9'],
  estimated: ['#ffd086', '#ffe4b9'],
  selected: ['#ff4d58', '#ffb9be'],
};

export function markPoint(context, [x, y], index, width, tone = 'measured') {
  const dot = Math.max(3, width / 135);
  const [ring, text] = markerColors[tone];
  context.beginPath();
  context.arc(x, y, dot, 0, Math.PI * 2);
  context.strokeStyle = '#0a1c10';
  context.lineWidth = 3.5;
  context.stroke();
  context.strokeStyle = ring;
  context.lineWidth = tone === 'selected' ? 2.4 : 1.6;
  context.stroke();
  context.font = `600 ${Math.max(9, dot * 2.8)}px system-ui`;
  context.textBaseline = 'middle';
  context.lineWidth = 2.5;
  context.strokeStyle = '#0a1c10';
  context.fillStyle = text;
  context.strokeText(index, x + dot + 2, Math.max(7, y - dot - 2));
  context.fillText(index, x + dot + 2, Math.max(7, y - dot - 2));
}

export function createMappingEditor({ getCalibration, decode, toPng, save, startFeedback, change, t, failure }) {
  const $ = id => document.getElementById(id);
  const stage = $('camera-stage'), region = $('correction-image'), box = $('correction-box');
  const canvas = $('correction-canvas'), context = canvas.getContext('2d');
  const start = $('correction-start'), controls = $('correction-actions'), hint = $('correction-hint');
  const ok = $('correction-ok'), cancel = $('correction-cancel');
  let state, grab;

  function refresh(available) {
    const calibration = getCalibration();
    start.hidden = !available || !!state || !calibration.source || !calibration.mapping?.points.some(Boolean);
    controls.hidden = !state;
    region.hidden = !state;
    box.hidden = !state || !!state.area;
    canvas.hidden = !state?.area;
    if (!state) return;
    ok.disabled = !state.image || state.saving || (!!state.area && state.index === undefined);
    cancel.disabled = state.saving;
    cancel.textContent = t(state.area ? 'cancel' : 'correctionFinish');
    const key = !state.area ? 'correctionCrop' : state.index === undefined ? 'correctionPick' : 'correctionDrag';
    const text = t(key, { index: state.index });
    if (hint.textContent !== text) hint.textContent = text;
  }

  function bounds() {
    const { width, height } = state.calibration.mapping;
    return state.area ?? { x: 0, y: 0, width, height };
  }

  function project([x, y], area, width, height) {
    return [(x - area.x) * width / area.width, (y - area.y) * height / area.height];
  }

  function visible(point, area) {
    return point && point[0] >= area.x && point[0] <= area.x + area.width &&
      point[1] >= area.y && point[1] <= area.y + area.height;
  }

  function draw() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const dpr = window.devicePixelRatio || 1;
    const pixelsWide = Math.round(width * dpr), pixelsHigh = Math.round(height * dpr);
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
    }
    context.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
    const area = state.area;
    context.drawImage(state.image, area.x, area.y, area.width, area.height, 0, 0, width, height);
    const { mapping, estimated } = state.calibration;
    mapping.points.forEach((point, index) => {
      if (index !== state.index && visible(point, area)) {
        markPoint(context, project(point, area, width, height), index, width, estimated.includes(index) ? 'estimated' : 'measured');
      }
    });
    if (state.position) markPoint(context, project(state.position, area, width, height), state.index, width, 'selected');
  }

  function layout() {
    if (!state) return;
    const area = bounds();
    const scale = Math.min(stage.clientWidth / area.width, stage.clientHeight / area.height);
    const width = area.width * scale, height = area.height * scale;
    Object.assign(region.style, { left: `${(stage.clientWidth - width) / 2}px`, top: `${(stage.clientHeight - height) / 2}px`,
      width: `${width}px`, height: `${height}px` });
    if (state.area) draw();
    else Object.assign(box.style, cropStyle(state.crop));
  }

  function endFeedback(session, confirmedIndex) {
    const feedback = session.feedback;
    session.feedback = undefined;
    return feedback?.end(confirmedIndex);
  }

  function close(restoreFocus = false) {
    if (!state) return;
    endFeedback(state);
    state.image?.close();
    state = grab = undefined;
    change();
    if (restoreFocus && !start.hidden) start.focus({ preventScroll: true });
  }

  async function returnToCrop(session, confirmedIndex) {
    await endFeedback(session, confirmedIndex);
    if (state !== session) return;
    session.calibration = getCalibration();
    session.area = session.index = session.position = grab = undefined;
    session.saving = false;
    change();
    layout();
  }

  async function open() {
    const session = { calibration: getCalibration(), crop: { left: .18, top: .18, right: .82, bottom: .82 } };
    state = session;
    change();
    layout();
    try {
      const image = await decode(session.calibration.source);
      if (state !== session) { image.close(); return; }
      session.image = image;
      change();
    } catch (error) {
      if (state === session) { close(true); failure(error); }
    }
  }

  function positionChanged(session) {
    const original = session.calibration.mapping.points[session.index];
    return original && (original[0] !== session.position[0] || original[1] !== session.position[1]);
  }

  async function confirm() {
    const session = state;
    if (!session?.image || session.saving) return;
    const { calibration: original, crop } = session;
    const { mapping } = original;
    if (!session.area) {
      session.area = { x: crop.left * mapping.width, y: crop.top * mapping.height,
        width: (crop.right - crop.left) * mapping.width, height: (crop.bottom - crop.top) * mapping.height };
      change();
      layout();
      return;
    }
    if (session.index === undefined) return;
    session.saving = true;
    change();
    if (!positionChanged(session)) {
      await returnToCrop(session, session.index);
      return;
    }
    let confirmed = false;
    try {
      const points = [...mapping.points];
      points[session.index] = session.position;
      const corrected = validateMapping({ ...mapping, points });
      const estimated = original.estimated.filter(index => index !== session.index);
      const output = document.createElement('canvas');
      output.width = mapping.width;
      output.height = mapping.height;
      const drawing = output.getContext('2d');
      drawing.drawImage(session.image, 0, 0);
      const approximated = new Set(estimated);
      points.forEach((point, index) => {
        if (point) markPoint(drawing, point, index, mapping.width, approximated.has(index) ? 'estimated' : 'measured');
      });
      const preview = await toPng(output);
      if (state !== session || getCalibration() !== original) return;
      await save({ ...original, mapping: corrected, estimated, preview }, session.index);
      confirmed = true;
    } catch (error) {
      if (state === session) failure(error);
    } finally {
      if (state === session) await returnToCrop(session, confirmed ? session.index : undefined);
    }
  }

  function select(index) {
    state.index = index;
    const { points } = state.calibration.mapping;
    state.position = points[index];
    state.feedback ??= startFeedback(points.length);
    state.feedback?.select(index);
  }

  bindCropHandles(region, box, {
    getCrop: () => state.crop, update: crop => { state.crop = crop; layout(); },
    enabled: () => !!state && !state.area, movable: true,
  });
  new ResizeObserver(layout).observe(stage);
  start.addEventListener('click', open);
  ok.addEventListener('click', confirm);
  cancel.addEventListener('click', async () => {
    const session = state;
    if (!session || session.saving) return;
    if (!session.area) { close(true); return; }
    session.saving = true;
    change();
    await returnToCrop(session);
  });

  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !state?.area || state.saving || grab) return;
    const rect = canvas.getBoundingClientRect();
    const cursor = [event.clientX - rect.x, event.clientY - rect.y];
    const { area, calibration: { mapping }, position, index: selected } = state;
    const distance = point => {
      const [x, y] = project(point, area, rect.width, rect.height);
      return Math.hypot(x - cursor[0], y - cursor[1]);
    };
    let index = selected;
    const onSelection = position && distance(position) <= 23;
    if (!onSelection) {
      if (positionChanged(state)) return;
      let nearest = 23;
      index = undefined;
      mapping.points.forEach((point, led) => {
        if (!visible(point, area)) return;
        const offset = distance(point);
        if (offset >= nearest) return;
        nearest = offset;
        index = led;
      });
      if (index === undefined) return;
      select(index);
    }
    grab = { pointer: event.pointerId, x: event.clientX, y: event.clientY, position: state.position, onSelection, moved: false };
    canvas.setPointerCapture(event.pointerId);
    change();
    draw();
  });

  canvas.addEventListener('pointermove', event => {
    if (!state || grab?.pointer !== event.pointerId) return;
    const dx = event.clientX - grab.x, dy = event.clientY - grab.y;
    if (!grab.moved && Math.hypot(dx, dy) < 3) return;
    grab.moved = true;
    const rect = canvas.getBoundingClientRect();
    const { area, calibration: { mapping } } = state;
    const [x, y] = grab.position;
    state.position = [
      Math.max(area.x, Math.min(x + dx * area.width / rect.width, area.x + area.width, mapping.width - 1)),
      Math.max(area.y, Math.min(y + dy * area.height / rect.height, area.y + area.height, mapping.height - 1)),
    ];
    draw();
  });

  canvas.addEventListener('pointerup', event => {
    if (!state || grab?.pointer !== event.pointerId || grab.moved || !grab.onSelection || positionChanged(state)) return;
    // Repeated taps make markers at nearly identical positions individually selectable.
    const rect = canvas.getBoundingClientRect();
    const { area, position, calibration: { mapping } } = state;
    const [x, y] = project(position, area, rect.width, rect.height);
    const overlapping = [];
    mapping.points.forEach((point, index) => {
      if (!visible(point, area)) return;
      const [px, py] = project(point, area, rect.width, rect.height);
      if (Math.hypot(px - x, py - y) <= 5) overlapping.push(index);
    });
    if (overlapping.length < 2) return;
    select(overlapping[(overlapping.indexOf(state.index) + 1) % overlapping.length]);
    change();
    draw();
  });
  canvas.addEventListener('lostpointercapture', event => { if (grab?.pointer === event.pointerId) grab = undefined; });

  return { refresh, close, get active() { return !!state; }, get zoomed() { return !!state?.area; } };
}
