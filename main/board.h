#pragma once

#include "esp_err.h"

esp_err_t board_init(void);
void board_power_on(void);
void board_error(void);
