#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "esp_partition.h"
#include "strip.h"

#define SHOW_MAX_BYTES (0x140000U - 0x1000U)
#define SHOW_MAX_MS 86400000U
#define SHOW_MAX_OPS 65535U
#define SHOW_LOOP_DEPTH 8
#define SHOW_MIN_BYTES (36 + FRAME_BYTES)
#define FADE_INHERIT UINT32_MAX

typedef enum {
    SHOW_FRAME = 1,
    SHOW_PAUSE,
    SHOW_REPEAT,
    SHOW_END_REPEAT,
} show_opcode_t;

typedef struct {
    uint32_t type;
    uint32_t frame_or_duration;
    uint32_t hold_or_fade;
    uint32_t fade;
} show_op_t;

typedef struct {
    const esp_partition_t *partition;
    uint32_t frames;
    uint32_t ops;
    uint32_t hold_ms;
    uint32_t fade_ms;
    uint32_t pause_ms;
    bool loop;
} show_t;

typedef struct {
    const esp_partition_t *partition;
    uint32_t length;
    uint32_t written;
    uint32_t erased;
} show_upload_t;

esp_err_t show_storage_init(show_t *show);
esp_err_t show_upload_begin(show_upload_t *upload, uint32_t length);
esp_err_t show_upload_write(show_upload_t *upload, const void *data, size_t length);
esp_err_t show_upload_commit(const show_upload_t *upload, show_t *show);
esp_err_t show_save_picture(const uint8_t frame[FRAME_BYTES], show_t *show);
esp_err_t show_read_op(const show_t *show, uint32_t index, show_op_t *op);
esp_err_t show_read_frame(const show_t *show, uint32_t index, uint8_t frame[FRAME_BYTES]);
