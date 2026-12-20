#pragma once

#include "esp_err.h"

typedef enum {
    PROJECTRGB_BLE_STARTING,
    PROJECTRGB_BLE_IDLE,
    PROJECTRGB_BLE_ADVERTISING,
    PROJECTRGB_BLE_CONNECTED,
    PROJECTRGB_BLE_APP_READY,
    PROJECTRGB_BLE_ERROR,
} projectrgb_ble_state_t;

esp_err_t projectrgb_ble_init(void);
esp_err_t projectrgb_ble_open_window(void);
projectrgb_ble_state_t projectrgb_ble_state(void);
const char *projectrgb_ble_status(void);
void projectrgb_ble_publish_status(void);
