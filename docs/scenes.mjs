import { colormaps } from './scilab-colormaps.mjs';

const effects = [
  { id: 1, title: 'Twinkle Stars', icon: '✦', tone: 'violet', key: 'twinkle', controls: [['density', 32], ['baseline', 4, 10]] },
  { id: 2, title: 'Fire2012', icon: '♨', tone: 'amber', key: 'fire', controls: [['cooling', 45], ['sparking', 48], ['speed', 45]] },
  { id: 3, title: 'Aurora', icon: '≋', tone: 'mint', key: 'aurora', controls: [['speed', 28], ['strength', 72]] },
  { id: 4, title: 'Breathe', icon: '◉', tone: 'violet', key: 'breathe', controls: [['speed', 26], ['strength', 90]] },
  { id: 5, title: 'Pacifica', icon: '≈', tone: 'slate', key: 'pacifica', controls: [['waveStrength', 58], ['wavePeriod', 10, 20, 2]] },
  { id: 6, title: 'Comet', icon: '☄', tone: 'slate', key: 'comet', controls: [['frequency', 43]] },
  { id: 7, title: 'Larson Scanner', icon: '◂•▸', tone: 'amber', key: 'larson', controls: [['speed', 38]] },
  { id: 8, title: 'Theater Chase', icon: '⠿', tone: 'mint', key: 'chase', controls: [['speed', 28]] },
  { id: 9, title: 'Color Wipe', icon: '▰', tone: 'violet', key: 'wipe', controls: [['speed', 48]] },
];

export function sceneOrder(pixels, mapping, axis, reverse) {
  const order = Array.from({ length: pixels }, (_, led) => led);
  if (axis !== 'strip') {
    if (!mapping?.points.some(Boolean)) throw new Error('mappingRequired');
    if (mapping.points.length !== pixels) throw new Error('pixelMismatch');
    const points = mapping.points;
    const mapped = order.filter(led => points[led]);
    mapped.sort((a, b) => axis === 'vertical' ? points[b][1] - points[a][1] : points[a][0] - points[b][0]);
    return reverse ? mapped.reverse() : mapped;
  }
  return reverse ? order.reverse() : order;
}

function colorStops(map) {
  return map.hex.match(/.{6}/g).map(hex => '#' + hex);
}

export function colormapFrame(map, order, pixels, brightness) {
  const colors = colorStops(map).map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
  const frame = new Uint8Array(pixels * 4);
  order.forEach((led, i) => {
    const at = i * (colors.length - 1) / Math.max(1, order.length - 1);
    const left = Math.floor(at), right = Math.min(left + 1, colors.length - 1);
    const color = map.discrete ? colors[i % colors.length] :
      colors[left].map((component, ch) => component + (colors[right][ch] - component) * (at - left));
    color.forEach((component, ch) => { frame[4 * led + ch] = Math.round(component * brightness / 100); });
  });
  return frame;
}

export function createScenePanel({ getDevice, getMapping, blocked, t, failure }) {
  const $ = id => document.getElementById(id);
  const sliders = new Map(), buttons = new Map();
  const axes = [...document.querySelectorAll('[data-scene-axis]')];
  const paletteSend = $('scene-colormap-send');
  const brightness = $('scene-brightness');
  let axis = 'strip', reverse = false, palette = 0;
  let selected, active, requested, timer, running = false, owner;

  function node(tag, className, content) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content) element.textContent = content;
    return element;
  }

  function renderPalette() {
    const map = colormaps[palette];
    const colors = colorStops(map);
    const stops = map.discrete ? colors.map((color, i) => `${color} ${100 * i / colors.length}% ${100 * (i + 1) / colors.length}%`) : colors;
    $('scene-colormap-name').textContent = map.name;
    $('scene-colormap-preview').style.backgroundImage = `linear-gradient(90deg, ${[...stops, ...(stops.length === 1 ? stops : [])].join(', ')})`;
    refresh();
  }

  function refresh() {
    const link = getDevice();
    if (owner && (owner !== link || !link?.online)) release();
    const mapping = getMapping();
    const available = !!link?.online && !blocked();
    const mapped = axis === 'strip' || mapping?.points.some(Boolean) && mapping.points.length === link?.info?.pixels;
    const status = $('scene-status');
    const message = !link?.online ? 'disconnected' : blocked() ? 'sceneBusy' : !mapped ?
      mapping?.points.some(Boolean) ? 'pixelMismatch' : 'sceneMapping' : !link.info.powered ? 'scenePoweredOff' : '';
    status.hidden = !message;
    if (message) status.textContent = t(message);
    for (const [effect, button] of buttons) {
      button.disabled = !available || !mapped;
      button.setAttribute('aria-pressed', String(active?.effect === effect));
    }
    paletteSend.disabled = !available || !mapped;
    paletteSend.closest('article').classList.toggle('is-active', active?.palette === palette);
    for (const button of axes) button.setAttribute('aria-pressed', String(axis === button.dataset.sceneAxis));
    $('scene-reverse').setAttribute('aria-checked', String(reverse));
    const direction = { vertical: ['sceneUp', 'sceneDown'], horizontal: ['sceneRight', 'sceneLeft'], strip: ['sceneAscending', 'sceneDescending'] };
    $('scene-direction-text').textContent = t(direction[axis][Number(reverse)]);
  }

  function release() {
    selected = active = requested = owner = undefined;
    clearTimeout(timer);
  }

  async function send() {
    if (running) return;
    running = true;
    try {
      while (requested) {
        const request = requested;
        requested = undefined;
        const { link, effect, palette, order, level, controls } = request;
        const sameOrder = active?.order.length === order.length && order.every((led, i) => led === active.order[i]);
        try {
          if (effect && !request.start && active?.effect === effect && sameOrder) {
            await link.updateScene(effect, level, controls);
          } else if (effect) {
            await link.scene(effect, level, controls, order);
          } else {
            await link.frame(colormapFrame(colormaps[palette], order, link.info.pixels, level));
          }
          if (owner === link && link.online) active = request;
        } catch (error) {
          if (owner === link) {
            active = undefined;
            if (!requested) selected = undefined;
            failure(error);
          }
        }
        refresh();
      }
    } finally { running = false; }
  }

  function queue(start = false) {
    clearTimeout(timer);
    const link = getDevice();
    if (!selected || !link?.online || blocked()) return;
    try {
      const { effect, palette } = selected;
      const order = sceneOrder(link.info.pixels, getMapping(), axis, reverse);
      const controls = [0, 0, 0];
      sliders.get(effect)?.forEach((input, i) => {
        const value = Number(input.value);
        controls[i] = input.dataset.unit === 'seconds' ? Math.round((value - 2) * 100 / 18) : value;
      });
      requested = { link, effect, palette, order, controls, level: Number(brightness.value),
        start: start || requested?.start && requested.effect === effect };
      owner = link;
      send();
    } catch (error) { failure(error); }
  }

  function live() {
    clearTimeout(timer);
    if (selected) timer = setTimeout(queue, 70);
  }

  function select(selection) {
    selected = selection;
    queue(true);
  }

  const list = $('scene-list');
  for (const effect of effects) {
    const tile = node('article', 'scene-tile');
    const button = node('button', 'scene-activate');
    button.type = 'button';
    const icon = node('span', `card-icon ${effect.tone}`, effect.icon);
    icon.setAttribute('aria-hidden', 'true');
    const text = node('span', 'scene-title');
    const title = node('strong', '', effect.title);
    const description = node('small');
    description.dataset.t = 'effect_' + effect.key;
    text.append(title, description);
    const play = node('span', 'scene-play', '▷');
    play.setAttribute('aria-hidden', 'true');
    button.append(icon, text, play);
    button.addEventListener('click', () => select({ effect: effect.id }));
    buttons.set(effect.id, button);
    const settings = node('div', 'scene-tuning');
    const controls = effect.controls.map(([key, initial, max = 100, min = 0]) => {
      const input = node('input');
      input.type = 'range';
      input.id = `scene-${effect.id}-${key}`;
      input.min = min;
      input.max = max;
      input.value = initial;
      const unit = key === 'wavePeriod' ? ' s' : ' %';
      if (key === 'wavePeriod') input.dataset.unit = 'seconds';
      const label = node('label', 'range-label');
      label.htmlFor = input.id;
      const caption = node('span');
      caption.dataset.t = 'effect_' + key;
      const output = node('output', '', initial + unit);
      output.setAttribute('for', input.id);
      label.append(caption, output);
      settings.append(label, input);
      input.addEventListener('input', () => {
        output.value = input.value + unit;
        if (selected?.effect === effect.id) live();
      });
      return input;
    });
    sliders.set(effect.id, controls);
    tile.append(button, settings);
    list.append(tile);
  }
  brightness.addEventListener('input', () => {
    $('scene-brightness-value').value = brightness.value + ' %';
    live();
  });
  $('scene-reverse').addEventListener('click', () => { reverse = !reverse; refresh(); queue(); });
  for (const button of axes) {
    button.addEventListener('click', () => { axis = button.dataset.sceneAxis; refresh(); queue(); });
  }
  const browse = change => {
    palette = (palette + change + colormaps.length) % colormaps.length;
    renderPalette();
  };
  $('scene-colormap-back').addEventListener('click', () => browse(-1));
  $('scene-colormap-next').addEventListener('click', () => browse(1));
  paletteSend.addEventListener('click', () => select({ palette }));
  renderPalette();
  return { refresh, release };
}
