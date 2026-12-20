#include "player.h"

#include <string.h>
#include "ble.h"
#include "board.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define FADE_STEP_US 5000
#define SCENE_STEP_US 25000

typedef struct {
    show_t show;
    uint32_t revision;
    uint8_t from[FRAME_BYTES];
    uint8_t target[FRAME_BYTES];
    uint8_t blend[FRAME_BYTES];
} playback_t;

static SemaphoreHandle_t lock;
static TaskHandle_t task;
static show_t saved_show;
static scene_config_t active_scene;
static uint32_t revision;
static bool playing;
static bool powered = true;
static bool restart_on_power;
static uint8_t visible[FRAME_BYTES];
static const uint8_t black[FRAME_BYTES];

static esp_err_t draw(const uint8_t next[FRAME_BYTES])
{
    if (memcmp(visible, next, FRAME_BYTES) == 0) {
        return ESP_OK;
    }
    const esp_err_t err = powered ? strip_send(next) : ESP_OK;
    if (err == ESP_OK) {
        memcpy(visible, next, FRAME_BYTES);
    }
    return err;
}

static bool render(const playback_t *playback, const uint8_t frame[FRAME_BYTES])
{
    xSemaphoreTake(lock, portMAX_DELAY);
    const bool ok = revision == playback->revision && draw(frame) == ESP_OK;
    xSemaphoreGive(lock);
    return ok;
}

static bool wait_until(const playback_t *playback, int64_t deadline)
{
    for (;;) {
        xSemaphoreTake(lock, portMAX_DELAY);
        const bool current = revision == playback->revision;
        xSemaphoreGive(lock);
        if (!current) {
            return false;
        }
        const int64_t remaining = deadline - esp_timer_get_time();
        if (remaining <= 0) {
            return true;
        }
        const uint64_t ticks = ((uint64_t)remaining * configTICK_RATE_HZ + 999999) / 1000000;
        ulTaskNotifyTake(pdTRUE, (TickType_t)ticks);
    }
}

static bool transition(playback_t *playback, const uint8_t *target, uint32_t fade_ms, uint32_t hold_ms)
{
    if (fade_ms && memcmp(playback->from, target, FRAME_BYTES) != 0) {
        const int64_t start = esp_timer_get_time();
        const int64_t duration = (int64_t)fade_ms * 1000;
        for (int64_t next = FADE_STEP_US; next < duration;) {
            if (!wait_until(playback, start + next)) {
                return false;
            }
            const int64_t elapsed = esp_timer_get_time() - start;
            if (elapsed >= duration) {
                break;
            }
            const int32_t weight = (elapsed * 65536) / duration;
            for (size_t byte = 0; byte < FRAME_BYTES; ++byte) {
                const int32_t from = playback->from[byte];
                playback->blend[byte] = (from * (65536 - weight) + target[byte] * weight + 32768) >> 16;
            }
            if (!render(playback, playback->blend)) {
                return false;
            }
            next = (elapsed / FADE_STEP_US + 1) * FADE_STEP_US;
        }
        if (!wait_until(playback, start + duration)) {
            return false;
        }
    } else if (fade_ms && !wait_until(playback, esp_timer_get_time() + (int64_t)fade_ms * 1000)) {
        return false;
    }

    if (!render(playback, target)) {
        return false;
    }
    memcpy(playback->from, target, FRAME_BYTES);
    return wait_until(playback, esp_timer_get_time() + (int64_t)hold_ms * 1000);
}

static bool display_frame(playback_t *playback, uint32_t index, uint32_t fade_ms, uint32_t hold_ms)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    const bool ok = revision == playback->revision &&
                    show_read_frame(&playback->show, index, playback->target) == ESP_OK;
    xSemaphoreGive(lock);
    return ok && transition(playback, playback->target, fade_ms, hold_ms);
}

static void play_all(playback_t *playback)
{
    const show_t *show = &playback->show;
    if (show->frames == 1 && !show->pause_ms) {
        display_frame(playback, 0, 0, show->hold_ms);
        return;
    }
    uint32_t fade = 0;
    do {
        for (uint32_t index = 0; index < show->frames; ++index) {
            if (!display_frame(playback, index, fade, show->hold_ms)) {
                return;
            }
            fade = show->fade_ms;
            if (show->pause_ms && !transition(playback, black, fade, show->pause_ms)) {
                return;
            }
        }
    } while (show->loop);
}

static void play_script(playback_t *playback)
{
    struct {
        uint32_t start;
        uint32_t left;
    } repeats[SHOW_LOOP_DEPTH];
    unsigned depth = 0;
    uint32_t fade_in = 0;
    do {
        for (uint32_t pc = 0; pc < playback->show.ops; ++pc) {
            show_op_t op;
            xSemaphoreTake(lock, portMAX_DELAY);
            const bool ok = revision == playback->revision && show_read_op(&playback->show, pc, &op) == ESP_OK;
            xSemaphoreGive(lock);
            if (!ok) {
                return;
            }
            switch (op.type) {
            case SHOW_FRAME:
                if (!display_frame(playback, op.frame_or_duration,
                                   op.fade == FADE_INHERIT ? fade_in : op.fade, op.hold_or_fade)) {
                    return;
                }
                fade_in = 0;
                break;
            case SHOW_PAUSE:
                if (op.frame_or_duration) {
                    if (!transition(playback, black, op.hold_or_fade, op.frame_or_duration)) {
                        return;
                    }
                    fade_in = op.hold_or_fade;
                }
                break;
            case SHOW_REPEAT:
                repeats[depth].start = pc;
                repeats[depth++].left = op.frame_or_duration;
                break;
            case SHOW_END_REPEAT:
                if (--repeats[depth - 1].left) {
                    pc = repeats[depth - 1].start;
                } else {
                    --depth;
                }
                break;
            }
            // A long block of zero pauses still leaves time for lower-priority tasks.
            if (pc % 128 == 127) {
                vTaskDelay(1);
            }
        }
    } while (playback->show.loop);
}

static void play_scene(playback_t *playback, scene_config_t *config)
{
    static scene_state_t state;
    scene_reset(&state, config, esp_random());
    int64_t previous = esp_timer_get_time() - SCENE_STEP_US;
    for (;;) {
        const int64_t now = esp_timer_get_time();
        const int64_t elapsed = now - previous;
        const float dt = (elapsed > 100000 ? 100000 : elapsed) * 0.000001f;
        previous = now;
        scene_frame(&state, config, dt, playback->target);
        if (!render(playback, playback->target) || !wait_until(playback, now + SCENE_STEP_US)) return;
        xSemaphoreTake(lock, portMAX_DELAY);
        config->settings = active_scene.settings;
        const bool current = revision == playback->revision;
        xSemaphoreGive(lock);
        if (!current) return;
    }
}

static void player_task(void *unused)
{
    playback_t playback;
    static scene_config_t scene;
    for (;;) {
        xSemaphoreTake(lock, portMAX_DELAY);
        const bool run = playing;
        if (run) {
            playback.revision = revision;
            playback.show = saved_show;
            scene = active_scene;
            memcpy(playback.from, visible, FRAME_BYTES);
        }
        xSemaphoreGive(lock);
        if (!run) {
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        if (scene.settings.effect) {
            play_scene(&playback, &scene);
        } else if (playback.show.ops) {
            play_script(&playback);
        } else {
            play_all(&playback);
        }
        xSemaphoreTake(lock, portMAX_DELAY);
        if (revision == playback.revision) {
            playing = false;
        }
        xSemaphoreGive(lock);
    }
}

esp_err_t player_init(const show_t *show)
{
    esp_err_t err = strip_init();
    if (err == ESP_OK) {
        err = strip_send(black);
    }
    if (err != ESP_OK) {
        return err;
    }
    lock = xSemaphoreCreateMutex();
    if (!lock) {
        return ESP_ERR_NO_MEM;
    }
    saved_show = *show;
    playing = !!show->partition;
    return xTaskCreate(player_task, "show", 4096 + 3 * FRAME_BYTES, NULL, 6, &task) == pdPASS
        ? ESP_OK : ESP_ERR_NO_MEM;
}

static void change_mode(bool autoplay)
{
    ++revision;
    playing = powered && autoplay;
    restart_on_power = !powered && autoplay;
    xTaskNotifyGive(task);
}

void player_install(const show_t *show)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    saved_show = *show;
    active_scene.settings.effect = 0;
    change_mode(true);
    xSemaphoreGive(lock);
}

esp_err_t player_play(void)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    const bool available = !!saved_show.partition;
    if (available) {
        active_scene.settings.effect = 0;
        change_mode(true);
    }
    xSemaphoreGive(lock);
    return available ? ESP_OK : ESP_ERR_NOT_FOUND;
}

esp_err_t player_live(const uint8_t frame[FRAME_BYTES])
{
    xSemaphoreTake(lock, portMAX_DELAY);
    active_scene.settings.effect = 0;
    change_mode(false);
    const esp_err_t err = draw(frame);
    xSemaphoreGive(lock);
    return err;
}

esp_err_t player_off(void)
{
    return player_live(black);
}

static esp_err_t set_power(bool enabled)
{
    if (powered == enabled) return ESP_OK;
    const bool autoplay = enabled ? restart_on_power : playing;
    const esp_err_t err = strip_send(enabled && !autoplay ? visible : black);
    if (err == ESP_OK) {
        powered = enabled;
        if (enabled && autoplay) memcpy(visible, black, FRAME_BYTES);
        change_mode(autoplay);
        if (enabled) board_power_on();
    }
    return err;
}

esp_err_t player_power(bool enabled)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    const esp_err_t err = set_power(enabled);
    xSemaphoreGive(lock);
    if (err == ESP_OK) projectrgb_ble_publish_status();
    return err;
}

esp_err_t player_toggle_power(void)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    const esp_err_t err = set_power(!powered);
    xSemaphoreGive(lock);
    if (err == ESP_OK) projectrgb_ble_publish_status();
    return err;
}

esp_err_t player_pixel(unsigned index, const uint8_t color[4], bool solo)
{
    if (index >= PIXEL_COUNT) {
        return ESP_ERR_INVALID_ARG;
    }
    uint8_t frame[FRAME_BYTES];
    xSemaphoreTake(lock, portMAX_DELAY);
    active_scene.settings.effect = 0;
    change_mode(false);
    memcpy(frame, solo ? black : visible, FRAME_BYTES);
    memcpy(frame + 4 * index, color, 4);
    const esp_err_t err = draw(frame);
    xSemaphoreGive(lock);
    return err;
}

esp_err_t player_patch(const uint8_t *entries, size_t count)
{
    uint8_t frame[FRAME_BYTES];
    xSemaphoreTake(lock, portMAX_DELAY);
    memcpy(frame, visible, FRAME_BYTES);
    for (size_t i = 0; i < count; ++i, entries += 6) {
        const unsigned index = entries[0] | (entries[1] << 8);
        if (index >= PIXEL_COUNT) {
            xSemaphoreGive(lock);
            return ESP_ERR_INVALID_ARG;
        }
        memcpy(frame + 4 * index, entries + 2, 4);
    }
    active_scene.settings.effect = 0;
    change_mode(false);
    const esp_err_t err = draw(frame);
    xSemaphoreGive(lock);
    return err;
}

esp_err_t player_scene(const scene_config_t *config)
{
    if (!scene_valid_settings(&config->settings) || !config->count || config->count > PIXEL_COUNT) {
        return ESP_ERR_INVALID_ARG;
    }
    bool seen[PIXEL_COUNT] = {false};
    for (unsigned i = 0; i < config->count; ++i) {
        const unsigned pixel = config->order[i];
        if (pixel >= PIXEL_COUNT || seen[pixel]) return ESP_ERR_INVALID_ARG;
        seen[pixel] = true;
    }
    xSemaphoreTake(lock, portMAX_DELAY);
    active_scene = *config;
    change_mode(true);
    xSemaphoreGive(lock);
    return ESP_OK;
}

esp_err_t player_scene_update(const scene_settings_t *settings)
{
    if (!scene_valid_settings(settings)) return ESP_ERR_INVALID_ARG;
    xSemaphoreTake(lock, portMAX_DELAY);
    const bool active = active_scene.settings.effect == settings->effect;
    if (active) active_scene.settings = *settings;
    xSemaphoreGive(lock);
    return active ? ESP_OK : ESP_ERR_INVALID_STATE;
}

player_status_t player_status(void)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    const player_status_t status = {.frames = saved_show.frames, .playing = playing, .powered = powered};
    xSemaphoreGive(lock);
    return status;
}
