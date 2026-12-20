export const MAX_FRAMES = 300;
export const MAX_FILE = 48 * 1024 * 1024;
export const MAX_MS = 86400000;
const FORMAT = 'projectrgb-animation';

export function filename(date, label, extension) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(date.getDate())}_${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}_${label}.${extension}`;
}

export function animationDocument(frames, loop) {
  return { format: FORMAT, version: 1, loop, frames: frames.map(({ image, hold, fade, pause }) => ({ image, hold, fade, pause })) };
}

export function validateAnimation(value) {
  const frames = value?.frames;
  if (value?.format !== FORMAT || value.version !== 1 || typeof value.loop !== 'boolean' || !Array.isArray(frames) ||
      frames.length > MAX_FRAMES || frames.some(frame => !frame ||
        !/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i.test(frame.image) ||
        !validTime(frame.hold, 1) || !validTime(frame.fade) || !validTime(frame.pause)) ||
      frames.reduce((length, frame) => length + frame.image.length, 0) > MAX_FILE) throw new Error('animationInvalid');
  return animationDocument(frames, value.loop);
}

function validTime(value, min = 0) { return Number.isInteger(value) && value >= min && value <= MAX_MS; }

function checksum(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    if (i >= 32 && i < 36) continue;
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function packShow(frames, pixels, timings = [], loop = false) {
  const ops = [];
  timings.forEach((frame, i) => {
    const previous = i ? timings[i - 1] : loop ? timings.at(-1) : null;
    ops.push([1, i, frame.hold, previous?.fade ?? 0]);
    if (frame.pause) ops.push([2, frame.pause, frame.fade, 0]);
  });
  const output = new Uint8Array(36 + ops.length * 16 + frames.length * pixels * 4);
  output.set([82, 71, 83, 49]); // RGS1
  const data = new DataView(output.buffer);
  data.setUint16(4, 1, true);
  data.setUint16(6, pixels, true);
  [frames.length, ops.length, 1000, 0, 0, Number(loop)].forEach((value, i) => data.setUint32(8 + i * 4, value, true));
  let offset = 36;
  for (const op of ops) for (const value of op) { data.setUint32(offset, value, true); offset += 4; }
  for (const frame of frames) { output.set(frame, offset); offset += frame.length; }
  data.setUint32(32, checksum(output), true);
  return output;
}
