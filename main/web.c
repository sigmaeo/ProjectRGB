#include "web.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_http_server.h"
#include "mdns.h"
#include "control.h"
#include "player.h"

#define WEB_LIVE 1
#define WEB_SAVE 2

typedef struct {
    const uint8_t *start;
    const uint8_t *end;
    const char *type;
} asset_t;

#define EMBEDDED(symbol) \
    extern const uint8_t symbol##_start[] asm("_binary_" #symbol "_start"); \
    extern const uint8_t symbol##_end[] asm("_binary_" #symbol "_end")

EMBEDDED(index_html);
EMBEDDED(styles_css);
EMBEDDED(app_js);
EMBEDDED(core_mjs);
EMBEDDED(strings_mjs);

static const asset_t assets[] = {
    {index_html_start, index_html_end, "text/html; charset=utf-8"},
    {styles_css_start, styles_css_end, "text/css; charset=utf-8"},
    {app_js_start, app_js_end, "text/javascript; charset=utf-8"},
    {core_mjs_start, core_mjs_end, "text/javascript; charset=utf-8"},
    {strings_mjs_start, strings_mjs_end, "text/javascript; charset=utf-8"},
};

static esp_err_t asset(httpd_req_t *req)
{
    const asset_t *data = req->user_ctx;
    httpd_resp_set_type(req, data->type);
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    httpd_resp_set_hdr(req, "X-Content-Type-Options", "nosniff");
    return httpd_resp_send(req, (const char *)data->start, data->end - data->start);
}

static esp_err_t discovery(httpd_req_t *req)
{
    char ip[16], json[128];
    control_ip(ip);
    snprintf(json, sizeof(json), "{\"device\":\"projectrgb\",\"version\":1,\"ip\":\"%s\",\"pixels\":%d}",
             ip, PIXEL_COUNT);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    return httpd_resp_sendstr(req, json);
}

static esp_err_t reply(httpd_req_t *req, const char *text)
{
    httpd_ws_frame_t frame = {.type = HTTPD_WS_TYPE_TEXT, .payload = (uint8_t *)text, .len = strlen(text)};
    return httpd_ws_send_frame(req, &frame);
}

static esp_err_t result(httpd_req_t *req, esp_err_t err)
{
    if (err == ESP_OK) {
        return reply(req, "OK");
    }
    char message[96];
    snprintf(message, sizeof(message), "ERR %s", esp_err_to_name(err));
    return reply(req, message);
}

static esp_err_t command(httpd_req_t *req, char *message)
{
    if (strcmp(message, "INFO") == 0) {
        char info[192];
        control_format_info(info, sizeof(info));
        return reply(req, info);
    }
    if (strcmp(message, "OFF") == 0) {
        return result(req, player_off());
    }
    if (strcmp(message, "PLAY") == 0) {
        return result(req, player_play());
    }
    if (strcmp(message, "POWER 0") == 0 || strcmp(message, "POWER 1") == 0) {
        return result(req, player_power(message[6] == '1'));
    }
    if (strncmp(message, "PIXEL ", 6) == 0) {
        char *state;
        const char *index = strtok_r(message + 6, " ", &state);
        const char *color = strtok_r(NULL, " ", &state);
        const char *solo = strtok_r(NULL, " ", &state);
        if (index && color && solo && !strtok_r(NULL, " ", &state)) {
            return result(req, control_pixel(index, color, solo));
        }
    }
    return reply(req, "ERR syntax");
}

static esp_err_t ws(httpd_req_t *req)
{
    if (req->method == HTTP_GET) {
        return ESP_OK;
    }
    httpd_ws_frame_t frame = {0};
    esp_err_t err = httpd_ws_recv_frame(req, &frame, 0);
    if (err != ESP_OK) {
        return err;
    }
    // Bound frame sizes before reading them, including before authentication.
    const size_t limit = frame.type == HTTPD_WS_TYPE_TEXT ? 80 : FRAME_BYTES + 1;
    if (!frame.final || !frame.len || frame.len > limit ||
        (frame.type != HTTPD_WS_TYPE_BINARY && frame.type != HTTPD_WS_TYPE_TEXT)) {
        return ESP_ERR_INVALID_SIZE;
    }

    uint8_t payload[FRAME_BYTES + 2];
    frame.payload = payload;
    err = httpd_ws_recv_frame(req, &frame, limit);
    if (err != ESP_OK) {
        return err;
    }
    payload[frame.len] = 0;
    if (frame.type == HTTPD_WS_TYPE_TEXT && memchr(payload, 0, frame.len)) {
        return reply(req, "ERR syntax");
    }
    if (!req->sess_ctx) {
        const char *message = (char *)payload;
        if (frame.type != HTTPD_WS_TYPE_TEXT || strncmp(message, "AUTH ", 5) != 0 ||
            !control_check_token(message + 5)) {
            reply(req, "ERR authentication");
            return ESP_FAIL;
        }
        req->sess_ctx = malloc(1);
        return req->sess_ctx ? reply(req, "OK") : ESP_ERR_NO_MEM;
    }

    if (frame.type == HTTPD_WS_TYPE_TEXT) {
        return command(req, (char *)payload);
    }
    if (frame.len != FRAME_BYTES + 1) {
        return result(req, ESP_ERR_INVALID_SIZE);
    }
    switch (payload[0]) {
    case WEB_LIVE:
        return result(req, player_live(payload + 1));
    case WEB_SAVE:
        return result(req, control_save_picture(payload + 1));
    default:
        return reply(req, "ERR syntax");
    }
}

esp_err_t web_start(void)
{
    static const char *routes[] = {"/", "/styles.css", "/app.js", "/core.mjs", "/strings.mjs"};
    httpd_handle_t server;
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.stack_size = 7168 + FRAME_BYTES;
    config.max_open_sockets = 5;  // Leave two sockets for the existing TCP listener and client.
    config.lru_purge_enable = true;
    config.recv_wait_timeout = 4;
    config.send_wait_timeout = 4;
    esp_err_t err = httpd_start(&server, &config);
    if (err != ESP_OK) {
        return err;
    }
    for (size_t i = 0; i < sizeof(routes) / sizeof(routes[0]) && err == ESP_OK; ++i) {
        const httpd_uri_t uri = {.uri = routes[i], .method = HTTP_GET, .handler = asset, .user_ctx = (void *)&assets[i]};
        err = httpd_register_uri_handler(server, &uri);
    }
    if (err == ESP_OK) {
        const httpd_uri_t uri = {.uri = "/api/device", .method = HTTP_GET, .handler = discovery};
        err = httpd_register_uri_handler(server, &uri);
    }
    if (err == ESP_OK) {
        const httpd_uri_t uri = {.uri = "/ws", .method = HTTP_GET, .handler = ws, .is_websocket = true};
        err = httpd_register_uri_handler(server, &uri);
    }
    if (err != ESP_OK) {
        httpd_stop(server);
        return err;
    }
    if (mdns_init() == ESP_OK && mdns_hostname_set(WEB_HOSTNAME) == ESP_OK) {
        mdns_service_add("ProjectRGB NanoC6", "_http", "_tcp", 80, NULL, 0);
    }
    return ESP_OK;
}
