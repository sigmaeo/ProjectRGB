#include "scene.h"

#include <math.h>
#include <string.h>

#define TAU 6.28318530718f

typedef struct { float r, g, b; } rgb_t;

static float unit(float value)
{
    return fminf(1, fmaxf(0, value));
}

static float smooth(float value)
{
    const float x = unit(value);
    return x * x * (3 - 2 * x);
}

static rgb_t mix(rgb_t a, rgb_t b, float weight)
{
    return (rgb_t){a.r + (b.r - a.r) * weight, a.g + (b.g - a.g) * weight, a.b + (b.b - a.b) * weight};
}

static rgb_t gradient(const rgb_t *colors, unsigned count, float position)
{
    const float at = unit(position) * (count - 1);
    const unsigned left = at < count - 1 ? (unsigned)at : count - 2;
    return mix(colors[left], colors[left + 1], at - left);
}

static float random_unit(scene_state_t *state)
{
    uint32_t bits = state->random;
    bits ^= bits << 13;
    bits ^= bits >> 17;
    bits ^= bits << 5;
    state->random = bits;
    return (bits >> 8) * (1.0f / 16777216);
}

static rgb_t hue(float at)
{
    const rgb_t colors[] = {{1, 0, 0}, {1, 1, 0}, {0, 1, 0}, {0, 1, 1}, {0, 0, 1}, {1, 0, 1}, {1, 0, 0}};
    return gradient(colors, 7, at);
}

bool scene_valid_settings(const scene_settings_t *settings)
{
    return settings->effect >= SCENE_TWINKLE && settings->effect <= SCENE_WIPE &&
        settings->brightness <= 100 && settings->controls[0] <= 100 &&
        settings->controls[1] <= 100 && settings->controls[2] <= 100;
}

void scene_reset(scene_state_t *state, const scene_config_t *config, uint32_t seed)
{
    memset(state, 0, sizeof(*state));
    state->random = seed ? seed : 1;
    if (config->settings.effect == SCENE_WIPE) {
        state->wipe.from = random_unit(state);
        state->wipe.to = fmodf(state->wipe.from + 0.24f + 0.52f * random_unit(state), 1);
    }
}

static rgb_t twinkle(scene_state_t *state, unsigned i, float density, float baseline, float dt)
{
    // Store time remaining rather than absolute time so long-running scenes keep fading smoothly.
    float remaining = state->stars[i].start - dt;
    if (remaining <= 0 && density > 0 && random_unit(state) < dt * (0.03f + 0.65f * density)) {
        state->stars[i].rise_ms = 100 + 200 * random_unit(state);
        state->stars[i].fall_ms = 500 + 1000 * random_unit(state);
        const float bright = random_unit(state);
        state->stars[i].peak = 0.30f + 0.70f * bright * bright;
        remaining = (state->stars[i].rise_ms + state->stars[i].fall_ms) * 0.001f;
    }
    state->stars[i].start = fmaxf(0, remaining);
    const rgb_t background = {0.24f * baseline, 0.43f * baseline, baseline};
    if (remaining <= 0) return background;
    const float fall = state->stars[i].fall_ms * 0.001f;
    const float rise = state->stars[i].rise_ms * 0.001f;
    const float level = state->stars[i].peak * smooth(remaining > fall ? 1 - (remaining - fall) / rise : remaining / fall);
    return mix(background, (rgb_t){0.84f, 0.90f, 1}, level);
}

static void fire_step(scene_state_t *state, unsigned count, float cooling, float sparking)
{
    uint8_t *heat = state->fire.heat;
    const unsigned loss = 3 + (35 + 125 * cooling) * 10 / count;
    for (unsigned i = 0; i < count; ++i) {
        const unsigned cool = random_unit(state) * loss;
        heat[i] = heat[i] > cool ? heat[i] - cool : 0;
    }
    for (unsigned i = count - 1; i >= 2; --i) {
        heat[i] = (heat[i - 1] + 2 * heat[i - 2]) / 3;
    }
    if (random_unit(state) < sparking) {
        const unsigned base = count < 7 ? count : 7;
        const unsigned at = random_unit(state) * base;
        const unsigned raised = heat[at] + 160 + (unsigned)(95 * random_unit(state));
        heat[at] = raised > 255 ? 255 : raised;
    }
}

static rgb_t aurora(float position, float phase, float strength)
{
    const rgb_t colors[] = {{0.02f, 0.9f, 0.2f}, {0, 0.68f, 0.65f}, {0.05f, 0.15f, 0.88f}, {0.52f, 0.02f, 0.74f}};
    const float wave = 0.50f + 0.29f * sinf(TAU * position - 2 * phase)
        + 0.21f * sinf(2 * TAU * position - 3 * phase);
    const float veil = 0.48f + 0.42f * sinf(3 * TAU * position - 4 * phase + sinf(phase));
    return mix((rgb_t){0.008f, 0.02f, 0.13f}, gradient(colors, 4, wave), 0.36f + strength * (veil - 0.26f));
}

static rgb_t pacifica(float position, float phase, float strength)
{
    const float swell = 0.5f + 0.28f * sinf(1.7f * TAU * position - phase)
        + 0.15f * sinf(3.2f * TAU * position - 2 * phase)
        + 0.07f * sinf(5.1f * TAU * position + 3 * phase);
    const rgb_t colors[] = {{0, 0.004f, 0.06f}, {0, 0.12f, 0.43f}, {0.02f, 0.70f, 0.59f}};
    const float foam = strength * smooth((swell - (0.98f - 0.32f * strength)) / 0.15f);
    return mix(gradient(colors, 3, swell), (rgb_t){0.90f, 0.97f, 1}, foam);
}

static rgb_t comet(scene_state_t *state, float position)
{
    if (state->comet.elapsed < 0) return (rgb_t){0};
    const float head = 1.28f * state->comet.elapsed / state->comet.duration;
    const float behind = head - position;
    const float core = smooth(1 - fabsf(behind) / 0.05f);
    const float trail = behind >= 0 ? 0.58f * smooth(1 - behind / 0.28f) : 0;
    return mix((rgb_t){0}, (rgb_t){0.39f + 0.61f * core, 0.59f + 0.41f * core, 1},
               state->comet.peak * fmaxf(core, trail));
}

void scene_frame(scene_state_t *state, const scene_config_t *config, float dt, uint8_t frame[FRAME_BYTES])
{
    const scene_settings_t *settings = &config->settings;
    const float a = settings->controls[0] * 0.01f, b = settings->controls[1] * 0.01f;
    const float brightness = settings->brightness * 2.55f;
    switch (settings->effect) {
    case SCENE_FIRE:
        state->fire.accumulator += dt;
        const float step = 1 / (12 + 45 * settings->controls[2] * 0.01f);
        while (state->fire.accumulator >= step) {
            fire_step(state, config->count, a, b);
            state->fire.accumulator -= step;
        }
        break;
    case SCENE_AURORA:
        state->time = fmodf(state->time + dt * (0.08f + 0.52f * a), TAU);
        break;
    case SCENE_BREATHE:
        state->time = fmodf(state->time + dt * TAU / (28 - 21 * a), 8 * TAU);
        break;
    case SCENE_PACIFICA:
        state->time = fmodf(state->time + dt * TAU / (2 + 18 * b), TAU);
        break;
    case SCENE_COMET:
        state->comet.elapsed += dt;
        if (state->comet.duration == 0 || state->comet.elapsed >= state->comet.duration) {
            state->comet.elapsed = -(0.10f + (1 - a) * (1.2f + 7 * random_unit(state)));
            state->comet.duration = 0.65f + 0.7f * random_unit(state);
            state->comet.peak = 0.35f + 0.65f * random_unit(state);
        }
        break;
    case SCENE_LARSON:
        state->time = fmodf(state->time + dt / (3.4f - 2.95f * a), 2);
        break;
    case SCENE_CHASE:
        state->time = fmodf(state->time + dt * (1.2f + 16 * a), 3);
        break;
    case SCENE_WIPE:
        state->wipe.progress += dt / (8 - 7.5f * a);
        if (state->wipe.progress >= 1.05f) {
            state->wipe.progress = 0;
            state->wipe.from = state->wipe.to;
            state->wipe.to = fmodf(state->wipe.from + 0.24f + 0.52f * random_unit(state), 1);
        }
        break;
    default:
        break;
    }
    memset(frame, 0, FRAME_BYTES);
    for (unsigned i = 0; i < config->count; ++i) {
        const float position = config->count > 1 ? (float)i / (config->count - 1) : 0;
        rgb_t color = {0};
        switch (settings->effect) {
        case SCENE_TWINKLE:
            color = twinkle(state, i, a, b, dt);
            break;
        case SCENE_FIRE: {
            const float heat = state->fire.heat[i] / 255.0f;
            color = (rgb_t){unit(3 * heat), unit(3 * heat - 1), 0.43f * unit(3 * heat - 2)};
            break;
        }
        case SCENE_AURORA:
            color = aurora(position, state->time, b);
            break;
        case SCENE_BREATHE: {
            const rgb_t colors[] = {{0.24f, 0.07f, 0.72f}, {0.12f, 0.46f, 1}, {0.17f, 0.90f, 0.62f}};
            const float pulse = 0.5f - 0.5f * cosf(state->time - 0.38f * position);
            color = mix((rgb_t){0}, gradient(colors, 3, 0.5f - 0.5f * cosf(state->time / 8)),
                        (1 - b) * 0.55f + b * pulse);
            break;
        }
        case SCENE_PACIFICA:
            color = pacifica(position, state->time, a);
            break;
        case SCENE_COMET:
            color = comet(state, position);
            break;
        case SCENE_LARSON: {
            const float head = 1 - fabsf(1 - state->time);
            const float offset = (head - position) * (state->time < 1 ? 1 : -1);
            color.r = smooth(1 - fabsf(offset) / (offset >= 0 ? 0.17f : 0.040f));
            break;
        }
        case SCENE_CHASE:
            if (i % 3 == (unsigned)state->time) color = (rgb_t){1, 0.60f, 0.18f};
            break;
        case SCENE_WIPE:
            color = hue(position <= state->wipe.progress ? state->wipe.to : state->wipe.from);
            break;
        }
        uint8_t *pixel = frame + 4 * config->order[i];
        pixel[0] = (uint8_t)(unit(color.r) * brightness + 0.5f);
        pixel[1] = (uint8_t)(unit(color.g) * brightness + 0.5f);
        pixel[2] = (uint8_t)(unit(color.b) * brightness + 0.5f);
    }
}
