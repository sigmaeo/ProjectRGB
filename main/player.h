#pragma once

#include "show.h"
#include "scene.h"

typedef struct {
    uint32_t frames;
    bool playing;
    bool powered;
} player_status_t;

esp_err_t player_init(const show_t *show);
void player_install(const show_t *show);
esp_err_t player_play(void);
esp_err_t player_live(const uint8_t frame[FRAME_BYTES]);
esp_err_t player_off(void);
esp_err_t player_power(bool enabled);
esp_err_t player_toggle_power(void);
esp_err_t player_pixel(unsigned index, const uint8_t color[4], bool solo);
esp_err_t player_patch(const uint8_t *entries, size_t count);
esp_err_t player_scene(const scene_config_t *config);
esp_err_t player_scene_update(const scene_settings_t *settings);
player_status_t player_status(void);
