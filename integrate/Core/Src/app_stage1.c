#include "main.h"
#include "app_stage1.h"
#include "ppg_proc.h"

#include <stdio.h>
#include <string.h>

/* These handles are defined by STM32CubeIDE-generated main.c. */
extern I2C_HandleTypeDef hi2c1;
extern UART_HandleTypeDef huart2;

/* Physical connections (per the stage-1 wiring plan):
 * PB6 -> KY-001 DQ, OPEN DRAIN, external/module 4.7k pull-up to 3.3V.
 * PB8/PB9 -> I2C1 SCL/SDA -> MAX30100 (3.3V-compatible module).
 * PA8 -> 1k resistor -> NPN base. NPN switches KY-012 ground.
 * USART2 -> NUCLEO ST-LINK virtual COM, 115200 8N1.
 */
#define OW_PORT                  GPIOB
#define OW_PIN                   GPIO_PIN_6
#define BUZZER_PORT              GPIOA
#define BUZZER_PIN               GPIO_PIN_8

#define MAX_ADDR                 (0x57U << 1)
#define MAX_REG_FIFO_WR          0x02U
#define MAX_REG_FIFO_OVF         0x03U
#define MAX_REG_FIFO_RD          0x04U
#define MAX_REG_FIFO_DATA        0x05U
#define MAX_REG_MODE             0x06U
#define MAX_REG_SPO2_CONFIG      0x07U
#define MAX_REG_LED_CONFIG       0x09U
#define MAX_REG_PART_ID          0xFFU

/* LED currents, register 0x09: RED in bits 7:4, IR in bits 3:0.
 * 0x4 = 14.2 mA. Aim for raw DC well below 65000 with a finger on;
 * raising RED a step or two improves RED SNR for SpO2. Check the
 * IRdc/REDdc values in the debug output and the SATURATED status. */
#define MAX_LED_IR_CURRENT       0x4U
#define MAX_LED_RED_CURRENT      0x4U

/* 1 = stream every raw sample on USART2 as "R,<ir>,<red>" (and "GAP,<n>")
 * for recording datasets to replay with tools/ppg_sim. */
#ifndef PPG_RAW_LOG
#define PPG_RAW_LOG              0
#endif

#define I2C_REINIT_AFTER_ERRORS  20U

/* Raw IR/RED pairs kept for the Stage 5 waveform stream (~2.5 s). */
#define WAVE_RING_CAPACITY       256U

#define TEMP_CONVERSION_MS       800U   /* DS18B20 12-bit max 750 ms */
#define TEMP_PERIOD_MS           1000U
#define UART_PRINT_MS           1000U
#define MAX_POLL_MS              5U
#define BUZZER_SELFTEST_MS       200U

static AppStage1_Data g_data;
static uint8_t g_temp_pending = 0U;
static uint32_t g_temp_started_ms = 0U;
static uint32_t g_last_max_poll_ms = 0U;
static uint32_t g_last_print_ms = 0U;
static uint32_t g_boot_ms = 0U;

/* Streaming PPG state (~200 bytes; replaces the old 12 KB window). */
static Ppg g_ppg;
static uint8_t g_i2c_fail_streak = 0U;

/* Manual buzzer test requested from the dashboard (via ESP32 UART). */
#define BUZZER_TEST_MAX_MS       2000U
static uint8_t g_buzz_active = 0U;
static uint32_t g_buzz_until_ms = 0U;

/* Separate transmission ring: keeps unprocessed raw samples even when
 * the finger is absent. Independent of the ppg_proc filter state.
 */
static AppStage1_WaveSample g_wave_ring[WAVE_RING_CAPACITY];
static uint32_t g_wave_written = 0U; /* monotonically increasing sample index */

/* ---------------------- 1-Wire / DS18B20 ------------------------- */
static void OW_InitTiming(void)
{
    /* STM32F401: DWT cycle counter supports microsecond timing. */
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
    DWT->CYCCNT = 0U;
    DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
    HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_SET); /* Release open-drain bus */
}

static void OW_DelayUs(uint32_t microseconds)
{
    uint32_t start = DWT->CYCCNT;
    uint32_t ticks = microseconds * (SystemCoreClock / 1000000U);
    while ((uint32_t)(DWT->CYCCNT - start) < ticks) { }
}

static uint8_t OW_Reset(void)
{
    uint32_t irq = __get_PRIMASK();
    __disable_irq();
    HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_SET);
    OW_DelayUs(5U);
    HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_RESET);
    OW_DelayUs(480U);
    HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_SET);
    OW_DelayUs(70U);
    uint8_t present = (HAL_GPIO_ReadPin(OW_PORT, OW_PIN) == GPIO_PIN_RESET);
    OW_DelayUs(410U);
    if (irq == 0U) { __enable_irq(); }
    return present;
}

static void OW_WriteBit(uint8_t bit)
{
    uint32_t irq = __get_PRIMASK();
    __disable_irq();
    HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_RESET);
    if (bit != 0U) {
        OW_DelayUs(6U);
        HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_SET);
        OW_DelayUs(64U);
    } else {
        OW_DelayUs(60U);
        HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_SET);
        OW_DelayUs(10U);
    }
    if (irq == 0U) { __enable_irq(); }
}

static uint8_t OW_ReadBit(void)
{
    uint32_t irq = __get_PRIMASK();
    __disable_irq();
    HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_RESET);
    OW_DelayUs(2U);
    HAL_GPIO_WritePin(OW_PORT, OW_PIN, GPIO_PIN_SET);
    OW_DelayUs(9U);
    uint8_t bit = (HAL_GPIO_ReadPin(OW_PORT, OW_PIN) == GPIO_PIN_SET);
    OW_DelayUs(55U);
    if (irq == 0U) { __enable_irq(); }
    return bit;
}

static void OW_WriteByte(uint8_t value)
{
    for (uint8_t i = 0U; i < 8U; ++i) {
        OW_WriteBit(value & 1U);
        value >>= 1;
    }
}

static uint8_t OW_ReadByte(void)
{
    uint8_t result = 0U;
    for (uint8_t i = 0U; i < 8U; ++i) {
        result |= (uint8_t)(OW_ReadBit() << i);
    }
    return result;
}

static uint8_t OW_CRC8(const uint8_t *data, uint8_t length)
{
    uint8_t crc = 0U;
    for (uint8_t i = 0U; i < length; ++i) {
        uint8_t value = data[i];
        for (uint8_t j = 0U; j < 8U; ++j) {
            uint8_t mix = (crc ^ value) & 1U;
            crc >>= 1;
            if (mix != 0U) { crc ^= 0x8CU; }
            value >>= 1;
        }
    }
    return crc;
}

static uint8_t Temp_StartConversion(void)
{
    if (!OW_Reset()) { return 0U; }
    OW_WriteByte(0xCCU); /* Skip ROM: ONLY ONE DS18B20 on bus */
    OW_WriteByte(0x44U); /* Start Convert T */
    return 1U;
}

static uint8_t Temp_ReadMilliC(int32_t *milli_c)
{
    uint8_t scratchpad[9];
    if (!OW_Reset()) { return 0U; }
    OW_WriteByte(0xCCU);
    OW_WriteByte(0xBEU); /* Read scratchpad */
    for (uint8_t i = 0U; i < 9U; ++i) {
        scratchpad[i] = OW_ReadByte();
    }
    if (OW_CRC8(scratchpad, 8U) != scratchpad[8]) { return 0U; }
    int16_t raw = (int16_t)(((uint16_t)scratchpad[1] << 8) | scratchpad[0]);
    *milli_c = ((int32_t)raw * 1000L) / 16L;
    return 1U;
}

static void Temperature_Update(uint32_t now)
{
    if (g_temp_pending == 0U) {
        if ((uint32_t)(now - g_temp_started_ms) >= TEMP_PERIOD_MS) {
            /* Keep the most recent valid temperature while a new
             * DS18B20 conversion is in progress. */
            if (Temp_StartConversion()) {
                g_temp_started_ms = HAL_GetTick();
                g_temp_pending = 1U;
            } else {
                g_temp_started_ms = HAL_GetTick();
                g_data.temperature_valid = 0U;
            }
        }
    } else if ((uint32_t)(now - g_temp_started_ms) >= TEMP_CONVERSION_MS) {
        int32_t milli_c = 0;
        if (Temp_ReadMilliC(&milli_c)) {
            g_data.temperature_milli_c = milli_c;
            g_data.temperature_valid = 1U;
        } else {
            g_data.temperature_valid = 0U;
        }
        g_temp_pending = 0U;
    }
}

/* ---------------------------- MAX30100 ---------------------------- */
static HAL_StatusTypeDef Max_Write(uint8_t reg, uint8_t value)
{
    return HAL_I2C_Mem_Write(&hi2c1, MAX_ADDR, reg,
                            I2C_MEMADD_SIZE_8BIT, &value, 1U, 20U);
}

static HAL_StatusTypeDef Max_Read(uint8_t reg, uint8_t *value)
{
    return HAL_I2C_Mem_Read(&hi2c1, MAX_ADDR, reg,
                           I2C_MEMADD_SIZE_8BIT, value, 1U, 20U);
}

static uint8_t Max_ClearFIFO(void)
{
    return Max_Write(MAX_REG_FIFO_WR, 0U) == HAL_OK &&
           Max_Write(MAX_REG_FIFO_OVF, 0U) == HAL_OK &&
           Max_Write(MAX_REG_FIFO_RD, 0U) == HAL_OK;
}

static uint8_t Max_Init(void)
{
    uint8_t id = 0U;
    if (Max_Read(MAX_REG_PART_ID, &id) != HAL_OK || id != 0x11U) {
        return 0U;
    }
    if (Max_Write(MAX_REG_MODE, 0x40U) != HAL_OK) { return 0U; }
    HAL_Delay(10U);
    if (Max_Write(MAX_REG_LED_CONFIG,
                  (uint8_t)((MAX_LED_RED_CURRENT << 4) | MAX_LED_IR_CURRENT)) != HAL_OK) {
        return 0U;
    }
    /* SPO2 high resolution + 100Hz + 1600us pulse width. */
    if (Max_Write(MAX_REG_SPO2_CONFIG, 0x47U) != HAL_OK) { return 0U; }
    if (!Max_ClearFIFO()) { return 0U; }
    if (Max_Write(MAX_REG_MODE, 0x03U) != HAL_OK) { return 0U; }
    return 1U;
}

static uint8_t Max_ReadSample(uint16_t *ir, uint16_t *red)
{
    uint8_t bytes[4];
    if (HAL_I2C_Mem_Read(&hi2c1, MAX_ADDR, MAX_REG_FIFO_DATA,
                         I2C_MEMADD_SIZE_8BIT, bytes, 4U, 20U) != HAL_OK) {
        return 0U;
    }
    *ir = ((uint16_t)bytes[0] << 8) | bytes[1];
    *red = ((uint16_t)bytes[2] << 8) | bytes[3];
    return 1U;
}

#if PPG_RAW_LOG
static void RawLog(const char *line)
{
    (void)HAL_UART_Transmit(&huart2, (uint8_t *)line, (uint16_t)strlen(line), 5U);
}
#endif

/* Copy the latest PPG result into the shared snapshot. Cheap: call after
 * each FIFO drain so Stage 2 always sends a fresh value. */
static void PPG_Publish(void)
{
    PpgResult r;
    Ppg_GetResult(&g_ppg, &r);
    g_data.finger_present = r.finger;
    g_data.signal_status = (uint8_t)r.status;
    g_data.bpm_valid = r.bpm_valid;
    g_data.bpm_x10 = r.bpm_valid ? (uint16_t)(r.bpm * 10.0f + 0.5f) : 0U;
    g_data.spo2_demo_valid = r.spo2_valid;
    g_data.spo2_demo_x10 = r.spo2_valid ? (uint16_t)(r.spo2 * 10.0f + 0.5f) : 0U;
    g_data.ratio_x1000 = r.spo2_valid ? (uint16_t)(r.ratio * 1000.0f + 0.5f) : 0U;
    {
        float pi = r.perfusion_index * 100.0f + 0.5f;
        g_data.perfusion_x100 = (pi > 65535.0f) ? 65535U : (uint16_t)pi;
    }
    g_data.beats = r.beats;
    g_data.rr_rejected = r.rr_rejected;
}

static void Max_HandleI2CError(void)
{
    g_data.i2c_errors++;
    /* The time series is broken but the history is still useful:
     * mark a gap instead of discarding everything. */
    Ppg_MarkGap(&g_ppg, 0U);
    if (++g_i2c_fail_streak >= I2C_REINIT_AFTER_ERRORS) {
        g_i2c_fail_streak = 0U;
        (void)Max_Init();   /* sensor may have browned out / reset */
    }
}

static void Max_ProcessFIFO(void)
{
    uint8_t wr = 0U, rd = 0U, ovf = 0U;
    if (Max_Read(MAX_REG_FIFO_WR, &wr) != HAL_OK ||
        Max_Read(MAX_REG_FIFO_RD, &rd) != HAL_OK ||
        Max_Read(MAX_REG_FIFO_OVF, &ovf) != HAL_OK) {
        Max_HandleI2CError();
        return;
    }
    g_i2c_fail_streak = 0U;
    wr &= 0x0FU;
    rd &= 0x0FU;
    ovf &= 0x0FU;
    uint8_t available = (uint8_t)((wr - rd) & 0x0FU);
    if (ovf != 0U) {
        /* OVF_COUNTER = samples lost while the FIFO was full (saturates
         * at 15). Keep the time base aligned and skip RR across the gap. */
        g_data.fifo_overflow_events++;
        g_data.samples_lost += ovf;
        Ppg_MarkGap(&g_ppg, ovf);
#if PPG_RAW_LOG
        char gap[16];
        (void)snprintf(gap, sizeof(gap), "GAP,%u\r\n", (unsigned)ovf);
        RawLog(gap);
#endif
        if (available == 0U) { available = 16U; }
    }
    while (available > 0U) {
        uint16_t ir = 0U, red = 0U;
        if (!Max_ReadSample(&ir, &red)) {
            Max_HandleI2CError();
            break;
        }
        g_data.ir_raw = ir;
        g_data.red_raw = red;
        g_data.samples_received++;

        /* Save EVERY successfully-read sensor pair for the waveform stream,
         * before any finger/quality decision in the PPG pipeline. */
        g_wave_ring[g_wave_written % WAVE_RING_CAPACITY].ir = ir;
        g_wave_ring[g_wave_written % WAVE_RING_CAPACITY].red = red;
        g_wave_written++;

        if (ir < PPG_FINGER_OFF_COUNTS || red < PPG_FINGER_OFF_COUNTS ||
            ir >= PPG_SATURATION_COUNTS || red >= PPG_SATURATION_COUNTS) {
            g_data.samples_rejected++;
        }
        Ppg_AddSample(&g_ppg, ir, red);
#if PPG_RAW_LOG
        char line[24];
        (void)snprintf(line, sizeof(line), "R,%u,%u\r\n", (unsigned)ir, (unsigned)red);
        RawLog(line);
#endif
        available--;
    }
    PPG_Publish();
}

/* ----------------- Buzzer, debug output, application ----------------- */
static void Buzzer_Update(uint32_t now)
{
    /* A single startup chirp checks the transistor/buzzer circuit.
     * No automatic medical alarm decisions are made at this stage.
     */
    uint8_t on = ((uint32_t)(now - g_boot_ms) < BUZZER_SELFTEST_MS) ||
                 (g_buzz_active && (int32_t)(g_buzz_until_ms - now) > 0);
    if (g_buzz_active && (int32_t)(g_buzz_until_ms - now) <= 0) { g_buzz_active = 0U; }
    HAL_GPIO_WritePin(BUZZER_PORT, BUZZER_PIN,
                      on ? GPIO_PIN_SET : GPIO_PIN_RESET);
    g_data.buzzer_on = on;
}

static void PrintDebug(uint32_t now)
{
    if ((uint32_t)(now - g_last_print_ms) < UART_PRINT_MS) { return; }
    g_last_print_ms = now;

    /* Print only: BPM/SpO2 are computed per sample in Max_ProcessFIFO. */
    char temp_buf[28], bpm_buf[16], spo2_buf[16], output[256];
    if (g_data.temperature_valid) {
        int32_t t = g_data.temperature_milli_c;
        uint32_t abs_t = (uint32_t)(t < 0 ? -t : t);
        (void)snprintf(temp_buf, sizeof(temp_buf), "%s%lu.%03lu",
                       t < 0 ? "-" : "", (unsigned long)(abs_t / 1000U),
                       (unsigned long)(abs_t % 1000U));
    } else {
        (void)snprintf(temp_buf, sizeof(temp_buf), "NA");
    }
    if (g_data.bpm_valid) {
        (void)snprintf(bpm_buf, sizeof(bpm_buf), "%u.%01u",
                       (unsigned)(g_data.bpm_x10 / 10U),
                       (unsigned)(g_data.bpm_x10 % 10U));
    } else {
        (void)snprintf(bpm_buf, sizeof(bpm_buf), "NA");
    }
    if (g_data.spo2_demo_valid) {
        (void)snprintf(spo2_buf, sizeof(spo2_buf), "%u.%01u",
                       (unsigned)(g_data.spo2_demo_x10 / 10U),
                       (unsigned)(g_data.spo2_demo_x10 % 10U));
    } else {
        (void)snprintf(spo2_buf, sizeof(spo2_buf), "NA");
    }

    PpgResult r;
    Ppg_GetResult(&g_ppg, &r);
    int n = snprintf(output, sizeof(output),
                     "TEMP_C:%s IR:%u RED:%u BPM:%s SpO2_demo:%s R:%u.%03u "
                     "Status:%s PI:%u.%02u%% IRdc:%lu REDdc:%lu Beats:%lu RRrej:%lu "
                     "OVF:%lu Lost:%lu I2Cerr:%lu\r\n",
                     temp_buf, (unsigned)g_data.ir_raw, (unsigned)g_data.red_raw,
                     bpm_buf, spo2_buf,
                     (unsigned)(g_data.ratio_x1000 / 1000U),
                     (unsigned)(g_data.ratio_x1000 % 1000U),
                     Ppg_StatusName(r.status),
                     (unsigned)(g_data.perfusion_x100 / 100U),
                     (unsigned)(g_data.perfusion_x100 % 100U),
                     (unsigned long)r.ir_dc, (unsigned long)r.red_dc,
                     (unsigned long)g_data.beats,
                     (unsigned long)g_data.rr_rejected,
                     (unsigned long)g_data.fifo_overflow_events,
                     (unsigned long)g_data.samples_lost,
                     (unsigned long)g_data.i2c_errors);
    if (n > 0 && (size_t)n < sizeof(output)) {
        (void)HAL_UART_Transmit(&huart2, (uint8_t *)output, (uint16_t)n, 100U);
    }
}

uint8_t AppStage1_Init(void)
{
    memset(&g_data, 0, sizeof(g_data));
    Ppg_Init(&g_ppg);
    g_i2c_fail_streak = 0U;
    g_wave_written = 0U;
    OW_InitTiming();
    HAL_GPIO_WritePin(BUZZER_PORT, BUZZER_PIN, GPIO_PIN_RESET);
    if (!Max_Init()) { return 0U; }
    g_boot_ms = HAL_GetTick();
    g_last_max_poll_ms = g_boot_ms;
    g_last_print_ms = g_boot_ms;
    /* First DS18B20 start occurs immediately. Unsigned time subtraction
     * allows correct behavior after HAL_GetTick() wraparound.
     */
    g_temp_started_ms = g_boot_ms - TEMP_PERIOD_MS;
    return 1U;
}

void AppStage1_Loop(void)
{
    uint32_t now = HAL_GetTick();
    if ((uint32_t)(now - g_last_max_poll_ms) >= MAX_POLL_MS) {
        g_last_max_poll_ms = now;
        Max_ProcessFIFO();
    }
    Temperature_Update(now); /* 800ms conversion runs inside DS18B20 */
    Buzzer_Update(now);
    PrintDebug(now);
}

void AppStage1_GetLatest(AppStage1_Data *out)
{
    if (out != NULL) { *out = g_data; }
}

void AppStage1_BuzzerPulse(uint16_t duration_ms)
{
    if (duration_ms > BUZZER_TEST_MAX_MS) { duration_ms = BUZZER_TEST_MAX_MS; }
    g_buzz_until_ms = HAL_GetTick() + duration_ms;
    g_buzz_active = (duration_ms > 0U) ? 1U : 0U;
}

uint16_t AppStage1_CopyWave(uint32_t *cursor,
                            AppStage1_WaveSample *out,
                            uint16_t capacity,
                            uint32_t *overwritten)
{
    if (cursor == NULL || out == NULL || capacity == 0U) { return 0U; }
    const uint32_t written = g_wave_written;
    uint32_t pending = (uint32_t)(written - *cursor);
    if (overwritten != NULL) { *overwritten = 0U; }

    if (pending > WAVE_RING_CAPACITY) {
        const uint32_t lost = pending - WAVE_RING_CAPACITY;
        *cursor += lost;
        if (overwritten != NULL) { *overwritten = lost; }
        pending = WAVE_RING_CAPACITY;
    }

    uint16_t count = (pending < (uint32_t)capacity)
                     ? (uint16_t)pending : capacity;
    for (uint16_t i = 0U; i < count; ++i) {
        out[i] = g_wave_ring[(*cursor + i) % WAVE_RING_CAPACITY];
    }
    return count;
}
