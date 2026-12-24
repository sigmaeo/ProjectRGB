const limit = (n, low, high) => Math.max(low, Math.min(high, n));

export function resizeCrop(crop, corner, x, y) {
  const next = { ...crop };
  if (corner.includes('w')) next.left = limit(x, 0, crop.right - .08);
  else next.right = limit(x, crop.left + .08, 1);
  if (corner.includes('n')) next.top = limit(y, 0, crop.bottom - .08);
  else next.bottom = limit(y, crop.top + .08, 1);
  return next;
}

export function cropStyle(crop) {
  return { left: `${crop.left * 100}%`, top: `${crop.top * 100}%`,
    width: `${(crop.right - crop.left) * 100}%`, height: `${(crop.bottom - crop.top) * 100}%` };
}

export function bindCropHandles(region, box, { getCrop, update, enabled, movable = false }) {
  let grab;
  const normalize = event => {
    const rect = region.getBoundingClientRect();
    return [(event.clientX - rect.x) / rect.width, (event.clientY - rect.y) / rect.height];
  };
  const cornerPoint = (crop, corner) => [crop[corner.includes('w') ? 'left' : 'right'],
    crop[corner.includes('n') ? 'top' : 'bottom']];

  box.addEventListener('pointerdown', event => {
    const corner = event.target.closest('[data-corner]')?.dataset.corner;
    if (!enabled() || event.button !== 0 || grab || (!corner && !movable)) return;
    const crop = getCrop();
    const [x, y] = normalize(event);
    grab = { pointer: event.pointerId, corner, crop, x, y };
    box.setPointerCapture(event.pointerId);
  });
  box.addEventListener('pointermove', event => {
    if (!enabled() || grab?.pointer !== event.pointerId) return;
    const [x, y] = normalize(event);
    const dx = x - grab.x, dy = y - grab.y;
    const { crop, corner } = grab;
    if (corner) {
      const [left, top] = cornerPoint(crop, corner);
      update(resizeCrop(crop, corner, left + dx, top + dy));
    } else {
      const shiftX = limit(dx, -crop.left, 1 - crop.right);
      const shiftY = limit(dy, -crop.top, 1 - crop.bottom);
      update({ left: crop.left + shiftX, top: crop.top + shiftY, right: crop.right + shiftX, bottom: crop.bottom + shiftY });
    }
  });
  box.addEventListener('lostpointercapture', event => { if (grab?.pointer === event.pointerId) grab = undefined; });
  box.addEventListener('keydown', event => {
    const corner = event.target.closest('[data-corner]')?.dataset.corner;
    const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = directions[event.key];
    if (!enabled() || !corner || !direction) return;
    event.preventDefault();
    const crop = getCrop();
    const [x, y] = cornerPoint(crop, corner);
    update(resizeCrop(crop, corner, x + direction[0] * .02, y + direction[1] * .02));
  });
}

export function cropPixels(crop, width, height) {
  const x = Math.round(crop.left * width), y = Math.round(crop.top * height);
  return { x, y, width: Math.round(crop.right * width) - x, height: Math.round(crop.bottom * height) - y };
}

export function fillMissingPoints(points, width, height) {
  const measured = [];
  points.forEach((point, index) => { if (point) measured.push(index); });
  if (measured.length < 2) return points;

  const filled = [...points];
  for (let i = 1; i < measured.length; i++) {
    const first = measured[i - 1], last = measured[i];
    const [x, y] = points[first];
    const [endX, endY] = points[last];
    for (let index = first + 1; index < last; index++) {
      const position = (index - first) / (last - first);
      filled[index] = [x + (endX - x) * position, y + (endY - y) * position];
    }
  }

  function extendEnd(anchor, neighbor, direction, missing) {
    if (!missing) return;
    const [x, y] = points[anchor];
    const [innerX, innerY] = points[neighbor];
    const dx = x - innerX, dy = y - innerY;
    const maxX = width - 1, maxY = height - 1;
    // Shorten the step uniformly when the extrapolated line reaches the crop edge.
    const roomX = dx === 0 ? Infinity : ((dx > 0 ? maxX : 0) - x) / dx;
    const roomY = dy === 0 ? Infinity : ((dy > 0 ? maxY : 0) - y) / dy;
    const step = Math.min(missing, roomX, roomY) / missing;
    for (let i = 1; i <= missing; i++) {
      filled[anchor + direction * i] = [limit(x + dx * (step * i), 0, maxX), limit(y + dy * (step * i), 0, maxY)];
    }
  }

  extendEnd(measured[0], measured[1], -1, measured[0]);
  const last = measured.at(-1);
  extendEnd(last, measured.at(-2), 1, points.length - 1 - last);
  return filled;
}

export function combineCameraFrames(frames) {
  const [a, b, c] = frames;
  if (!b) return a;
  const combined = new Uint8ClampedArray(a.length);
  for (let i = 0; i < combined.length; i++) {
    combined[i] = c ? a[i] + b[i] + c[i] - Math.min(a[i], b[i], c[i]) - Math.max(a[i], b[i], c[i]) :
      (a[i] + b[i] + 1) >> 1;
  }
  return combined;
}

export function grayId(gray) {
  let id = gray;
  while (gray >>= 1) id ^= gray;
  return id;
}

// Retain only the running code and confidence for each camera pixel.
export class FastDecoder {
  constructor(dark, reference, width, height, count, threshold) {
    const size = width * height;
    Object.assign(this, { dark, width, height, count, threshold, size });
    this.codes = new Uint16Array(size);
    this.confidence = new Uint8Array(size);
    this.reference = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      const p = i * 4;
      this.reference[i] = this.confidence[i] = Math.max(0, reference[p] - dark[p],
        reference[p + 1] - dark[p + 1], reference[p + 2] - dark[p + 2]);
    }
  }

  bit(bit, state, inverse) {
    for (let i = 0; i < this.size; i++) {
      if (this.confidence[i] < this.threshold) continue;
      const p = 4 * i;
      const ref = this.reference[i];
      let score;
      if (inverse) {
        score = state[p] - inverse[p] - state[p + 1] + inverse[p + 1];
      } else {
        const signal = Math.max(0, state[p] - this.dark[p], state[p + 1] - this.dark[p + 1], state[p + 2] - this.dark[p + 2]);
        score = 2 * signal - ref;
      }
      const margin = Math.abs(score);
      if (margin < Math.max(this.threshold * .65, ref * .19)) this.confidence[i] = 0;
      else {
        if (score > 0) this.codes[i] |= 1 << bit;
        this.confidence[i] = Math.min(this.confidence[i], Math.max(this.threshold, margin));
      }
    }
  }

  points() {
    const { width, height, size, count, codes, confidence, reference, threshold } = this;
    const labels = new Uint16Array(size);
    for (let i = 0; i < size; i++) {
      if (confidence[i] < threshold) continue;
      const id = grayId(codes[i]);
      if (id <= count) labels[i] = id;
    }
    const best = Array(count + 1).fill(null), second = new Float64Array(count + 1);
    const queue = new Int32Array(size);
    for (let i = 0; i < size; i++) {
      const label = labels[i];
      if (!label) continue;
      let head = 0, tail = 0, weight = 0, xSum = 0, ySum = 0;
      function add(j) {
        if (labels[j] !== label) return;
        labels[j] = 0;
        queue[tail++] = j;
        const brightness = reference[j] * confidence[j];
        weight += brightness;
        xSum += (j % width) * brightness;
        ySum += Math.floor(j / width) * brightness;
      }
      add(i);
      while (head < tail) {
        const pixel = queue[head++];
        if (pixel % width) add(pixel - 1);
        if ((pixel + 1) % width) add(pixel + 1);
        if (pixel >= width) add(pixel - width);
        if (pixel < size - width) add(pixel + width);
      }
      if (tail < 3 || tail > Math.max(25, width * height / 50)) continue;
      if (!best[label] || weight > best[label].weight) {
        second[label] = best[label]?.weight ?? 0;
        best[label] = { weight, point: [xSum / weight, ySum / weight] };
      } else second[label] = Math.max(second[label], weight);
    }
    return best.slice(1).map((region, i) => region && second[i + 1] < region.weight * .55 ? region.point : null);
  }
}
