#include "main.h"
#include "app_stage1.h"
#include "app_stage2.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>

extern UART_HandleTypeDef huart1;

#define UART_TELEMETRY_PERIOD_MS 1000U
#define TEMP_INVALID_MILLIC     (-999999L)

static uint32_t s_last_tx_ms;
static uint32_t s_sequence;

void AppStage2_Init(void)
{
    s_last_tx_ms = HAL_GetTick();
    s_sequence = 0U;
}

void AppStage2_Loop(void)
{
    const uint32_t now = HAL_GetTick();
    if ((uint32_t)(now - s_last_tx_ms) < UART_TELEMETRY_PERIOD_MS) {
        return;
    }
    s_last_tx_ms = now;

    AppStage1_Data data;
    AppStage1_GetLatest(&data);

    /* -999999: invalid temperature, -1: invalid BPM / demo SpO2 / R / PI.
       Payload fields (CSV, version 2 = version 1 + three trailing fields):
       version,seq,uptime_ms,temp_milliC,ir,red,bpm_x10,spo2_demo_x10,finger,
       status,ratio_x1000,perfusion_x100
       status: 0 NO_FINGER, 1 SETTLING, 2 LOW_SIGNAL, 3 MOTION,
               4 SATURATED, 5 OK (see ppg_proc.h)
       NOTE: SpO2 is an UNCALIBRATED DEMONSTRATION, not a medical reading.
     */
    const long temperature = data.temperature_valid
                           ? (long)data.temperature_milli_c
                           : TEMP_INVALID_MILLIC;
    const long bpm10 = data.bpm_valid ? (long)data.bpm_x10 : -1L;
    const long spo2demo10 = data.spo2_demo_valid
                          ? (long)data.spo2_demo_x10 : -1L;
    const long ratio1000 = data.spo2_demo_valid
                         ? (long)data.ratio_x1000 : -1L;
    const long perfusion100 = (data.finger_present && data.perfusion_x100 > 0U)
                            ? (long)data.perfusion_x100 : -1L;

    char payload[112];
    int payload_len = snprintf(
        payload, sizeof(payload),
        "2,%lu,%lu,%ld,%u,%u,%ld,%ld,%u,%u,%ld,%ld",
        (unsigned long)s_sequence,
        (unsigned long)now,
        temperature,
        (unsigned)data.ir_raw,
        (unsigned)data.red_raw,
        bpm10,
        spo2demo10,
        (unsigned)data.finger_present,
        (unsigned)data.signal_status,
        ratio1000,
        perfusion100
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
