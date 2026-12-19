#pragma once

#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "sdkconfig.h"

#define PIXEL_COUNT CONFIG_RGB_PIXELS
#define FRAME_BYTES (PIXEL_COUNT * 4)

esp_err_t strip_init(void);
esp_err_t strip_send(const uint8_t frame[FRAME_BYTES]);
