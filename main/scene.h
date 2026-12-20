#pragma once

#include "strip.h"
#include <stdbool.h>

typedef enum {
    SCENE_TWINKLE = 1,
    SCENE_FIRE,
    SCENE_AURORA,
    SCENE_BREATHE,
    SCENE_PACIFICA,
    SCENE_COMET,
    SCENE_LARSON,
    SCENE_CHASE,
    SCENE_WIPE,
} scene_effect_t;

typedef struct {
    uint8_t effect;
    uint8_t brightness;
    uint8_t controls[3];
} scene_settings_t;

typedef struct {
    scene_settings_t settings;
    uint16_t count;
    uint16_t order[PIXEL_COUNT];
} scene_config_t;

typedef struct {
    uint32_t random;
    float time;
    union {
        struct {
            float start;
            uint16_t rise_ms, fall_ms;
            float peak;
        } stars[PIXEL_COUNT];
        struct {
            uint8_t heat[PIXEL_COUNT];
            float accumulator;
        } fire;
        struct {
            float elapsed, peak, duration;
        } comet;
        struct {
            float progress, from, to;
        } wipe;
    };
} scene_state_t;

bool scene_valid_settings(const scene_settings_t *settings);
void scene_reset(scene_state_t *state, const scene_config_t *config, uint32_t seed);
void scene_frame(scene_state_t *state, const scene_config_t *config, float dt, uint8_t frame[FRAME_BYTES]);
