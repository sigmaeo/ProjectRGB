#include "board.h"

#include <stdatomic.h>
#include "ble.h"
#include "driver/gpio.h"
#include "driver/rmt_tx.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "player.h"

#define BUTTON GPIO_NUM_9
#define POWER_LED GPIO_NUM_7
#define RGB_ENABLE GPIO_NUM_19
#define RGB_DATA GPIO_NUM_20
#define DEBOUNCE_US 30000
#define LONG_PRESS_US 2000000

static rmt_channel_handle_t channel;
static rmt_encoder_handle_t encoder;
static atomic_uint white_until;
static atomic_uint red_until;

void board_power_on(void)
{
    atomic_store(&white_until, xTaskGetTickCount() + pdMS_TO_TICKS(1000));
}

void board_error(void)
{
    atomic_store(&red_until, xTaskGetTickCount() + pdMS_TO_TICKS(1500));
}

static esp_err_t led(uint32_t rgb)
{
    const uint8_t grb[] = {(uint8_t)(rgb >> 8), (uint8_t)(rgb >> 16), (uint8_t)rgb};
    rmt_symbol_word_t bits[25];
    unsigned index = 0;
    for (unsigned byte = 0; byte < sizeof(grb); ++byte) {
        for (unsigned bit = 0x80; bit; bit >>= 1) {
            const bool on = grb[byte] & bit;
            bits[index++] = (rmt_symbol_word_t){.level0 = 1, .duration0 = on ? 8 : 3,
                                               .level1 = 0, .duration1 = on ? 4 : 9};
        }
    }
    bits[index] = (rmt_symbol_word_t){.duration0 = 1600, .duration1 = 1600};
    const rmt_transmit_config_t config = {0};
    const esp_err_t err = rmt_transmit(channel, encoder, bits, sizeof(bits), &config);
    if (err != ESP_OK) return err;
    // The encoder references this stack buffer until RMT has finished with it.
    return rmt_tx_wait_all_done(channel, -1);
}

static bool active(unsigned until, unsigned now)
{
    return until && (int32_t)(until - now) > 0;
}

static uint32_t status_color(int64_t now)
{
    const unsigned ticks = xTaskGetTickCount();
    const projectrgb_ble_state_t state = projectrgb_ble_state();
    if (state == PROJECTRGB_BLE_ERROR || active(atomic_load(&red_until), ticks)) return 0x280000;
    if (active(atomic_load(&white_until), ticks)) return 0x303030;
    switch (state) {
    case PROJECTRGB_BLE_ADVERTISING: return (now / 250000) % 2 == 0 ? 0x000030 : 0;
    case PROJECTRGB_BLE_CONNECTED: return 0x000030;
    case PROJECTRGB_BLE_APP_READY: return 0x002800;
    default: return 0;
    }
}

static void board_task(void *arg)
{
    bool raw = false, stable = false, long_sent = false;
    int64_t last_edge = esp_timer_get_time(), pressed_at = 0;
    uint32_t shown = UINT32_MAX;
    for (;;) {
        const int64_t now = esp_timer_get_time();
        const bool pressed = gpio_get_level(BUTTON) == 0;
        if (pressed != raw) {
            raw = pressed;
            last_edge = now;
        }
        if (raw != stable && now - last_edge >= DEBOUNCE_US) {
            stable = raw;
            if (stable) {
                pressed_at = last_edge;
                long_sent = false;
            } else if (!long_sent) {
                const esp_err_t err = last_edge - pressed_at >= LONG_PRESS_US
                    ? projectrgb_ble_open_window() : player_toggle_power();
                if (err != ESP_OK) board_error();
            }
        }
        if (stable && raw && !long_sent && now - pressed_at >= LONG_PRESS_US) {
            long_sent = true;
            if (projectrgb_ble_open_window() != ESP_OK) board_error();
        }

        const uint32_t color = status_color(now);
        if (color != shown && led(color) == ESP_OK) shown = color;
        vTaskDelay(pdMS_TO_TICKS(15));
    }
}

esp_err_t board_init(void)
{
    if (CONFIG_RGB_DATA_GPIO == BUTTON || CONFIG_RGB_DATA_GPIO == POWER_LED ||
        CONFIG_RGB_DATA_GPIO == RGB_ENABLE || CONFIG_RGB_DATA_GPIO == RGB_DATA) {
        return ESP_ERR_INVALID_ARG;
    }
    const gpio_config_t input = {.pin_bit_mask = 1ULL << BUTTON, .mode = GPIO_MODE_INPUT,
                                 .pull_up_en = GPIO_PULLUP_ENABLE};
    const gpio_config_t outputs = {.pin_bit_mask = (1ULL << RGB_ENABLE) | (1ULL << POWER_LED),
                                   .mode = GPIO_MODE_OUTPUT};
    const rmt_tx_channel_config_t tx = {.gpio_num = RGB_DATA, .clk_src = RMT_CLK_SRC_DEFAULT,
                                       .resolution_hz = 10000000, .mem_block_symbols = 48, .trans_queue_depth = 1};
    const rmt_copy_encoder_config_t copy = {};
    esp_err_t err = gpio_config(&input);
    if (err == ESP_OK) err = gpio_config(&outputs);
    if (err == ESP_OK) err = gpio_set_level(POWER_LED, 1);
    if (err == ESP_OK) err = rmt_new_tx_channel(&tx, &channel);
    if (err == ESP_OK) err = rmt_new_copy_encoder(&copy, &encoder);
    if (err == ESP_OK) err = rmt_enable(channel);
    if (err == ESP_OK) err = gpio_set_level(RGB_ENABLE, 1);
    if (err != ESP_OK) return err;
    return xTaskCreate(board_task, "board", 3072, NULL, 5, NULL) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
