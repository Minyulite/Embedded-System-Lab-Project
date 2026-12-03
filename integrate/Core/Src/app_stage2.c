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

/* ---------------- Commands from the ESP32 (USART1 RX, PA10) ----------------
 * Frame: "@B,<duration_ms>*<XOR checksum hex>\n", same checksum as the
 * telemetry frames. Bytes are collected by the RXNE interrupt into a small
 * ring buffer and parsed in the main loop, so blocking HAL_UART_Transmit
 * calls elsewhere cannot cause overruns.
 */
#define RX_RING_SIZE   64U              /* power of two */
#define RX_LINE_MAX    32U

static volatile uint8_t s_rx_ring[RX_RING_SIZE];
static volatile uint8_t s_rx_head;      /* written by the ISR */
static volatile uint8_t s_rx_tail;      /* read by the main loop */
static char s_rx_line[RX_LINE_MAX];
static uint8_t s_rx_len;
static uint8_t s_rx_discard;

/* Called from USART1_IRQHandler (stm32f4xx_it.c). */
void AppStage2_UartRxIrq(void)
{
    const uint32_t sr = USART1->SR;
    if ((sr & (USART_SR_RXNE | USART_SR_ORE | USART_SR_NE | USART_SR_FE)) == 0U) {
        return;
    }
    /* Reading DR after SR also clears ORE/NE/FE. */
    const uint8_t byte = (uint8_t)(USART1->DR & 0xFFU);
    if ((sr & (USART_SR_NE | USART_SR_FE)) != 0U) { return; }
    const uint8_t next = (uint8_t)((s_rx_head + 1U) & (RX_RING_SIZE - 1U));
    if (next != s_rx_tail) {
        s_rx_ring[s_rx_head] = byte;
        s_rx_head = next;
    }
}

static int HexNibble(char c)
{
    if (c >= '0' && c <= '9') { return c - '0'; }
    if (c >= 'A' && c <= 'F') { return c - 'A' + 10; }
    if (c >= 'a' && c <= 'f') { return c - 'a' + 10; }
    return -1;
}

static void HandleCommandLine(const char *line, uint8_t len)
{
    /* Minimum "@B,1*00" */
    if (len < 7U || line[0] != '@' || line[len - 3U] != '*') { return; }
    const int hi = HexNibble(line[len - 2U]);
    const int lo = HexNibble(line[len - 1U]);
    if (hi < 0 || lo < 0) { return; }
    uint8_t checksum = 0U;
    for (uint8_t i = 1U; i < (uint8_t)(len - 3U); ++i) { checksum ^= (uint8_t)line[i]; }
    if (checksum != (uint8_t)((hi << 4) | lo)) { return; }

    if (line[1] == 'B' && line[2] == ',') {
        uint32_t ms = 0U;
        uint8_t digits = 0U;
        for (uint8_t i = 3U; i < (uint8_t)(len - 3U); ++i) {
            if (line[i] < '0' || line[i] > '9' || digits >= 5U) { return; }
            ms = ms * 10U + (uint32_t)(line[i] - '0');
            digits++;
        }
        if (digits == 0U || ms > 0xFFFFU) { return; }
        AppStage1_BuzzerPulse((uint16_t)ms);
    }
}

static void PollCommands(void)
{
    while (s_rx_tail != s_rx_head) {
        const char c = (char)s_rx_ring[s_rx_tail];
        s_rx_tail = (uint8_t)((s_rx_tail + 1U) & (RX_RING_SIZE - 1U));
        if (c == '\r') { continue; }
        if (c == '\n') {
            if (!s_rx_discard && s_rx_len > 0U) { HandleCommandLine(s_rx_line, s_rx_len); }
            s_rx_len = 0U;
            s_rx_discard = 0U;
        } else if (c == '@') {
            /* A new frame always restarts the line (recovers from noise). */
            s_rx_line[0] = c;
            s_rx_len = 1U;
            s_rx_discard = 0U;
        } else if (!s_rx_discard) {
            if (s_rx_len < RX_LINE_MAX) { s_rx_line[s_rx_len++] = c; }
            else { s_rx_discard = 1U; }
        }
    }
}

void AppStage2_Init(void)
{
    s_last_tx_ms = HAL_GetTick();
    s_sequence = 0U;
    s_last_wave_tx_ms = s_last_tx_ms;
    s_wave_cursor = 0U;
    s_wave_overwritten_total = 0U;

    /* Pull-up on PA10 so an unconnected RX wire idles high instead of
     * floating and producing noise bytes. */
    GPIO_InitTypeDef gpio = {0};
    gpio.Pin = GPIO_PIN_10;
    gpio.Mode = GPIO_MODE_AF_PP;
    gpio.Pull = GPIO_PULLUP;
    gpio.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
    gpio.Alternate = GPIO_AF7_USART1;
    HAL_GPIO_Init(GPIOA, &gpio);

    s_rx_head = s_rx_tail = 0U;
    s_rx_len = 0U;
    s_rx_discard = 0U;
    (void)USART1->SR;
    (void)USART1->DR;
    __HAL_UART_ENABLE_IT(&huart1, UART_IT_RXNE);
    HAL_NVIC_SetPriority(USART1_IRQn, 5U, 0U);
    HAL_NVIC_EnableIRQ(USART1_IRQn);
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
    PollCommands();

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
