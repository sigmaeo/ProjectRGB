idf_component_register(SRCS "main.c" "strip.c" "show.c" "player.c" "scene.c" "control.c" "ble.c" "board.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES esp_driver_spi esp_driver_gpio esp_driver_rmt esp_driver_usb_serial_jtag
                                     esp_timer esp_partition esp_hw_support nvs_flash bt)
