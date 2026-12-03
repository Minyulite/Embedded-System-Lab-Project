#ifndef PPG_PROC_H
#define PPG_PROC_H

/* Streaming PPG processing for the MAX30100 (IR + RED at 100 Hz).
 *
 * Pure C, no HAL calls: the same file builds on the STM32 and on a PC,
 * so recorded data can be replayed offline (see tools/ppg_sim).
 *
 * Per sample:
 *   finger detection (hysteresis + debounce)
 *   -> DC removal (EMA) -> 4 Hz low-pass biquad
 *   -> adaptive peak detection on the inverted IR signal
 *   -> RR intervals -> median BPM
 *   -> per-beat ratio of ratios R -> median R -> SpO2 estimate
 *
 * The SpO2 value is an UNCALIBRATED estimate, not a medical reading.
 */

#include <stdint.h>

/* ---- Tunable parameters (override with -D or before including) ---- */
#ifndef PPG_FS_HZ
#define PPG_FS_HZ               100U
#endif
/* Finger detection on raw counts. Default keeps the old 1000-count level
 * as the "off" level; tune both from your own no-finger / finger readings. */
#ifndef PPG_FINGER_ON_COUNTS
#define PPG_FINGER_ON_COUNTS    1500U
#endif
#ifndef PPG_FINGER_OFF_COUNTS
#define PPG_FINGER_OFF_COUNTS   1000U
#endif
#ifndef PPG_SATURATION_COUNTS
#define PPG_SATURATION_COUNTS   65000U
#endif
/* SpO2 = A - B * R + offset. Generic curve; offset is a one-point
 * correction measured against a reference at rest. */
#ifndef PPG_SPO2_A
#define PPG_SPO2_A              110.0f
#endif
#ifndef PPG_SPO2_B
#define PPG_SPO2_B              25.0f
#endif
#ifndef PPG_SPO2_OFFSET
#define PPG_SPO2_OFFSET         0.0f
#endif

#define PPG_RR_HISTORY          5U
#define PPG_R_HISTORY           8U

typedef enum {
    PPG_STATUS_NO_FINGER = 0,
    PPG_STATUS_SETTLING  = 1,   /* finger just placed, waiting for first BPM */
    PPG_STATUS_LOW_SIGNAL = 2,  /* finger present but no reliable beats */
    PPG_STATUS_MOTION    = 3,
    PPG_STATUS_SATURATED = 4,   /* raw ADC near full scale: lower LED current */
    PPG_STATUS_OK        = 5
} PpgStatus;

typedef struct {
    float dc;
    float z1, z2;   /* low-pass biquad state */
} PpgChannel;

typedef struct {
    /* time base: sample index, 1 sample = 1000/PPG_FS_HZ ms */
    uint32_t n;

    /* finger detection */
    uint8_t  finger;
    uint16_t on_count, off_count;
    uint32_t finger_since_n;
    uint32_t sat_until_n;
    uint16_t last_ir, last_red;   /* held during short below-threshold glitches */

    PpgChannel ir, red;

    /* peak detector (y = inverted, filtered IR) */
    float y1, y2;          /* y[n-1], y[n-2] */
    uint8_t hist_valid;    /* number of valid y history samples (0..2) */
    float yr1;             /* RED y[n-1], sampled at the IR peak */
    float trough;
    float red_min;
    float amp_avg;
    uint32_t last_peak_n;
    float t_last;          /* sub-sample time of last accepted peak */
    uint8_t have_last;
    uint32_t motion_until_n;
    uint32_t motion_start_n;
    uint32_t last_decay_n;

    /* RR and BPM */
    float rr[PPG_RR_HISTORY];
    uint8_t rr_count, rr_head;
    uint8_t reject_streak;
    uint32_t last_beat_n;  /* last beat with an accepted RR */

    /* SpO2 */
    float r_hist[PPG_R_HISTORY];
    uint8_t r_count, r_head;

    /* counters */
    uint32_t beats;
    uint32_t rr_rejected;
    uint32_t gaps;
} Ppg;

typedef struct {
    PpgStatus status;
    uint8_t finger;
    uint8_t bpm_valid;
    float bpm;
    uint8_t spo2_valid;
    float spo2;              /* uncalibrated estimate, clamped to <= 100 */
    float ratio;             /* median R, valid with spo2_valid */
    float perfusion_index;   /* IR AC/DC in percent, 0 if unknown */
    float ir_dc, red_dc;
    uint32_t beats;
    uint32_t rr_rejected;
    uint32_t gaps;
} PpgResult;

void Ppg_Init(Ppg *p);
void Ppg_AddSample(Ppg *p, uint16_t ir, uint16_t red);
/* Call when samples were lost (FIFO overflow / read error).
 * lost = number of missing samples (may be 0 if unknown). */
void Ppg_MarkGap(Ppg *p, uint8_t lost);
void Ppg_GetResult(const Ppg *p, PpgResult *out);
const char *Ppg_StatusName(PpgStatus s);

#endif /* PPG_PROC_H */
