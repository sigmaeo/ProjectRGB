#include "control.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/usb_serial_jtag.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "player.h"
#include "ble.h"

#define UPLOAD_CHUNK 1024

typedef struct {
    size_t cursor;
    size_t filled;
    uint8_t input[512];
} connection_t;

static SemaphoreHandle_t upload_lock;

bool control_upload_lock(void)
{
    return xSemaphoreTake(upload_lock, 0) == pdTRUE;
}

void control_upload_unlock(void)
{
    xSemaphoreGive(upload_lock);
}

static int refill(connection_t *connection, bool payload)
{
    const int count = usb_serial_jtag_read_bytes(connection->input, sizeof(connection->input),
                                                pdMS_TO_TICKS(payload ? 3000 : 100));
    connection->cursor = 0;
    connection->filled = count > 0 ? (size_t)count : 0;
    return count;
}

static bool receive(connection_t *connection, void *target, size_t length)
{
    uint8_t *output = target;
    while (length) {
        if (connection->cursor == connection->filled && refill(connection, true) <= 0) {
            return false;
        }
        size_t count = connection->filled - connection->cursor;
        if (count > length) {
            count = length;
        }
        memcpy(output, connection->input + connection->cursor, count);
        connection->cursor += count;
        output += count;
        length -= count;
    }
    return true;
}

static bool reply(connection_t *connection, const char *line)
{
    size_t length = strlen(line);
    while (length) {
        const int written = usb_serial_jtag_write_bytes(line, length, pdMS_TO_TICKS(500));
        if (written <= 0) {
            return false;
        }
        line += written;
        length -= written;
    }
    return true;
}

static bool result(connection_t *connection, esp_err_t err)
{
    if (err == ESP_OK) {
        return reply(connection, "OK\n");
    }
    char message[96];
    snprintf(message, sizeof(message), "ERR %s\n", esp_err_to_name(err));
    return reply(connection, message);
}

static bool number(const char *text, uint32_t *value)
{
    if (!text || text[0] < '0' || text[0] > '9') {
        return false;
    }
    char *end;
    errno = 0;
    const unsigned long parsed = strtoul(text, &end, 10);
    if (errno || *end) {
        return false;
    }
    *value = parsed;
    return true;
}

static int hex_digit(char digit)
{
    if (digit >= '0' && digit <= '9') {
        return digit - '0';
    }
    if (digit >= 'a' && digit <= 'f') {
        return digit - 'a' + 10;
    }
    if (digit >= 'A' && digit <= 'F') {
        return digit - 'A' + 10;
    }
    return -1;
}

static bool hex_bytes(const char *text, uint8_t *output, size_t length)
{
    if (strlen(text) != length * 2) {
        return false;
    }
    for (size_t i = 0; i < length; ++i) {
        const int hi = hex_digit(text[2 * i]);
        const int lo = hex_digit(text[2 * i + 1]);
        if (hi < 0 || lo < 0) {
            return false;
        }
        output[i] = 16 * hi + lo;
    }
    return true;
}

static bool info(connection_t *connection)
{
    const player_status_t state = player_status();
    char line[192];
    snprintf(line, sizeof(line), "OK protocol=1 pixels=%d order=%s frames=%lu playing=%u max=%u ip=0.0.0.0 powered=%u ble=%s\n",
             PIXEL_COUNT, CONFIG_RGB_WIRE_ORDER, (unsigned long)state.frames, state.playing,
             SHOW_MAX_BYTES, state.powered, projectrgb_ble_status());
    return reply(connection, line);
}

static esp_err_t parse_pixel(const char *index, const char *hex, const char *solo)
{
    uint32_t value, only;
    uint8_t color[4];
    if (!number(index, &value) || !hex_bytes(hex, color, 4) || !number(solo, &only) || only > 1) {
        return ESP_ERR_INVALID_ARG;
    }
    return player_pixel(value, color, only);
}

static bool upload_file(connection_t *connection, uint32_t length)
{
    if (!control_upload_lock()) {
        return reply(connection, "ERR upload_busy\n");
    }
    show_upload_t upload;
    esp_err_t err = show_upload_begin(&upload, length);
    bool connected = true;
    uint8_t chunk[UPLOAD_CHUNK];
    while (err == ESP_OK && upload.written < length) {
        size_t size = length - upload.written;
        if (size > sizeof(chunk)) {
            size = sizeof(chunk);
        }
        // Pace USB reception while the flash driver has interrupts suspended during erases.
        char ready[32];
        snprintf(ready, sizeof(ready), "READY %u\n", (unsigned)size);
        if (!reply(connection, ready) || !receive(connection, chunk, size)) {
            connected = false;
            break;
        }
        err = show_upload_write(&upload, chunk, size);
    }
    if (connected && err == ESP_OK) {
        show_t show;
        err = show_upload_commit(&upload, &show);
        if (err == ESP_OK) {
            player_install(&show);
        }
    }
    control_upload_unlock();
    if (!connected) {
        reply(connection, "ERR transfer_timeout\n");
        return false;
    }
    return result(connection, err);
}

static bool live_frame(connection_t *connection, uint32_t length)
{
    if (length != FRAME_BYTES) {
        return result(connection, ESP_ERR_INVALID_SIZE);
    }
    uint8_t frame[FRAME_BYTES];
    char ready[32];
    snprintf(ready, sizeof(ready), "READY %u\n", FRAME_BYTES);
    if (!reply(connection, ready) || !receive(connection, frame, sizeof(frame))) {
        reply(connection, "ERR transfer_timeout\n");
        return false;
    }
    return result(connection, player_live(frame));
}

static bool command(connection_t *connection, char *line)
{
    char *words[5];
    unsigned count = 0;
    char *state;
    for (char *word = strtok_r(line, " ", &state); word; word = strtok_r(NULL, " ", &state)) {
        if (count == sizeof(words) / sizeof(words[0])) {
            return reply(connection, "ERR syntax\n");
        }
        words[count++] = word;
    }
    if (!count) {
        return true;
    }
    const char *action = words[0];
    uint32_t value;
    if (count == 1 && !strcmp(action, "INFO")) {
        return info(connection);
    }
    if (count == 1 && !strcmp(action, "OFF")) {
        return result(connection, player_off());
    }
    if (count == 1 && !strcmp(action, "PLAY")) {
        return result(connection, player_play());
    }
    if (count == 1 && !strcmp(action, "BLE_ADV")) {
        return result(connection, projectrgb_ble_open_window());
    }
    if (count == 1 && !strcmp(action, "POWER_TOGGLE")) {
        return result(connection, player_toggle_power());
    }
    if (count == 2 && !strcmp(action, "POWER") && number(words[1], &value) && value <= 1) {
        return result(connection, player_power(value != 0));
    }
    if (count == 2 && !strcmp(action, "UPLOAD") && number(words[1], &value)) {
        return upload_file(connection, value);
    }
    if (count == 2 && !strcmp(action, "LIVE") && number(words[1], &value)) {
        return live_frame(connection, value);
    }
    if (count == 4 && !strcmp(action, "PIXEL")) {
        return result(connection, parse_pixel(words[1], words[2], words[3]));
    }
    return reply(connection, "ERR syntax\n");
}

static void serve(connection_t *connection)
{
    char line[256];
    size_t length = 0;
    bool invalid = false;
    for (;;) {
        if (connection->cursor == connection->filled && refill(connection, false) <= 0) {
            continue;
        }
        const uint8_t c = connection->input[connection->cursor++];
        if (c == '\n') {
            line[length] = '\0';
            const bool keep_going = invalid ? reply(connection, "ERR syntax\n") : command(connection, line);
            if (!keep_going) {
                return;
            }
            length = 0;
            invalid = false;
        } else if (c != '\r') {
            if (c < 32 || c > 126 || length == sizeof(line) - 1) {
                invalid = true;
            } else {
                line[length++] = c;
            }
        }
    }
}

static void usb_task(void *unused)
{
    for (;;) {
        connection_t connection = {0};
        serve(&connection);
    }
}

esp_err_t control_init(void)
{
    upload_lock = xSemaphoreCreateBinary();
    if (!upload_lock) {
        return ESP_ERR_NO_MEM;
    }
    control_upload_unlock();
    usb_serial_jtag_driver_config_t usb = {.rx_buffer_size = 4096, .tx_buffer_size = 1024};
    const esp_err_t err = usb_serial_jtag_driver_install(&usb);
    if (err != ESP_OK) {
        return err;
    }
    return xTaskCreate(usb_task, "usb", 7168 + FRAME_BYTES, NULL, 5, NULL) == pdPASS
        ? ESP_OK : ESP_ERR_NO_MEM;
}
