const limit = (n, low, high) => Math.max(low, Math.min(high, n));

export function resizeCrop(crop, corner, x, y) {
  const next = { ...crop };
  if (corner.includes('w')) next.left = limit(x, 0, crop.right - .08);
  else next.right = limit(x, crop.left + .08, 1);
  if (corner.includes('n')) next.top = limit(y, 0, crop.bottom - .08);
  else next.bottom = limit(y, crop.top + .08, 1);
  return next;
}

export function cropPixels(crop, width, height) {
  const x = Math.round(crop.left * width), y = Math.round(crop.top * height);
  return { x, y, width: Math.round(crop.right * width) - x, height: Math.round(crop.bottom * height) - y };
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
