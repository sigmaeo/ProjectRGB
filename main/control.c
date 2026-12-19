#include "control.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "driver/usb_serial_jtag.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "nvs.h"
#include "player.h"
#include "web.h"

#define TCP_PORT 7777
#define UPLOAD_CHUNK 1024
#define TOKEN_LENGTH 32

typedef struct {
    uint8_t ssid[32];
    uint8_t password[64];
    char token[TOKEN_LENGTH + 1];
} wifi_settings_t;

typedef struct {
    int socket;
    bool authenticated;
    size_t cursor;
    size_t filled;
    uint8_t input[512];
} connection_t;

static SemaphoreHandle_t upload_lock;
static esp_netif_t *wifi_netif;
static wifi_settings_t wifi_settings;

static bool is_usb(const connection_t *connection)
{
    return connection->socket < 0;
}

static int refill(connection_t *connection, bool payload)
{
    int count;
    if (is_usb(connection)) {
        count = usb_serial_jtag_read_bytes(connection->input, sizeof(connection->input),
                                          pdMS_TO_TICKS(payload ? 3000 : 100));
    } else {
        count = recv(connection->socket, connection->input, sizeof(connection->input), 0);
    }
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
        int written;
        if (is_usb(connection)) {
            written = usb_serial_jtag_write_bytes(line, length, pdMS_TO_TICKS(500));
        } else {
            written = send(connection->socket, line, length, 0);
        }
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

static bool hex_bytes(const char *text, uint8_t *output, size_t length, bool allow_zero)
{
    if (strlen(text) != length * 2) {
        return false;
    }
    for (size_t i = 0; i < length; ++i) {
        const int hi = hex_digit(text[2 * i]);
        const int lo = hex_digit(text[2 * i + 1]);
        if (hi < 0 || lo < 0 || (!allow_zero && !hi && !lo)) {
            return false;
        }
        output[i] = 16 * hi + lo;
    }
    return true;
}

static bool token_valid(const char *token)
{
    if (strlen(token) != TOKEN_LENGTH) {
        return false;
    }
    for (size_t i = 0; i < TOKEN_LENGTH; ++i) {
        const char c = token[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '-')) {
            return false;
        }
    }
    return true;
}

bool control_check_token(const char *token)
{
    if (!token_valid(token)) {
        return false;
    }
    unsigned difference = 0;
    for (size_t i = 0; i < TOKEN_LENGTH; ++i) {
        difference |= (unsigned char)token[i] ^ (unsigned char)wifi_settings.token[i];
    }
    return difference == 0;
}

void control_ip(char text[16])
{
    esp_netif_ip_info_t ip = {0};
    if (wifi_netif) {
        esp_netif_get_ip_info(wifi_netif, &ip);
    }
    snprintf(text, 16, IPSTR, IP2STR(&ip.ip));
}

void control_format_info(char *output, size_t size)
{
    const player_status_t state = player_status();
    char ip[16];
    control_ip(ip);
    snprintf(output, size, "OK protocol=1 pixels=%d order=%s frames=%lu playing=%u max=%u ip=%s powered=%u",
             PIXEL_COUNT, CONFIG_RGB_WIRE_ORDER, (unsigned long)state.frames, state.playing,
             SHOW_MAX_BYTES, ip, state.powered);
}

static bool info(connection_t *connection)
{
    char line[192];
    control_format_info(line, sizeof(line) - 1);
    strcat(line, "\n");
    return reply(connection, line);
}

esp_err_t control_pixel(const char *index, const char *hex, const char *solo)
{
    uint32_t value, only;
    uint8_t color[4];
    if (!number(index, &value) || !hex_bytes(hex, color, 4, true) || !number(solo, &only) || only > 1) {
        return ESP_ERR_INVALID_ARG;
    }
    return player_pixel(value, color, only);
}

esp_err_t control_save_picture(const uint8_t frame[FRAME_BYTES])
{
    if (xSemaphoreTake(upload_lock, 0) != pdTRUE) {
        return ESP_ERR_INVALID_STATE;
    }
    show_t show;
    const esp_err_t err = show_save_picture(frame, &show);
    if (err == ESP_OK) {
        player_install(&show);
    }
    xSemaphoreGive(upload_lock);
    return err;
}

static bool upload_file(connection_t *connection, uint32_t length)
{
    if (xSemaphoreTake(upload_lock, 0) != pdTRUE) {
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
    xSemaphoreGive(upload_lock);
    if (!connected) {
        if (is_usb(connection)) {
            reply(connection, "ERR transfer_timeout\n");
        }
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
        if (is_usb(connection)) {
            reply(connection, "ERR transfer_timeout\n");
        }
        return false;
    }
    return result(connection, player_live(frame));
}

static esp_err_t store_wifi(const wifi_settings_t *settings)
{
    nvs_handle_t nvs;
    esp_err_t err = nvs_open("projectrgb", NVS_READWRITE, &nvs);
    if (err != ESP_OK) {
        return err;
    }
    err = nvs_set_blob(nvs, "wifi", settings, sizeof(*settings));
    if (err == ESP_OK) {
        err = nvs_commit(nvs);
    }
    nvs_close(nvs);
    return err;
}

static bool configure_wifi(connection_t *connection, const char *ssid, const char *password, const char *token)
{
    wifi_settings_t settings = {0};
    const size_t ssid_length = strlen(ssid) / 2;
    const bool open_network = strcmp(password, "-") == 0;
    const size_t password_length = strlen(password) / 2;
    if (!ssid_length || ssid_length > sizeof(settings.ssid) ||
        !hex_bytes(ssid, settings.ssid, ssid_length, false) || !token_valid(token)) {
        return result(connection, ESP_ERR_INVALID_ARG);
    }
    if (!open_network && (password_length < 8 || password_length > sizeof(settings.password) ||
                          !hex_bytes(password, settings.password, password_length, false))) {
        return result(connection, ESP_ERR_INVALID_ARG);
    }
    memcpy(settings.token, token, TOKEN_LENGTH);
    return reply(connection, store_wifi(&settings) == ESP_OK ? "OK restart_required\n" : "ERR wifi_storage\n");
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
    if (!connection->authenticated) {
        if (count == 2 && !strcmp(action, "AUTH") && control_check_token(words[1])) {
            connection->authenticated = true;
            return reply(connection, "OK\n");
        }
        reply(connection, "ERR authentication\n");
        return false;
    }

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
        return result(connection, control_pixel(words[1], words[2], words[3]));
    }
    if (is_usb(connection) && count == 4 && !strcmp(action, "WIFI")) {
        return configure_wifi(connection, words[1], words[2], words[3]);
    }
    if (is_usb(connection) && count == 1 && !strcmp(action, "WIFI_OFF")) {
        const wifi_settings_t empty = {0};
        return reply(connection, store_wifi(&empty) == ESP_OK ? "OK restart_required\n" : "ERR wifi_storage\n");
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
            if (!is_usb(connection)) {
                return;
            }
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
        connection_t connection = {.socket = -1, .authenticated = true};
        serve(&connection);
    }
}

static void tcp_task(void *unused)
{
    for (;;) {
        int listener = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (listener >= 0) {
            const int enabled = 1;
            setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &enabled, sizeof(enabled));
            const struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(TCP_PORT)};
            if (bind(listener, (const struct sockaddr *)&address, sizeof(address)) == 0 && listen(listener, 2) == 0) {
                int client;
                while ((client = accept(listener, NULL, NULL)) >= 0) {
                    const struct timeval timeout = {.tv_sec = 12};
                    setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
                    setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
                    setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &enabled, sizeof(enabled));
                    connection_t connection = {.socket = client};
                    serve(&connection);
                    close(client);
                }
            }
            close(listener);
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
}

static void wifi_event(void *arg, esp_event_base_t base, int32_t event_id, void *data)
{
    if (event_id == WIFI_EVENT_STA_START || event_id == WIFI_EVENT_STA_DISCONNECTED) {
        esp_wifi_connect();
    }
}

static esp_err_t start_wifi(void)
{
    nvs_handle_t nvs;
    if (nvs_open("projectrgb", NVS_READONLY, &nvs) != ESP_OK) {
        return ESP_OK;
    }
    size_t size = sizeof(wifi_settings);
    const esp_err_t loaded = nvs_get_blob(nvs, "wifi", &wifi_settings, &size);
    nvs_close(nvs);
    if (loaded != ESP_OK || size != sizeof(wifi_settings) || !wifi_settings.ssid[0] ||
        wifi_settings.token[TOKEN_LENGTH] || !token_valid(wifi_settings.token)) {
        return ESP_OK;
    }

    esp_err_t err = esp_netif_init();
    if (err != ESP_OK) {
        return err;
    }
    err = esp_event_loop_create_default();
    if (err != ESP_OK) {
        return err;
    }
    wifi_netif = esp_netif_create_default_wifi_sta();
    if (!wifi_netif) {
        return ESP_ERR_NO_MEM;
    }
    esp_netif_set_hostname(wifi_netif, WEB_HOSTNAME);
    const wifi_init_config_t config = WIFI_INIT_CONFIG_DEFAULT();
    err = esp_wifi_init(&config);
    if (err == ESP_OK) {
        err = esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL);
    }
    wifi_config_t station = {0};
    memcpy(station.sta.ssid, wifi_settings.ssid, sizeof(station.sta.ssid));
    memcpy(station.sta.password, wifi_settings.password, sizeof(station.sta.password));
    station.sta.threshold.authmode = wifi_settings.password[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    if (err == ESP_OK) {
        err = esp_wifi_set_storage(WIFI_STORAGE_RAM);
    }
    if (err == ESP_OK) {
        err = esp_wifi_set_mode(WIFI_MODE_STA);
    }
    if (err == ESP_OK) {
        err = esp_wifi_set_config(WIFI_IF_STA, &station);
    }
    if (err == ESP_OK) {
        err = esp_wifi_start();
    }
    if (err == ESP_OK) {
        esp_wifi_set_ps(WIFI_PS_NONE);
        web_start();
        if (xTaskCreate(tcp_task, "tcp", 7168 + FRAME_BYTES, NULL, 5, NULL) != pdPASS) {
            return ESP_ERR_NO_MEM;
        }
    }
    return err;
}

esp_err_t control_init(void)
{
    upload_lock = xSemaphoreCreateMutex();
    if (!upload_lock) {
        return ESP_ERR_NO_MEM;
    }
    usb_serial_jtag_driver_config_t usb = {.rx_buffer_size = 4096, .tx_buffer_size = 1024};
    const esp_err_t err = usb_serial_jtag_driver_install(&usb);
    if (err != ESP_OK) {
        return err;
    }
    // USB remains available to correct the settings if station startup fails.
    start_wifi();
    return xTaskCreate(usb_task, "usb", 7168 + FRAME_BYTES, NULL, 5, NULL) == pdPASS
        ? ESP_OK : ESP_ERR_NO_MEM;
}
