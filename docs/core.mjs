export const DEFAULT_HOST = 'projectrgb-nanoc6.local';

export function address(value) {
  const parts = value.trim().toLowerCase().match(/^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/);
  if (!parts || (parts[2] && (+parts[2] < 1 || +parts[2] > 65535))) throw new Error('addressError');
  const host = parts[1];
  const ip = host.split('.');
  const validIP = ip.length === 4 && ip.every(part => /^(0|[1-9][0-9]{0,2})$/.test(part) && +part <= 255);
  const [a, b] = ip.map(Number);
  const localIP = validIP && (a === 10 || a === 127 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254));
  const localName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/.test(host);
  if (!localIP && !localName && host !== 'localhost') throw new Error('addressError');
  return parts[2] ? `${host}:${+parts[2]}` : host;
}

export async function discoverDevice(hosts) {
  const candidates = new Set([DEFAULT_HOST]);
  for (const host of hosts.filter(Boolean)) {
    try { candidates.add(address(host)); } catch { /* An unfinished Settings input does not affect discovery. */ }
  }
  try {
    return await Promise.any([...candidates].map(async host => {
      const response = await fetch(`http://${host}/api/device`, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(4500),
      });
      if (!response.ok) throw new Error('discoveryFail');
      const result = await response.json();
      if (result.device !== 'projectrgb' || result.version !== 1) throw new Error('discoveryFail');
      const port = host.includes(':') ? host.split(':')[1] : '';
      return result.ip && result.ip !== '0.0.0.0' ? address(result.ip + (port ? `:${port}` : '')) : host;
    }));
  } catch {
    throw new Error('discoveryFail');
  }
}

export class NanoLink {
  #pending;
  #queue = Promise.resolve();

  constructor(onClose) { this.onClose = onClose; }

  get online() { return this.socket?.readyState === WebSocket.OPEN && !!this.info; }

  async open(host, token) {
    if (!/^[\w-]{32}$/.test(token)) throw new Error('tokenError');
    const target = address(host);
    const scheme = location.protocol === 'https:' && target === location.host ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${target}/ws`);
    this.socket = socket;
    socket.addEventListener('message', event => {
      const reply = typeof event.data === 'string' ? event.data : 'ERR protocolError';
      const pending = this.#pending;
      if (!pending) return;
      if (reply === 'OK' || reply.startsWith('OK ')) pending.resolve(reply.slice(3));
      else pending.reject(new Error(reply.startsWith('ERR ') ? reply.slice(4) : 'protocolError'));
    });
    socket.addEventListener('close', () => {
      this.info = null;
      this.#pending?.reject(new Error('disconnected'));
      this.onClose?.();
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('connectionError')), 9000);
        const fail = () => { clearTimeout(timer); reject(new Error('connectionError')); };
        socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        socket.addEventListener('error', fail, { once: true });
        socket.addEventListener('close', fail, { once: true });
      });
      await this.request(`AUTH ${token}`);
      const fields = Object.fromEntries((await this.request('INFO')).split(' ').map(item => item.split('=')));
      const pixels = Number(fields.pixels);
      if (fields.protocol !== '1' || !Number.isInteger(pixels) || pixels < 1 || pixels > 512 ||
          !/^[RGBW]{3,4}$/.test(fields.order) || !/^[01]$/.test(fields.powered)) throw new Error('protocolError');
      this.info = { pixels, order: fields.order, powered: fields.powered === '1' };
      return this.info;
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  close(blackout = false) {
    if (blackout && this.online) this.socket.send('OFF');
    this.socket?.close();
  }

  request(message) {
    const operation = this.#queue.then(() => this.#send(message));
    this.#queue = operation.catch(() => {});
    return operation;
  }

  #send(message) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('disconnected');
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        finish(reject, new Error('timeout'));
        this.socket.close();
      }, 4500);
      const finish = (callback, value) => {
        clearTimeout(timeout);
        this.#pending = null;
        callback(value);
      };
      this.#pending = { resolve: value => finish(resolve, value), reject: error => finish(reject, error) };
      try { this.socket.send(message); } catch (error) { finish(reject, error); }
    });
  }

  frame(frame, save = false) {
    if (frame.length !== this.info?.pixels * 4) throw new Error('pixelMismatch');
    const packet = new Uint8Array(frame.length + 1);
    packet[0] = save ? 2 : 1;
    packet.set(frame, 1);
    return this.request(packet);
  }

  async power(enabled) {
    await this.request(`POWER ${Number(enabled)}`);
    if (this.info) this.info.powered = enabled;
  }
}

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
