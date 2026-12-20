#include "control.h"
#include "ble.h"
#include "board.h"
#include "nvs_flash.h"
#include "player.h"

void app_main(void)
{
    ESP_ERROR_CHECK(nvs_flash_init());
    show_t show;
    ESP_ERROR_CHECK(show_storage_init(&show));
    ESP_ERROR_CHECK(player_init(&show));
    ESP_ERROR_CHECK(control_init());
    ESP_ERROR_CHECK(board_init());
    if (projectrgb_ble_init() != ESP_OK) board_error();
}
