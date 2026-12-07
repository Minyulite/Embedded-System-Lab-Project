#ifndef APP_STAGE1_H
#define APP_STAGE1_H

#include <stdint.h>

/* Integration of: KY-001 (DS18B20), GY-MAX30100, KY-012 (transistor-driven).
 * Stage 1 only: no UART-to-ESP32 or Wi-Fi code.
 */

typedef struct {
    uint8_t temperature_valid;
    int32_t temperature_milli_c;
    uint8_t finger_present;
    uint16_t ir_raw;
    uint16_t red_raw;
    uint8_t bpm_valid;
    uint16_t bpm_x10;
    uint8_t spo2_demo_valid;   /* experimental; not a calibrated measurement */
    uint16_t spo2_demo_x10;
    uint8_t buzzer_on;
    uint32_t samples_received;
    uint32_t samples_rejected;
    uint32_t fifo_overflow_events;
    uint32_t i2c_errors;
} AppStage1_Data;

/* 100 Hz MAX30100 sample stream. Each item is one raw IR/RED pair.
 * The 256-pair ring keeps recent readings until Stage 2 transmits them.
 */
typedef struct {
    uint16_t ir;
    uint16_t red;
} AppStage1_WaveSample;

/* Read at most capacity raw sample pairs starting from *cursor.
 * If the ring overwrote unread samples, *cursor is advanced to the oldest
 * available index and *overwritten is set to the number lost.
 * Stage 2 must only COMMIT its cursor on successful UART transmission.
 * Do not call from an interrupt: acquisition/consumption run in main loop.
 */
uint16_t AppStage1_CopyWave(uint32_t *cursor,
                            AppStage1_WaveSample *out,
                            uint16_t capacity,
                            uint32_t *overwritten);

/* Return 1 when the MAX30100 was detected and configured, else 0. */
uint8_t AppStage1_Init(void);

/* Call continuously from main while(1); do not add HAL_Delay(800). */
void AppStage1_Loop(void);

/* Remote buzzer request (from the dashboard via the ESP32). The buzzer stays
 * on only while this is refreshed: it switches itself off ~2 s after the last
 * call with on != 0, so a lost link can never leave it sounding.
 */
void AppStage1_SetRemoteBuzzer(uint8_t on);

/* Snapshot for subsequent ESP32 UART integration. */
void AppStage1_GetLatest(AppStage1_Data *out);

#endif  /* APP_STAGE1_H */
