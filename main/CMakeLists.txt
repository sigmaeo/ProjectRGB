idf_component_register(SRCS "main.c" "strip.c" "show.c" "player.c" "control.c" "web.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES esp_driver_spi esp_driver_gpio esp_driver_usb_serial_jtag
                                     esp_timer esp_partition esp_wifi esp_event esp_netif nvs_flash lwip esp_http_server
                       EMBED_FILES "../docs/index.html" "../docs/styles.css" "../docs/app.js"
                                   "../docs/core.mjs" "../docs/strings.mjs")
