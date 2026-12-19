#pragma once

#include <stdbool.h>
#include "esp_err.h"
#include "strip.h"

esp_err_t control_init(void);
bool control_check_token(const char *token);
void control_ip(char ip[16]);
void control_format_info(char *output, size_t size);
esp_err_t control_pixel(const char *index, const char *hex, const char *solo);
esp_err_t control_save_picture(const uint8_t frame[FRAME_BYTES]);
