#include "main.h"
#include "app_stage1.h"

#include <math.h>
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

#define PPG_FS_HZ                100U
#define PPG_WINDOW              600U
#define WAVE_RING_CAPACITY      256U
#define PPG_LAG_MIN              40U    /* 150 beats/min */
#define PPG_LAG_MAX              150U   /* 40 beats/min */
#define PPG_FINGER_THRESHOLD     1000U  /* demo threshold based on your readings */

#define TEMP_CONVERSION_MS       800U   /* DS18B20 12-bit max 750 ms */
#define TEMP_PERIOD_MS           1000U
#define UART_PRINT_MS           1000U
#define MAX_POLL_MS              5U
#define BUZZER_SELFTEST_MS       200U
#define REMOTE_BUZZER_TIMEOUT_MS 2000U

static AppStage1_Data g_data;
static volatile uint8_t g_remote_buzzer = 0U;
static volatile uint32_t g_remote_buzzer_ms = 0U;
static uint8_t g_temp_pending = 0U;
static uint32_t g_temp_started_ms = 0U;
static uint32_t g_last_max_poll_ms = 0U;
static uint32_t g_last_print_ms = 0U;
static uint32_t g_boot_ms = 0U;

/* PPG arrays are static to avoid large allocations on the stack. */
static uint16_t g_ppg_ir[PPG_WINDOW];
static uint16_t g_ppg_red[PPG_WINDOW];
static float g_ir_residual[PPG_WINDOW];
static float g_red_residual[PPG_WINDOW];
static float g_ir_wave[PPG_WINDOW];
static float g_red_wave[PPG_WINDOW];
/* Separate transmission ring: keep unprocessed raw samples even when
 * the finger is absent. This DOES NOT replace the BPM estimation window.
 */
static AppStage1_WaveSample g_wave_ring[WAVE_RING_CAPACITY];
static uint32_t g_wave_written = 0U; /* monotonically increasing sample index */

static uint16_t g_ppg_head = 0U;
static uint16_t g_ppg_count = 0U;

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
    /* LED current: IR ~14.2mA, Red ~14.2mA. */
    if (Max_Write(MAX_REG_LED_CONFIG, 0x44U) != HAL_OK) { return 0U; }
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

static void PPG_Reset(void)
{
    g_ppg_head = 0U;
    g_ppg_count = 0U;
    g_data.bpm_valid = 0U;
    g_data.spo2_demo_valid = 0U;
}

static void PPG_Add(uint16_t ir, uint16_t red)
{
    g_data.ir_raw = ir;
    g_data.red_raw = red;
    g_data.samples_received++;

    /* Save EVERY successfully-read sensor pair before any finger/quality
     * rejection in the experimental pulse-estimation pipeline. */
    g_wave_ring[g_wave_written % WAVE_RING_CAPACITY].ir = ir;
    g_wave_ring[g_wave_written % WAVE_RING_CAPACITY].red = red;
    g_wave_written++;

    if (ir < PPG_FINGER_THRESHOLD || red < PPG_FINGER_THRESHOLD ||
        ir > 65000U || red > 65000U) {
        g_data.finger_present = 0U;
        g_data.samples_rejected++;
        PPG_Reset();
        return;
    }
    g_data.finger_present = 1U;
    g_ppg_ir[g_ppg_head] = ir;
    g_ppg_red[g_ppg_head] = red;
    g_ppg_head = (uint16_t)((g_ppg_head + 1U) % PPG_WINDOW);
    if (g_ppg_count < PPG_WINDOW) { g_ppg_count++; }
}

static void Max_ProcessFIFO(void)
{
    uint8_t wr = 0U, rd = 0U, ovf = 0U;
    if (Max_Read(MAX_REG_FIFO_WR, &wr) != HAL_OK ||
        Max_Read(MAX_REG_FIFO_RD, &rd) != HAL_OK ||
        Max_Read(MAX_REG_FIFO_OVF, &ovf) != HAL_OK) {
        g_data.i2c_errors++;
        PPG_Reset();
        return;
    }
    wr &= 0x0FU;
    rd &= 0x0FU;
    ovf &= 0x0FU;
    uint8_t available = (uint8_t)((wr - rd) & 0x0FU);
    if (ovf != 0U) {
        /* An overflow indicates a discontinuity in the pulse time series.
         * Do not clear FIFO on each poll: drain it to advance RD pointer.
         */
        g_data.fifo_overflow_events++;
        PPG_Reset();
        if (available == 0U) { available = 16U; }
    }
    while (available > 0U) {
        uint16_t ir = 0U, red = 0U;
        if (!Max_ReadSample(&ir, &red)) {
            g_data.i2c_errors++;
            PPG_Reset();
            return;
        }
        PPG_Add(ir, red);
        available--;
    }
}

/* -------------------- Prototype pulse estimation ------------------- */
/* Keep user's current experimental algorithm. It estimates periodicity,
 * NOT medically verified heart rate or calibrated SpO2.
 */
static uint8_t PPG_Estimate(float *bpm, float *ratio, float *spo2_demo)
{
    if (g_ppg_count < PPG_WINDOW) { return 0U; }

    float ir_mean = 0.0f, red_mean = 0.0f;
    for (uint16_t i = 0U; i < PPG_WINDOW; ++i) {
        uint16_t idx = (uint16_t)((g_ppg_head + i) % PPG_WINDOW);
        ir_mean += g_ppg_ir[idx];
        red_mean += g_ppg_red[idx];
    }
    ir_mean /= (float)PPG_WINDOW;
    red_mean /= (float)PPG_WINDOW;

    float ir_numer = 0.0f, red_numer = 0.0f, denominator = 0.0f;
    for (uint16_t i = 0U; i < PPG_WINDOW; ++i) {
        uint16_t idx = (uint16_t)((g_ppg_head + i) % PPG_WINDOW);
        float t = (float)i - ((float)PPG_WINDOW - 1.0f) / 2.0f;
        ir_numer += t * ((float)g_ppg_ir[idx] - ir_mean);
        red_numer += t * ((float)g_ppg_red[idx] - red_mean);
        denominator += t * t;
    }
    float ir_slope = ir_numer / denominator;
    float red_slope = red_numer / denominator;
    for (uint16_t i = 0U; i < PPG_WINDOW; ++i) {
        uint16_t idx = (uint16_t)((g_ppg_head + i) % PPG_WINDOW);
        float t = (float)i - ((float)PPG_WINDOW - 1.0f) / 2.0f;
        g_ir_residual[i] = (float)g_ppg_ir[idx] - (ir_mean + ir_slope * t);
        g_red_residual[i] = (float)g_ppg_red[idx] - (red_mean + red_slope * t);
    }

    float ir_sum_sq = 0.0f, red_sum_sq = 0.0f;
    for (uint16_t i = 0U; i < PPG_WINDOW; ++i) {
        uint16_t a = (i == 0U) ? i : i - 1U;
        uint16_t b = (i == PPG_WINDOW - 1U) ? i : i + 1U;
        g_ir_wave[i] = (g_ir_residual[a] + g_ir_residual[i] + g_ir_residual[b]) / 3.0f;
        g_red_wave[i] = (g_red_residual[a] + g_red_residual[i] + g_red_residual[b]) / 3.0f;
        ir_sum_sq += g_ir_wave[i] * g_ir_wave[i];
        red_sum_sq += g_red_wave[i] * g_red_wave[i];
    }
    float ir_rms = sqrtf(ir_sum_sq / (float)PPG_WINDOW);
    float red_rms = sqrtf(red_sum_sq / (float)PPG_WINDOW);
    if (ir_mean <= 0.0f || red_mean <= 0.0f ||
        ir_rms / ir_mean < 0.0004f || red_rms / red_mean < 0.0004f) {
        return 0U;
    }

    float corr[PPG_LAG_MAX + 2U] = {0};
    for (uint16_t lag = PPG_LAG_MIN - 1U; lag <= PPG_LAG_MAX + 1U; ++lag) {
        float xy = 0.0f, xx = 0.0f, yy = 0.0f;
        for (uint16_t i = 0U; i < PPG_WINDOW - lag; ++i) {
            float x = g_ir_wave[i];
            float y = g_ir_wave[i + lag];
            xy += x * y;
            xx += x * x;
            yy += y * y;
        }
        if (xx > 0.0f && yy > 0.0f) {
            corr[lag] = xy / sqrtf(xx * yy);
        }
    }

    uint16_t best_lag = 0U;
    float best_corr = 0.40f;
    for (uint16_t lag = PPG_LAG_MIN; lag <= PPG_LAG_MAX; ++lag) {
        if (corr[lag] > best_corr && corr[lag] > corr[lag - 1U] &&
            corr[lag] >= corr[lag + 1U]) {
            best_corr = corr[lag];
            best_lag = lag;
        }
    }
    if (best_lag == 0U) { return 0U; }

    *bpm = (60.0f * (float)PPG_FS_HZ) / (float)best_lag;
    *ratio = (red_rms / red_mean) / (ir_rms / ir_mean);
    *spo2_demo = 110.0f - 25.0f * (*ratio); /* NOT calibrated */
    return 1U;
}

/* ----------------- Buzzer, debug output, application ----------------- */
void AppStage1_SetRemoteBuzzer(uint8_t on)
{
    g_remote_buzzer = on;
    if (on != 0U) { g_remote_buzzer_ms = HAL_GetTick(); }
}

static void Buzzer_Update(uint32_t now)
{
    /* A startup chirp checks the transistor/buzzer circuit. After that the
     * buzzer only sounds while the dashboard keeps asking for it (finger lifted
     * during a measurement); the request expires on its own if refreshes stop.
     */
    uint8_t remote = g_remote_buzzer != 0U &&
                     (uint32_t)(now - g_remote_buzzer_ms) < REMOTE_BUZZER_TIMEOUT_MS;
    uint8_t on = remote || (uint32_t)(now - g_boot_ms) < BUZZER_SELFTEST_MS;
    HAL_GPIO_WritePin(BUZZER_PORT, BUZZER_PIN,
                      on ? GPIO_PIN_SET : GPIO_PIN_RESET);
    g_data.buzzer_on = on;
}

static void PrintDebug(uint32_t now)
{
    if ((uint32_t)(now - g_last_print_ms) < UART_PRINT_MS) { return; }
    g_last_print_ms = now;

    float bpm = 0.0f, ratio = 0.0f, spo2_demo = 0.0f;
    if (g_data.finger_present && PPG_Estimate(&bpm, &ratio, &spo2_demo)) {
        g_data.bpm_valid = 1U;
        g_data.bpm_x10 = (uint16_t)(bpm * 10.0f + 0.5f);
        g_data.spo2_demo_valid = (ratio >= 0.3f && ratio <= 1.5f &&
                                  spo2_demo >= 70.0f && spo2_demo <= 100.0f);
        if (g_data.spo2_demo_valid) {
            g_data.spo2_demo_x10 = (uint16_t)(spo2_demo * 10.0f + 0.5f);
        }
    } else {
        g_data.bpm_valid = 0U;
        g_data.spo2_demo_valid = 0U;
    }

    char temp_buf[28], bpm_buf[28], spo2_buf[32], output[220];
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

    int n = snprintf(output, sizeof(output),
                     "TEMP_C:%s IR:%u RED:%u BPM:%s SpO2_demo:%s "
                     "Finger:%u Buzzer:%u PPG:%u/%u OVF:%lu I2Cerr:%lu\r\n",
                     temp_buf, (unsigned)g_data.ir_raw, (unsigned)g_data.red_raw,
                     bpm_buf, spo2_buf, (unsigned)g_data.finger_present,
                     (unsigned)g_data.buzzer_on, (unsigned)g_ppg_count,
                     (unsigned)PPG_WINDOW,
                     (unsigned long)g_data.fifo_overflow_events,
                     (unsigned long)g_data.i2c_errors);
    if (n > 0 && (size_t)n < sizeof(output)) {
        (void)HAL_UART_Transmit(&huart2, (uint8_t *)output, (uint16_t)n, 100U);
    }
}

uint8_t AppStage1_Init(void)
{
    memset(&g_data, 0, sizeof(g_data));
    g_ppg_head = 0U;
    g_ppg_count = 0U;
    g_wave_written = 0U;
    OW_InitTiming();
    /* PA8 is not configured by the CubeMX-generated MX_GPIO_Init, so set it up
     * here as a push-pull output (driven low) before using it. */
    __HAL_RCC_GPIOA_CLK_ENABLE();
    HAL_GPIO_WritePin(BUZZER_PORT, BUZZER_PIN, GPIO_PIN_RESET);
    GPIO_InitTypeDef buzzer_gpio = {0};
    buzzer_gpio.Pin = BUZZER_PIN;
    buzzer_gpio.Mode = GPIO_MODE_OUTPUT_PP;
    buzzer_gpio.Pull = GPIO_NOPULL;
    buzzer_gpio.Speed = GPIO_SPEED_FREQ_LOW;
    HAL_GPIO_Init(BUZZER_PORT, &buzzer_gpio);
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
