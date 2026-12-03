#include "main.h"
#include "app_stage1.h"
#include "app_stage2.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>

extern UART_HandleTypeDef huart1;

#define UART_TELEMETRY_PERIOD_MS 1000U
#define WAVE_UART_PERIOD_MS       100U
#define WAVE_PACKET_SAMPLES      10U
#define TEMP_INVALID_MILLIC     (-999999L)

static uint32_t s_last_tx_ms;
static uint32_t s_sequence;
static uint32_t s_last_wave_tx_ms;
static uint32_t s_wave_cursor;
static uint32_t s_wave_overwritten_total;

void AppStage2_Init(void)
{
    s_last_tx_ms = HAL_GetTick();
    s_sequence = 0U;
    s_last_wave_tx_ms = s_last_tx_ms;
    s_wave_cursor = 0U;
    s_wave_overwritten_total = 0U;
}

/* Stage 5 UART frame (same '@...*XX\n' XOR envelope as Stage 2):
 * @W,<first_sample_index>,<count>,<ir0>,<red0>,...,<irN>,<redN>*XX\n
 * Samples are captured at the MAX30100's nominal 100 Hz rate.
 * A packet contains up to 10 pairs and is transmitted every ~100ms.
 */
static void Wave_Transmit(void)
{
    AppStage1_WaveSample samples[WAVE_PACKET_SAMPLES];
    uint32_t cursor = s_wave_cursor;
    uint32_t overwritten = 0U;
    uint16_t n = AppStage1_CopyWave(&cursor, samples,
                                    WAVE_PACKET_SAMPLES, &overwritten);
    if (n == 0U) { return; }

    char payload[192];
    int used = snprintf(payload, sizeof(payload), "W,%lu,%u",
                        (unsigned long)cursor, (unsigned)n);
    if (used <= 0 || (size_t)used >= sizeof(payload)) { return; }
    for (uint16_t i = 0U; i < n; ++i) {
        int added = snprintf(payload + used, sizeof(payload) - (size_t)used,
                             ",%u,%u", (unsigned)samples[i].ir,
                             (unsigned)samples[i].red);
        if (added <= 0 || (size_t)added >= sizeof(payload) - (size_t)used) {
            return;
        }
        used += added;
    }
    uint8_t checksum = 0U;
    for (int i = 0; i < used; ++i) { checksum ^= (uint8_t)payload[i]; }

    char frame[208];
    int frame_len = snprintf(frame, sizeof(frame), "@%s*%02X\n",
                             payload, (unsigned)checksum);
    if (frame_len <= 0 || (size_t)frame_len >= sizeof(frame)) { return; }

    if (HAL_UART_Transmit(&huart1, (uint8_t *)frame,
                          (uint16_t)frame_len, 40U) == HAL_OK) {
        s_wave_cursor = cursor + n;
        s_wave_overwritten_total += overwritten;
    }
}


void AppStage2_Loop(void)
{
    const uint32_t now = HAL_GetTick();
    /* Frequent raw waveform packets are independent of 1 Hz telemetry. */
    if ((uint32_t)(now - s_last_wave_tx_ms) >= WAVE_UART_PERIOD_MS) {
        /* Preserve the 100 ms schedule instead of accumulating jitter. */
        s_last_wave_tx_ms += WAVE_UART_PERIOD_MS;
        Wave_Transmit();
    }

    if ((uint32_t)(now - s_last_tx_ms) < UART_TELEMETRY_PERIOD_MS) {
        return;
    }
    s_last_tx_ms = now;

    AppStage1_Data data;
    AppStage1_GetLatest(&data);

    /* -999999: invalid temperature, -1: invalid BPM / demo SpO2.
       Payload fields (CSV, versioned):
       version,seq,uptime_ms,temp_milliC,ir,red,bpm_x10,spo2_demo_x10,finger
       NOTE: SpO2 is an UNCALIBRATED DEMONSTRATION, not a medical reading.
     */
    const long temperature = data.temperature_valid
                           ? (long)data.temperature_milli_c
                           : TEMP_INVALID_MILLIC;
    const long bpm10 = data.bpm_valid ? (long)data.bpm_x10 : -1L;
    const long spo2demo10 = data.spo2_demo_valid
                          ? (long)data.spo2_demo_x10 : -1L;

    char payload[112];
    int payload_len = snprintf(
        payload, sizeof(payload),
        "1,%lu,%lu,%ld,%u,%u,%ld,%ld,%u",
        (unsigned long)s_sequence,
        (unsigned long)now,
        temperature,
        (unsigned)data.ir_raw,
        (unsigned)data.red_raw,
        bpm10,
        spo2demo10,
        (unsigned)data.finger_present
    );
    if (payload_len <= 0 || (size_t)payload_len >= sizeof(payload)) {
        return;
    }

    /* XOR checksum of ASCII payload bytes between '@' and '*'. */
    uint8_t checksum = 0U;
    for (int i = 0; i < payload_len; ++i) {
        checksum ^= (uint8_t)payload[i];
    }

    char frame[128];
    int frame_len = snprintf(frame, sizeof(frame),
                             "@%s*%02X\n", payload, (unsigned)checksum);
    if (frame_len <= 0 || (size_t)frame_len >= sizeof(frame)) {
        return;
    }

    if (HAL_UART_Transmit(&huart1, (uint8_t *)frame,
                          (uint16_t)frame_len, 30U) == HAL_OK) {
        s_sequence++;
    }
}
