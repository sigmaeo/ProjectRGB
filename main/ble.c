#include "ble.h"

#include <stdatomic.h>
#include <string.h>
#include "board.h"
#include "control.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "host/ble_att.h"
#include "host/ble_hs.h"
#include "host/ble_sm.h"
#include "host/ble_store.h"
#include "nimble/hci_common.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "player.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "host/util/util.h"

#define DEVICE_NAME "RGB-NanoC6"
#define ADVERTISED_NAME "RGB-Nano"
#define DISCOVERY_MS 120000
#define UUID(part) BLE_UUID128_INIT(0x1a, 0x89, 0x5a, 0x81, 0xf8, 0x21, 0xab, 0xb8, \
                                  0x8d, 0x4c, 0x90, 0xf3, part, 0x00, 0xe4, 0xb2)
#define PACKET_LIMIT 244

enum {
    CMD_OFF = 1, CMD_POWER, CMD_PIXEL, CMD_LIVE, CMD_UPLOAD, CMD_CANCEL,
    CMD_PLAY, CMD_PATTERN, CMD_CHUNK, CMD_MEASURE_BEGIN, CMD_MEASURE_END, CMD_BURST, CMD_PATCH,
    CMD_SCENE, CMD_SCENE_UPDATE,
};

static const ble_uuid128_t service_id = UUID(1);
static const ble_uuid128_t info_id = UUID(2);
static const ble_uuid128_t command_id = UUID(3);
static const ble_uuid128_t phase_id = UUID(4);
static const ble_uuid128_t status_id = UUID(5);
static uint8_t address_type;
static atomic_int radio;
static atomic_bool host_started;
static uint16_t connected = BLE_HS_CONN_HANDLE_NONE;
static uint16_t status_handle;
static bool status_subscribed;
static bool pairing_advertisement;
static int64_t discovery_until;
static struct ble_npl_event open_event;
static struct ble_npl_event advertise_event;
static struct ble_npl_event status_event;
static struct ble_npl_callout window_timer;
static bool uploading;
static bool measuring;
static size_t live_bytes;
static enum { TRANSFER_NONE, TRANSFER_LIVE, TRANSFER_SCENE } receiving;
static scene_config_t pending_scene;
static show_upload_t upload;
static uint8_t live[FRAME_BYTES];
static uint8_t burst_frame[FRAME_BYTES];
static SemaphoreHandle_t burst_lock;
static TaskHandle_t burst_handle;
static uint16_t phase_handle;
static uint16_t burst_connection;
static uint16_t burst_period;
static bool burst_running;
static uint32_t burst_revision;

void ble_store_config_init(void);

const char *projectrgb_ble_status(void)
{
    switch (projectrgb_ble_state()) {
    case PROJECTRGB_BLE_IDLE: return "idle";
    case PROJECTRGB_BLE_ADVERTISING: return "advertising";
    case PROJECTRGB_BLE_CONNECTED: return "connected";
    case PROJECTRGB_BLE_APP_READY: return "app-ready";
    case PROJECTRGB_BLE_ERROR: return "error";
    default: return "starting";
    }
}

projectrgb_ble_state_t projectrgb_ble_state(void)
{
    return atomic_load(&radio);
}

esp_err_t projectrgb_ble_open_window(void)
{
    if (!atomic_load(&host_started)) return ESP_ERR_INVALID_STATE;
    ble_npl_eventq_put(nimble_port_get_dflt_eventq(), &open_event);
    return ESP_OK;
}

void projectrgb_ble_publish_status(void)
{
    if (projectrgb_ble_state() == PROJECTRGB_BLE_APP_READY) {
        ble_npl_eventq_put(nimble_port_get_dflt_eventq(), &status_event);
    }
}

static void reset_transfer(void)
{
    if (uploading) {
        control_upload_unlock();
        uploading = false;
    }
    receiving = TRANSFER_NONE;
    live_bytes = 0;
}

static esp_err_t append(const uint8_t *data, size_t length)
{
    if (uploading) {
        const esp_err_t written = length ? show_upload_write(&upload, data, length) : ESP_OK;
        if (written != ESP_OK) {
            reset_transfer();
            return written;
        }
        if (upload.written == upload.length) {
            show_t show;
            const esp_err_t err = show_upload_commit(&upload, &show);
            if (err == ESP_OK) {
                player_install(&show);
            }
            reset_transfer();
            return err;
        }
        return ESP_OK;
    }
    const size_t expected = receiving == TRANSFER_SCENE ? 2 * pending_scene.count : FRAME_BYTES;
    if (receiving == TRANSFER_NONE || length > expected - live_bytes) {
        reset_transfer();
        return ESP_ERR_INVALID_SIZE;
    }
    memcpy(live + live_bytes, data, length);
    live_bytes += length;
    if (live_bytes == expected) {
        const bool scene = receiving == TRANSFER_SCENE;
        reset_transfer();
        if (scene) {
            for (unsigned i = 0; i < pending_scene.count; ++i) {
                pending_scene.order[i] = live[2 * i] | (live[2 * i + 1] << 8);
            }
            return player_scene(&pending_scene);
        }
        return player_live(live);
    }
    return ESP_OK;
}

static esp_err_t pattern(uint8_t frame[FRAME_BYTES], uint8_t mode, uint8_t bit, bool inverted)
{
    if ((mode != 1 && mode != 2) || (bit != UINT8_MAX && bit > 9)) {
        return ESP_ERR_INVALID_ARG;
    }
    for (unsigned index = 0; index < PIXEL_COUNT; ++index) {
        const unsigned id = index + 1;
        const unsigned gray = id ^ (id >> 1);
        const bool on = bit == UINT8_MAX || (((gray >> bit) & 1U) != inverted);
        uint8_t *color = frame + 4 * index;
        color[0] = on ? 192 : 0;
        color[1] = (mode == 2 && bit != UINT8_MAX ? !on : on) ? 192 : 0;
        color[2] = (mode == 1 || bit == UINT8_MAX) && on ? 192 : 0;
        color[3] = 0;
    }
    return player_live(frame);
}

static void stop_burst(void)
{
    xSemaphoreTake(burst_lock, portMAX_DELAY);
    burst_running = false;
    ++burst_revision;
    xSemaphoreGive(burst_lock);
    xTaskNotifyGive(burst_handle);
}

static void burst_task(void *arg)
{
    unsigned bits = 0;
    for (unsigned id = PIXEL_COUNT; id; id >>= 1) ++bits;
    for (;;) {
        xSemaphoreTake(burst_lock, portMAX_DELAY);
        const bool start = burst_running;
        const uint32_t revision = burst_revision;
        if (start) ulTaskNotifyTake(pdTRUE, 0);
        xSemaphoreGive(burst_lock);
        if (!start) {
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        for (unsigned phase = 0; phase <= 2 + 2 * bits; ++phase) {
            xSemaphoreTake(burst_lock, portMAX_DELAY);
            if (!burst_running || revision != burst_revision) {
                xSemaphoreGive(burst_lock);
                break;
            }
            uint8_t report = phase;
            esp_err_t err;
            if (phase == 0 || phase == 2 + 2 * bits) {
                err = player_off();
                if (phase) report = UINT8_MAX;
            } else if (phase == 1) {
                err = pattern(burst_frame, 2, UINT8_MAX, false);
            } else {
                err = pattern(burst_frame, 2, (phase - 2) / 2, (phase - 2) % 2);
            }
            if (err != ESP_OK) report = UINT8_MAX - 1;
            if (report >= UINT8_MAX - 1) burst_running = false;
            const uint16_t connection = burst_connection, period = burst_period;
            xSemaphoreGive(burst_lock);
            struct os_mbuf *packet = ble_hs_mbuf_from_flat(&report, sizeof(report));
            if (!packet || ble_gatts_notify_custom(connection, phase_handle, packet) != 0) {
                xSemaphoreTake(burst_lock, portMAX_DELAY);
                if (revision == burst_revision) {
                    burst_running = false;
                    player_off();
                }
                xSemaphoreGive(burst_lock);
                break;
            }
            if (report >= UINT8_MAX - 1) break;
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(period));
        }
    }
}

static uint32_t read_u32(const uint8_t *data)
{
    return (uint32_t)data[0] | ((uint32_t)data[1] << 8) | ((uint32_t)data[2] << 16) | ((uint32_t)data[3] << 24);
}

static scene_settings_t read_scene_settings(const uint8_t *data)
{
    return (scene_settings_t){.effect = data[0], .brightness = data[1], .controls = {data[2], data[3], data[4]}};
}

static esp_err_t execute(uint16_t conn, const uint8_t *data, size_t length)
{
    switch (data[0]) {
    case CMD_OFF:
        if (length == 1) return player_off();
        break;
    case CMD_POWER:
        if (length == 2 && data[1] <= 1) return player_power(data[1]);
        break;
    case CMD_PIXEL:
        if (length == 8 && data[7] <= 1) return player_pixel(data[1] | (data[2] << 8), data + 3, data[7]);
        break;
    case CMD_LIVE:
        reset_transfer();
        receiving = TRANSFER_LIVE;
        return append(data + 1, length - 1);
    case CMD_UPLOAD:
        if (length < 5 || measuring) break;
        reset_transfer();
        if (!control_upload_lock()) return ESP_ERR_INVALID_STATE;
        uploading = true;
        const esp_err_t err = show_upload_begin(&upload, read_u32(data + 1));
        if (err == ESP_OK) return append(data + 5, length - 5);
        reset_transfer();
        return err;
    case CMD_CANCEL:
        if (length != 1) break;
        reset_transfer();
        return ESP_OK;
    case CMD_PLAY:
        if (length == 1) return player_play();
        break;
    case CMD_PATTERN:
        if (measuring && length == 4 && data[3] <= 1) {
            reset_transfer();
            return pattern(live, data[1], data[2], data[3]);
        }
        break;
    case CMD_CHUNK:
        if (length > 1) return append(data + 1, length - 1);
        break;
    case CMD_MEASURE_BEGIN:
        if (length != 1) break;
        reset_transfer();
        stop_burst();
        measuring = true;
        const esp_err_t off = player_off();
        return off == ESP_OK ? player_power(true) : off;
    case CMD_MEASURE_END:
        if (length != 1) break;
        measuring = false;
        stop_burst();
        return player_off();
    case CMD_BURST: {
        if (!measuring || length != 3) break;
        const uint16_t period = data[1] | (data[2] << 8);
        if (period < 75 || period > 2500) break;
        xSemaphoreTake(burst_lock, portMAX_DELAY);
        const bool available = !burst_running;
        if (available) {
            burst_connection = conn;
            burst_period = period;
            burst_running = true;
            ++burst_revision;
            xTaskNotifyGive(burst_handle);
        }
        xSemaphoreGive(burst_lock);
        return available ? ESP_OK : ESP_ERR_INVALID_STATE;
    }
    case CMD_PATCH:
        if (length > 1 && (length - 1) % 6 == 0) return player_patch(data + 1, (length - 1) / 6);
        break;
    case CMD_SCENE:
        if (length < 8 || measuring) break;
        reset_transfer();
        pending_scene.settings = read_scene_settings(data + 1);
        pending_scene.count = data[6] | (data[7] << 8);
        if (!scene_valid_settings(&pending_scene.settings) || !pending_scene.count ||
            pending_scene.count > PIXEL_COUNT) break;
        receiving = TRANSFER_SCENE;
        return append(data + 8, length - 8);
    case CMD_SCENE_UPDATE:
        if (length == 6 && !measuring) {
            const scene_settings_t settings = read_scene_settings(data + 1);
            return player_scene_update(&settings);
        }
        break;
    }
    return ESP_ERR_INVALID_ARG;
}

static void pack_info(uint16_t conn, uint8_t value[18])
{
    const player_status_t state = player_status();
    const uint16_t mtu = ble_att_mtu(conn);
    const uint16_t bytes = mtu >= 23 ? mtu - 3 : 20;
    const uint32_t max = SHOW_MAX_BYTES;
    const uint8_t info[18] = {
        2, PIXEL_COUNT & 255, PIXEL_COUNT >> 8, state.powered,
        bytes > PACKET_LIMIT ? PACKET_LIMIT : bytes, strlen(CONFIG_RGB_WIRE_ORDER),
        max & 255, (max >> 8) & 255, (max >> 16) & 255, max >> 24,
        state.frames & 255, (state.frames >> 8) & 255, (state.frames >> 16) & 255, state.frames >> 24,
    };
    memcpy(value, info, sizeof(info));
    memcpy(value + 14, CONFIG_RGB_WIRE_ORDER, value[5]);
}

static void publish(struct ble_npl_event *event)
{
    if (connected == BLE_HS_CONN_HANDLE_NONE || !status_subscribed) return;
    uint8_t value[18];
    pack_info(connected, value);
    struct os_mbuf *packet = ble_hs_mbuf_from_flat(value, sizeof(value));
    if (packet) ble_gatts_notify_custom(connected, status_handle, packet);
}

static int gatt_access(uint16_t conn, uint16_t attr, struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    if (ctxt->op == BLE_GATT_ACCESS_OP_READ_CHR) {
        uint8_t value[18];
        pack_info(conn, value);
        return os_mbuf_append(ctxt->om, value, sizeof(value)) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
    }
    const uint16_t length = OS_MBUF_PKTLEN(ctxt->om);
    uint8_t packet[PACKET_LIMIT];
    if (ctxt->op != BLE_GATT_ACCESS_OP_WRITE_CHR || !length || length > sizeof(packet) ||
        os_mbuf_copydata(ctxt->om, 0, length, packet) != 0) {
        return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    }
    if (execute(conn, packet, length) != ESP_OK) {
        board_error();
        return BLE_ATT_ERR_UNLIKELY;
    }
    // The control characteristic accepts writes only after the BLE link is encrypted.
    atomic_store(&radio, PROJECTRGB_BLE_APP_READY);
    return 0;
}

static const struct ble_gatt_chr_def characteristics[] = {
    {.uuid = &info_id.u, .access_cb = gatt_access, .flags = BLE_GATT_CHR_F_READ},
    {.uuid = &command_id.u, .access_cb = gatt_access, .flags = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_ENC},
    {.uuid = &phase_id.u, .access_cb = gatt_access, .flags = BLE_GATT_CHR_F_NOTIFY, .val_handle = &phase_handle},
    {.uuid = &status_id.u, .access_cb = gatt_access, .flags = BLE_GATT_CHR_F_NOTIFY, .val_handle = &status_handle},
    {0},
};

static const struct ble_gatt_svc_def services[] = {
    {.type = BLE_GATT_SVC_TYPE_PRIMARY, .uuid = &service_id.u, .characteristics = characteristics},
    {0},
};

static int gap_event(struct ble_gap_event *event, void *arg);

static void advertise(void)
{
    if (connected != BLE_HS_CONN_HANDLE_NONE || !ble_hs_synced()) return;
    const bool pairing = esp_timer_get_time() < discovery_until;
    if (ble_gap_adv_active()) {
        if (pairing == pairing_advertisement) return;
        if (ble_gap_adv_stop() != 0) goto error;
        ble_npl_eventq_put(nimble_port_get_dflt_eventq(), &advertise_event);
        return;
    }
    if (!pairing) {
        ble_addr_t peers[CONFIG_BT_NIMBLE_MAX_BONDS];
        int count;
        if (ble_store_util_bonded_peers(peers, &count, CONFIG_BT_NIMBLE_MAX_BONDS) != 0) goto error;
        if (!count) {
            atomic_store(&radio, PROJECTRGB_BLE_IDLE);
            return;
        }
        // NimBLE may return identity address types; the controller list takes public/random.
        for (int i = 0; i < count; ++i) peers[i].type &= 1;
        if (ble_gap_wl_set(peers, count) != 0) goto error;
    }
    _Static_assert(3 + 18 + 2 + sizeof(ADVERTISED_NAME) - 1 <= 31, "BLE legacy advertisement too long");
    const struct ble_hs_adv_fields fields = {
        .flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP,
        .uuids128 = &service_id, .num_uuids128 = 1, .uuids128_is_complete = 1,
        .name = (const uint8_t *)ADVERTISED_NAME, .name_len = sizeof(ADVERTISED_NAME) - 1,
    };
    const struct ble_hs_adv_fields scan = {
        .name = (const uint8_t *)DEVICE_NAME, .name_len = sizeof(DEVICE_NAME) - 1, .name_is_complete = 1,
    };
    const struct ble_hs_adv_fields reconnect = {.flags = BLE_HS_ADV_F_BREDR_UNSUP};
    const struct ble_hs_adv_fields empty = {0};
    const struct ble_gap_adv_params parameters = {
        .conn_mode = BLE_GAP_CONN_MODE_UND, .disc_mode = pairing ? BLE_GAP_DISC_MODE_GEN : BLE_GAP_DISC_MODE_NON,
        .filter_policy = pairing ? BLE_HCI_ADV_FILT_NONE : BLE_HCI_ADV_FILT_BOTH,
        .itvl_min = BLE_GAP_ADV_ITVL_MS(pairing ? 60 : 100), .itvl_max = BLE_GAP_ADV_ITVL_MS(pairing ? 100 : 150),
    };
    if (ble_gap_adv_set_fields(pairing ? &fields : &reconnect) == 0 &&
        ble_gap_adv_rsp_set_fields(pairing ? &scan : &empty) == 0 &&
        ble_gap_adv_start(address_type, NULL, BLE_HS_FOREVER, &parameters, gap_event, NULL) == 0) {
        pairing_advertisement = pairing;
        atomic_store(&radio, pairing ? PROJECTRGB_BLE_ADVERTISING : PROJECTRGB_BLE_IDLE);
        return;
    }
error:
    atomic_store(&radio, PROJECTRGB_BLE_ERROR);
}

static void restart_advertising(struct ble_npl_event *event)
{
    advertise();
}

static void finish_window(struct ble_npl_event *event)
{
    const int64_t remaining = discovery_until - esp_timer_get_time();
    if (remaining > 0) {
        ble_npl_callout_reset(&window_timer, ble_npl_time_ms_to_ticks32((remaining + 999) / 1000));
    } else {
        advertise();
    }
}

static void open_window(struct ble_npl_event *event)
{
    discovery_until = esp_timer_get_time() + (int64_t)DISCOVERY_MS * 1000;
    ble_npl_callout_reset(&window_timer, ble_npl_time_ms_to_ticks32(DISCOVERY_MS));
    advertise();
}

static int gap_event(struct ble_gap_event *event, void *arg)
{
    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status) {
            advertise();
        } else {
            connected = event->connect.conn_handle;
            atomic_store(&radio, PROJECTRGB_BLE_CONNECTED);
            const struct ble_gap_upd_params parameters = {
                .itvl_min = 9, .itvl_max = 18, .latency = 0, .supervision_timeout = 400,
            };
            ble_gap_update_params(event->connect.conn_handle, &parameters);
        }
        break;
    case BLE_GAP_EVENT_DISCONNECT:
        connected = BLE_HS_CONN_HANDLE_NONE;
        status_subscribed = false;
        reset_transfer();
        if (measuring) {
            measuring = false;
            stop_burst();
            player_off();
        }
        advertise();
        break;
    case BLE_GAP_EVENT_ADV_COMPLETE:
        advertise();
        break;
    case BLE_GAP_EVENT_ENC_CHANGE:
        if (event->enc_change.status) board_error();
        break;
    case BLE_GAP_EVENT_SUBSCRIBE:
        if (event->subscribe.attr_handle == status_handle) status_subscribed = event->subscribe.cur_notify;
        break;
    }
    return 0;
}

static void sync(void)
{
    if (ble_hs_util_ensure_addr(0) == 0 && ble_hs_id_infer_auto(0, &address_type) == 0) {
        advertise();
    } else {
        atomic_store(&radio, PROJECTRGB_BLE_ERROR);
    }
}

static void reset(int reason)
{
    connected = BLE_HS_CONN_HANDLE_NONE;
    status_subscribed = false;
    reset_transfer();
    if (measuring) {
        measuring = false;
        stop_burst();
        player_off();
    }
    atomic_store(&radio, PROJECTRGB_BLE_ERROR);
}

static void host_task(void *arg)
{
    nimble_port_run();
    nimble_port_freertos_deinit();
}

esp_err_t projectrgb_ble_init(void)
{
    atomic_store(&radio, PROJECTRGB_BLE_ERROR);
    const esp_err_t err = nimble_port_init();
    if (err != ESP_OK) return err;
    burst_lock = xSemaphoreCreateMutex();
    if (!burst_lock || xTaskCreate(burst_task, "mapping", 4096, NULL, 5, &burst_handle) != pdPASS) return ESP_ERR_NO_MEM;
    ble_hs_cfg.sync_cb = sync;
    ble_hs_cfg.reset_cb = reset;
    ble_hs_cfg.store_status_cb = ble_store_util_status_rr;
    ble_hs_cfg.sm_io_cap = BLE_HS_IO_NO_INPUT_OUTPUT;
    ble_hs_cfg.sm_bonding = 1;
    ble_hs_cfg.sm_sc = 1;
    ble_hs_cfg.sm_our_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_store_config_init();
    ble_svc_gap_init();
    ble_svc_gatt_init();
    if (ble_svc_gap_device_name_set(DEVICE_NAME) != 0 || ble_gatts_count_cfg(services) != 0 ||
        ble_gatts_add_svcs(services) != 0 || ble_att_set_preferred_mtu(247) != 0) {
        return ESP_FAIL;
    }
    ble_npl_event_init(&open_event, open_window, NULL);
    ble_npl_event_init(&advertise_event, restart_advertising, NULL);
    ble_npl_event_init(&status_event, publish, NULL);
    if (ble_npl_callout_init(&window_timer, nimble_port_get_dflt_eventq(), finish_window, NULL) != 0) {
        return ESP_FAIL;
    }
    atomic_store(&radio, PROJECTRGB_BLE_STARTING);
    atomic_store(&host_started, true);
    nimble_port_freertos_init(host_task);
    return ESP_OK;
}
