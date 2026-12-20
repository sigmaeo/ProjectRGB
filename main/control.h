#pragma once

#include <stdbool.h>
#include "esp_err.h"
#include "strip.h"

esp_err_t control_init(void);
bool control_upload_lock(void);
void control_upload_unlock(void);
