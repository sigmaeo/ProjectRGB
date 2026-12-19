#include "strip.h"

#include <string.h>
#include "driver/spi_master.h"
#include "driver/gpio.h"

#ifdef CONFIG_RGB_SPEED_400
#define SPI_HZ 4000000
#else
#define SPI_HZ 8000000
#endif

// Ten SPI clocks per LED bit. A zero is high for 2 clocks; a one for 5.
#define ENCODED_BYTE_SIZE 10
#define RESET_BYTES ((CONFIG_RGB_RESET_US * (SPI_HZ / 1000000) + 7) / 8)

static spi_device_handle_t device;
static uint8_t wire_channels[4];
static size_t channel_count;
static uint8_t encoded[256][ENCODED_BYTE_SIZE];
static uint8_t *dma_buffer;
static size_t transfer_bytes;

esp_err_t strip_init(void)
{
    const char *order = CONFIG_RGB_WIRE_ORDER;
    const char *rgba = "RGBW";
    channel_count = strlen(order);
    if (channel_count != 3 && channel_count != 4) {
        return ESP_ERR_INVALID_ARG;
    }
    unsigned seen = 0;
    for (size_t i = 0; i < channel_count; ++i) {
        const char *channel = strchr(rgba, order[i]);
        if (!channel || (size_t)(channel - rgba) >= channel_count) {
            return ESP_ERR_INVALID_ARG;
        }
        wire_channels[i] = channel - rgba;
        seen |= 1U << wire_channels[i];
    }
    if (seen != (1U << channel_count) - 1) {
        return ESP_ERR_INVALID_ARG;
    }

    for (unsigned value = 0; value < 256; ++value) {
        for (unsigned bit = 0; bit < 8; ++bit) {
            const unsigned high = (value & (0x80U >> bit)) ? 5 : 2;
            for (unsigned offset = 0; offset < high; ++offset) {
                const unsigned clock = 10 * bit + offset;
                encoded[value][clock / 8] |= 0x80U >> (clock % 8);
            }
        }
    }

    transfer_bytes = PIXEL_COUNT * channel_count * ENCODED_BYTE_SIZE + RESET_BYTES;
    // Pad the trailing low interval to keep DMA transfers word-aligned.
    transfer_bytes = (transfer_bytes + 3) & ~(size_t)3;
    const spi_bus_config_t bus = {
        .mosi_io_num = CONFIG_RGB_DATA_GPIO,
        .miso_io_num = -1,
        .sclk_io_num = -1,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .data4_io_num = -1,
        .data5_io_num = -1,
        .data6_io_num = -1,
        .data7_io_num = -1,
        .max_transfer_sz = transfer_bytes,
    };
    const spi_device_interface_config_t config = {
        .clock_speed_hz = SPI_HZ,
        .spics_io_num = -1,
        .flags = SPI_DEVICE_HALFDUPLEX,
        .queue_size = 1,
    };
    esp_err_t err = gpio_set_pull_mode(CONFIG_RGB_DATA_GPIO, GPIO_PULLDOWN_ONLY);
    if (err != ESP_OK) {
        return err;
    }
    err = spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_CH_AUTO);
    if (err != ESP_OK) {
        return err;
    }
    err = spi_bus_add_device(SPI2_HOST, &config, &device);
    if (err != ESP_OK) {
        return err;
    }
    dma_buffer = spi_bus_dma_memory_alloc(SPI2_HOST, transfer_bytes, 0);
    if (!dma_buffer) {
        return ESP_ERR_NO_MEM;
    }
    memset(dma_buffer, 0, transfer_bytes);
    return ESP_OK;
}

esp_err_t strip_send(const uint8_t frame[FRAME_BYTES])
{
    uint8_t *output = dma_buffer;
    for (size_t pixel = 0; pixel < PIXEL_COUNT; ++pixel) {
        for (size_t channel = 0; channel < channel_count; ++channel) {
            const uint8_t level = frame[4 * pixel + wire_channels[channel]];
            memcpy(output, encoded[level], ENCODED_BYTE_SIZE);
            output += ENCODED_BYTE_SIZE;
        }
    }
    spi_transaction_t transaction = {
        .length = transfer_bytes * 8,
        .tx_buffer = dma_buffer,
    };
    return spi_device_transmit(device, &transaction);
}
