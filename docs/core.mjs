export function validateMapping(map) {
  if (!map || map.version !== 1 || ![map.width, map.height].every(n => Number.isInteger(n) && n >= 2 && n <= 32768) ||
      !Array.isArray(map.points) || map.points.length < 1 || map.points.length > 512 ||
      map.points.some(p => p !== null && (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite) ||
        p[0] < 0 || p[0] > map.width - 1 || p[1] < 0 || p[1] > map.height - 1))) throw new Error('mappingInvalid');
  return { version: 1, width: map.width, height: map.height, points: map.points };
}

export function sampleFrame({ data, width, height }, mapping) {
  const frame = new Uint8Array(mapping.points.length * 4);
  mapping.points.forEach((point, index) => {
    if (!point) return;
    const x = point[0] * (width - 1) / (mapping.width - 1);
    const y = point[1] * (height - 1) / (mapping.height - 1);
    const x0 = Math.floor(x), x1 = Math.min(width - 1, x0 + 1);
    const y0 = Math.floor(y), y1 = Math.min(height - 1, y0 + 1);
    const xf = x - x0, yf = y - y0;
    const offsets = [4 * (width * y0 + x0), 4 * (width * y0 + x1), 4 * (width * y1 + x0), 4 * (width * y1 + x1)];
    const weights = [(1 - xf) * (1 - yf), xf * (1 - yf), (1 - xf) * yf, xf * yf];
    for (let channel = 0; channel < 3; channel++) {
      frame[index * 4 + channel] = Math.round(offsets.reduce((sum, offset, i) =>
        sum + data[offset + channel] * data[offset + 3] * weights[i] / 255, 0));
    }
  });
  return frame;
}

export function locatePoint(dark, lit, width, height, minSignal) {
  const size = width * height;
  const difference = new Uint8Array(size);
  const horizontal = new Uint8Array(size);
  const signal = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const p = i * 4;
    difference[i] = Math.max(0, lit[p] - dark[p], lit[p + 1] - dark[p + 1], lit[p + 2] - dark[p + 2]);
  }
  let peak = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      horizontal[i] = (difference[x ? i - 1 : i] + 2 * difference[i] + difference[x + 1 < width ? i + 1 : i] + 2) >> 2;
    }
  }
  for (let i = 0; i < size; i++) {
    const level = (horizontal[i >= width ? i - width : i] + 2 * horizontal[i] +
      horizontal[i + width < size ? i + width : i] + 2) >> 2;
    signal[i] = level;
    peak = Math.max(peak, level);
  }
  if (peak < minSignal) return null;
  const cutoff = Math.ceil(Math.max(minSignal * .55, peak * .36));
  const maxArea = Math.max(25, size / 50);
  const queue = new Int32Array(size);
  let best = null, secondWeight = 0;
  for (let i = 0; i < size; i++) {
    if (signal[i] < cutoff) continue;
    let tail = 0, head = 0, weight = 0, xSum = 0, ySum = 0, max = 0;
    const visit = j => {
      const brightness = signal[j];
      if (brightness < cutoff) return;
      signal[j] = 0;
      queue[tail++] = j;
      weight += brightness;
      xSum += (j % width) * brightness;
      ySum += Math.floor(j / width) * brightness;
      max = Math.max(max, brightness);
    };
    visit(i);
    while (head < tail) {
      const j = queue[head++];
      if (j % width) visit(j - 1);
      if ((j + 1) % width) visit(j + 1);
      if (j >= width) visit(j - width);
      if (j < size - width) visit(j + width);
    }
    if (tail < 3 || tail > maxArea || max < minSignal) continue;
    if (!best || weight > best.weight) {
      secondWeight = best?.weight ?? 0;
      best = { weight, x: xSum / weight, y: ySum / weight };
    } else {
      secondWeight = Math.max(secondWeight, weight);
    }
  }
  return best && secondWeight < best.weight * .55 ? [best.x, best.y] : null;
}

export function hsvToHex(h, s, v) {
  return '#' + [5, 3, 1].map(n => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, '0');
  }).join('').toUpperCase();
}

export function hexToHsv(hex, hue = 0) {
  const [r, g, b] = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
  const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
  if (delta) {
    const sector = max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
    hue = (60 * sector + 360) % 360;
  }
  return [hue, max ? delta / max : 0, max];
}

export class LocalStore {
  #database;

  async #open() {
    this.#database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('projectrgb', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      request.onerror = () => reject(new Error('storageError'));
      request.onsuccess = () => resolve(request.result);
    });
    return this.#database;
  }

  async read(key) { return this.#run('readonly', store => store.get(key)); }
  async write(key, data) { await this.#run('readwrite', store => store.put(data, key)); }

  async #run(mode, operation) {
    const database = await this.#open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('files', mode);
      const request = operation(transaction.objectStore('files'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(new Error('storageError'));
    });
  }
}
