#include "show.h"

#include <string.h>
#include "esp_rom_crc.h"

#define SECTOR_SIZE 4096U
#define COMMITTED 0x314d4f43U  // COM1 in little endian
#define SHOW_MAGIC 0x31534752U // RGS1 in little endian
#define SHOW_VERSION 1
#define MAX_REPEAT 65535U

typedef struct {
    uint32_t marker;
    uint32_t generation;
    uint32_t length;
} commit_t;

typedef struct {
    uint32_t magic;
    uint16_t version;
    uint16_t pixels;
    uint32_t frames;
    uint32_t ops;
    uint32_t hold_ms;
    uint32_t fade_ms;
    uint32_t pause_ms;
    uint32_t loop;
    uint32_t crc;
} show_header_t;

_Static_assert(sizeof(show_header_t) == 36, "Unexpected show header size");
_Static_assert(sizeof(show_op_t) == 16, "Unexpected instruction size");
_Static_assert(sizeof(commit_t) == 12, "Unexpected commit record size");

static const esp_partition_t *slots[2];
static unsigned active_slot;
static uint32_t generation;

esp_err_t show_read_op(const show_t *show, uint32_t index, show_op_t *op)
{
    return esp_partition_read(show->partition,
                              SECTOR_SIZE + sizeof(show_header_t) + index * sizeof(*op),
                              op, sizeof(*op));
}

esp_err_t show_read_frame(const show_t *show, uint32_t index, uint8_t frame[FRAME_BYTES])
{
    const size_t offset = SECTOR_SIZE + sizeof(show_header_t) + show->ops * sizeof(show_op_t);
    return esp_partition_read(show->partition, offset + index * FRAME_BYTES, frame, FRAME_BYTES);
}

static esp_err_t validate_ops(const show_t *show)
{
    unsigned depth = 0;
    bool has_duration[SHOW_LOOP_DEPTH + 1] = {false};
    for (uint32_t i = 0; i < show->ops; ++i) {
        show_op_t op;
        esp_err_t err = show_read_op(show, i, &op);
        if (err != ESP_OK) {
            return err;
        }
        switch (op.type) {
        case SHOW_FRAME:
            if (op.frame_or_duration >= show->frames || !op.hold_or_fade ||
                op.hold_or_fade > SHOW_MAX_MS || (op.fade > SHOW_MAX_MS && op.fade != FADE_INHERIT)) {
                return ESP_ERR_INVALID_ARG;
            }
            has_duration[depth] = true;
            break;
        case SHOW_PAUSE:
            if (op.frame_or_duration > SHOW_MAX_MS || op.hold_or_fade > SHOW_MAX_MS || op.fade) {
                return ESP_ERR_INVALID_ARG;
            }
            has_duration[depth] |= op.frame_or_duration > 0;
            break;
        case SHOW_REPEAT:
            if (depth == SHOW_LOOP_DEPTH || !op.frame_or_duration || op.frame_or_duration > MAX_REPEAT ||
                op.hold_or_fade || op.fade) {
                return ESP_ERR_INVALID_ARG;
            }
            has_duration[++depth] = false;
            break;
        case SHOW_END_REPEAT:
            if (!depth || !has_duration[depth] || op.frame_or_duration || op.hold_or_fade || op.fade) {
                return ESP_ERR_INVALID_ARG;
            }
            has_duration[--depth] = true;
            break;
        default:
            return ESP_ERR_INVALID_ARG;
        }
    }
    return (!depth && (!show->ops || has_duration[0])) ? ESP_OK : ESP_ERR_INVALID_ARG;
}

static esp_err_t validate(const esp_partition_t *partition, uint32_t length, show_t *show)
{
    if (length < SHOW_MIN_BYTES || length > SHOW_MAX_BYTES) {
        return ESP_ERR_INVALID_SIZE;
    }
    show_header_t header;
    esp_err_t err = esp_partition_read(partition, SECTOR_SIZE, &header, sizeof(header));
    if (err != ESP_OK) {
        return err;
    }
    if (header.magic != SHOW_MAGIC || header.version != SHOW_VERSION || header.pixels != PIXEL_COUNT ||
        !header.frames || header.frames > SHOW_MAX_BYTES / FRAME_BYTES || header.ops > SHOW_MAX_OPS ||
        !header.hold_ms || header.hold_ms > SHOW_MAX_MS || header.fade_ms > SHOW_MAX_MS ||
        header.pause_ms > SHOW_MAX_MS || header.loop > 1 ||
        sizeof(header) + header.ops * sizeof(show_op_t) + header.frames * FRAME_BYTES != length) {
        return ESP_ERR_INVALID_ARG;
    }

    uint32_t crc = esp_rom_crc32_le(0, (const uint8_t *)&header, offsetof(show_header_t, crc));
    uint8_t buffer[1024];
    for (uint32_t offset = sizeof(header); offset < length;) {
        const uint32_t remaining = length - offset;
        const size_t chunk = remaining < sizeof(buffer) ? remaining : sizeof(buffer);
        err = esp_partition_read(partition, SECTOR_SIZE + offset, buffer, chunk);
        if (err != ESP_OK) {
            return err;
        }
        crc = esp_rom_crc32_le(crc, buffer, chunk);
        offset += chunk;
    }
    if (crc != header.crc) {
        return ESP_ERR_INVALID_CRC;
    }

    *show = (show_t){
        .partition = partition, .frames = header.frames, .ops = header.ops,
        .hold_ms = header.hold_ms, .fade_ms = header.fade_ms, .pause_ms = header.pause_ms,
        .loop = header.loop,
    };
    return validate_ops(show);
}

esp_err_t show_storage_init(show_t *show)
{
    *show = (show_t){0};
    slots[0] = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "show_a");
    slots[1] = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "show_b");
    if (!slots[0] || !slots[1] || slots[0]->size < SHOW_MAX_BYTES + SECTOR_SIZE ||
        slots[1]->size < SHOW_MAX_BYTES + SECTOR_SIZE) {
        return ESP_ERR_NOT_FOUND;
    }

    commit_t commits[2];
    for (unsigned i = 0; i < 2; ++i) {
        esp_err_t err = esp_partition_read(slots[i], 0, &commits[i], sizeof(commits[i]));
        if (err != ESP_OK) {
            return err;
        }
    }
    const unsigned newest = commits[1].marker == COMMITTED &&
                            (commits[0].marker != COMMITTED ||
                             (int32_t)(commits[1].generation - commits[0].generation) > 0);
    for (unsigned attempt = 0; attempt < 2; ++attempt) {
        const unsigned i = newest ^ attempt;
        show_t candidate;
        if (commits[i].marker == COMMITTED && validate(slots[i], commits[i].length, &candidate) == ESP_OK) {
            *show = candidate;
            active_slot = i;
            generation = commits[i].generation;
            break;
        }
    }
    return ESP_OK;
}

esp_err_t show_upload_begin(show_upload_t *upload, uint32_t length)
{
    if (length < SHOW_MIN_BYTES || length > SHOW_MAX_BYTES) {
        return ESP_ERR_INVALID_SIZE;
    }
    const esp_partition_t *partition = slots[active_slot ^ 1U];
    esp_err_t err = esp_partition_erase_range(partition, 0, SECTOR_SIZE);
    if (err == ESP_OK) {
        *upload = (show_upload_t){.partition = partition, .length = length, .erased = SECTOR_SIZE};
    }
    return err;
}

esp_err_t show_save_picture(const uint8_t frame[FRAME_BYTES], show_t *show)
{
    show_header_t header = {
        .magic = SHOW_MAGIC, .version = SHOW_VERSION, .pixels = PIXEL_COUNT,
        .frames = 1, .hold_ms = 1000,
    };
    uint32_t crc = esp_rom_crc32_le(0, (const uint8_t *)&header, offsetof(show_header_t, crc));
    header.crc = esp_rom_crc32_le(crc, frame, FRAME_BYTES);

    show_upload_t upload;
    esp_err_t err = show_upload_begin(&upload, sizeof(header) + FRAME_BYTES);
    if (err == ESP_OK) {
        err = show_upload_write(&upload, &header, sizeof(header));
    }
    if (err == ESP_OK) {
        err = show_upload_write(&upload, frame, FRAME_BYTES);
    }
    return err == ESP_OK ? show_upload_commit(&upload, show) : err;
}

esp_err_t show_upload_write(show_upload_t *upload, const void *data, size_t length)
{
    if (length > upload->length - upload->written) {
        return ESP_ERR_INVALID_SIZE;
    }
    const uint32_t offset = SECTOR_SIZE + upload->written;
    while (upload->erased < offset + length) {
        esp_err_t err = esp_partition_erase_range(upload->partition, upload->erased, SECTOR_SIZE);
        if (err != ESP_OK) {
            return err;
        }
        upload->erased += SECTOR_SIZE;
    }
    esp_err_t err = esp_partition_write(upload->partition, offset, data, length);
    if (err == ESP_OK) {
        upload->written += length;
    }
    return err;
}

esp_err_t show_upload_commit(const show_upload_t *upload, show_t *show)
{
    if (upload->written != upload->length) {
        return ESP_ERR_INVALID_SIZE;
    }
    esp_err_t err = validate(upload->partition, upload->length, show);
    if (err != ESP_OK) {
        return err;
    }
    // The marker is written last. Until then the other slot is the last committed show.
    const commit_t commit = {.marker = COMMITTED, .generation = generation + 1, .length = upload->length};
    err = esp_partition_write(upload->partition, sizeof(commit.marker), &commit.generation,
                              sizeof(commit) - sizeof(commit.marker));
    if (err == ESP_OK) {
        err = esp_partition_write(upload->partition, 0, &commit.marker, sizeof(commit.marker));
    }
    if (err == ESP_OK) {
        generation = commit.generation;
        active_slot ^= 1U;
    }
    return err;
}
