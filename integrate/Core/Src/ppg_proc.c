#include "ppg_proc.h"

#include <math.h>
#include <string.h>

/* ------------------------------------------------------------------ */
/* Parameters (in samples unless noted). fs = 100 Hz -> 1 sample = 10 ms */
/* ------------------------------------------------------------------ */
#define FS                      ((float)PPG_FS_HZ)
#define FINGER_ON_DEBOUNCE      20U     /* 200 ms above "on" to accept finger */
#define FINGER_OFF_DEBOUNCE     10U     /* 100 ms below "off" to drop finger  */
#define SETTLE_SAMPLES          100U    /* 1 s for filters after placement    */
#define ACQUIRE_TIMEOUT         1000U   /* 10 s without BPM -> LOW_SIGNAL     */
#define SAT_HOLD_SAMPLES        50U     /* status SATURATED for 0.5 s         */
#define REFRACTORY_MIN          30U     /* 300 ms -> max 200 BPM              */
#define REFRACTORY_FRAC         0.5f    /* or 50% of median RR                */
#define RR_MIN_S                0.30f   /* 200 BPM */
#define RR_MAX_S                2.00f   /* 30 BPM  */
#define RR_TOLERANCE            0.25f   /* +/-25% of median RR                */
#define RR_MIN_FOR_BPM          3U
#define REJECT_RESET            4U      /* consecutive rejects -> new rhythm  */
#define BEAT_TIMEOUT            300U    /* hold BPM up to 3 s without a beat  */
#define AMP_DECAY_PERIOD        200U    /* halve amplitude estimate every 2 s */
#define THRESH_FRAC             0.5f    /* peak must reach 50% of avg amp     */
#define MIN_PERFUSION           0.0005f /* amp/DC floor (0.05 %)              */
#define MOTION_K                4.0f    /* |y| > 4x avg amp -> motion         */
#define MOTION_HOLD             100U    /* blank 1 s after motion             */
#define MOTION_RESET            300U    /* 3 s of motion -> relearn amplitude */
#define R_MIN                   0.2f
#define R_MAX                   1.8f
#define R_MIN_FOR_SPO2          4U
#define SPO2_MIN_VALID          70.0f

/* EMA DC removal: fc ~= alpha * fs / (2*pi) = 0.32 Hz at alpha = 0.02.
 * A steeper 0.5 Hz high-pass was tried and rejected: it boosts the
 * dicrotic wave until it looks like a second beat at low heart rates. */
#define DC_ALPHA                0.02f

/* 2nd-order Butterworth low-pass, fc = 4 Hz, fs = 100 Hz (DF2-T). */
#define LP_B0  0.013359f
#define LP_B1  0.026718f
#define LP_B2  0.013359f
#define LP_A1 (-1.647460f)
#define LP_A2  0.700897f

#define BIG 1.0e30f

/* ------------------------------------------------------------------ */

static float Biquad(float x, float *z1, float *z2,
                    float b0, float b1, float b2, float a1, float a2)
{
    const float y = b0 * x + *z1;
    *z1 = b1 * x - a1 * y + *z2;
    *z2 = b2 * x - a2 * y;
    return y;
}

static float Chan_Step(PpgChannel *c, float x)
{
    c->dc += DC_ALPHA * (x - c->dc);
    const float ac = x - c->dc;
    return Biquad(ac, &c->z1, &c->z2, LP_B0, LP_B1, LP_B2, LP_A1, LP_A2);
}

static float Median(const float *values, uint8_t count)
{
    float tmp[8];
    if (count == 0U) { return 0.0f; }
    if (count > 8U) { count = 8U; }
    for (uint8_t i = 0U; i < count; ++i) {
        float v = values[i];
        int8_t j = (int8_t)i - 1;
        while (j >= 0 && tmp[j] > v) { tmp[j + 1] = tmp[j]; --j; }
        tmp[j + 1] = v;
    }
    if ((count & 1U) != 0U) { return tmp[count / 2U]; }
    return 0.5f * (tmp[count / 2U - 1U] + tmp[count / 2U]);
}

/* Vertex offset of the parabola through (-1,a), (0,b), (1,c); in [-0.5, 0.5]. */
static float Parabola(float a, float b, float c)
{
    const float den = a - 2.0f * b + c;
    if (den >= 0.0f) { return 0.0f; }
    float d = 0.5f * (a - c) / den;
    if (d > 0.5f) { d = 0.5f; }
    if (d < -0.5f) { d = -0.5f; }
    return d;
}

static void ResetBeatState(Ppg *p)
{
    p->hist_valid = 0U;
    p->trough = BIG;
    p->red_min = BIG;
    p->amp_avg = 0.0f;
    p->have_last = 0U;
    p->last_peak_n = p->n;
    p->last_decay_n = p->n;
    p->motion_until_n = 0U;
    p->motion_start_n = 0U;
    p->rr_count = 0U;
    p->rr_head = 0U;
    p->reject_streak = 0U;
    p->last_beat_n = 0U;
    p->r_count = 0U;
    p->r_head = 0U;
}

static void Finger_Place(Ppg *p, uint16_t ir, uint16_t red)
{
    p->finger = 1U;
    p->off_count = 0U;
    p->finger_since_n = p->n;
    p->last_ir = ir;
    p->last_red = red;
    /* Start the baseline at the current level instead of ramping from 0. */
    p->ir.dc = (float)ir;
    p->red.dc = (float)red;
    p->ir.z1 = p->ir.z2 = 0.0f;
    p->red.z1 = p->red.z2 = 0.0f;
    ResetBeatState(p);
}

static void Finger_Remove(Ppg *p)
{
    p->finger = 0U;
    p->on_count = 0U;
    ResetBeatState(p);
}

static uint8_t RejectRR(Ppg *p)
{
    p->rr_rejected++;
    if (++p->reject_streak >= REJECT_RESET) {
        /* Several consistent "outliers": the rhythm really changed. */
        p->rr_count = 0U;
        p->rr_head = 0U;
        p->reject_streak = 0U;
    }
    return 0U;
}

static uint8_t AcceptRR(Ppg *p, float rr_s)
{
    if (rr_s < RR_MIN_S || rr_s > RR_MAX_S) { return RejectRR(p); }
    if (p->rr_count >= RR_MIN_FOR_BPM) {
        const float m = Median(p->rr, p->rr_count);
        if (fabsf(rr_s - m) > RR_TOLERANCE * m) { return RejectRR(p); }
    } else if (p->rr_count > 0U) {
        /* Bootstrap: the first RRs must agree with each other, otherwise
         * a noise peak could seed the history. Restart from this RR. */
        const uint8_t prev = (uint8_t)((p->rr_head + PPG_RR_HISTORY - 1U) % PPG_RR_HISTORY);
        const float ref = p->rr[prev];
        if (fabsf(rr_s - 2.0f * ref) <= RR_TOLERANCE * 2.0f * ref) {
            /* Looks like one missed beat: drop it, keep what we have. */
            p->rr_rejected++;
            return 0U;
        }
        if (fabsf(rr_s - ref) > RR_TOLERANCE * ref) {
            p->rr_rejected++;
            p->rr_count = 0U;
            p->rr_head = 0U;
        }
    }
    p->reject_streak = 0U;
    p->rr[p->rr_head] = rr_s;
    p->rr_head = (uint8_t)((p->rr_head + 1U) % PPG_RR_HISTORY);
    if (p->rr_count < PPG_RR_HISTORY) { p->rr_count++; }
    return 1U;
}

static void PushR(Ppg *p, float r)
{
    p->r_hist[p->r_head] = r;
    p->r_head = (uint8_t)((p->r_head + 1U) % PPG_R_HISTORY);
    if (p->r_count < PPG_R_HISTORY) { p->r_count++; }
}

static uint32_t Refractory(const Ppg *p)
{
    uint32_t r = REFRACTORY_MIN;
    if (p->rr_count > 0U) {
        const uint32_t m = (uint32_t)(REFRACTORY_FRAC * Median(p->rr, p->rr_count) * FS);
        if (m > r) { r = m; }
    }
    return r;
}

/* ------------------------------------------------------------------ */

void Ppg_Init(Ppg *p)
{
    memset(p, 0, sizeof(*p));
    ResetBeatState(p);
}

void Ppg_MarkGap(Ppg *p, uint8_t lost)
{
    p->gaps++;
    p->n += lost;           /* keep the time base aligned with the sensor */
    p->have_last = 0U;      /* never measure an RR across missing data */
    p->hist_valid = 0U;
}

void Ppg_AddSample(Ppg *p, uint16_t ir, uint16_t red)
{
    const uint32_t n = ++p->n;

    if (ir >= PPG_SATURATION_COUNTS || red >= PPG_SATURATION_COUNTS) {
        p->sat_until_n = n + SAT_HOLD_SAMPLES;
    }

    /* --- finger detection with hysteresis and debounce --- */
    if (p->finger == 0U) {
        const uint8_t above = (ir >= PPG_FINGER_ON_COUNTS) &&
                              (red >= PPG_FINGER_ON_COUNTS);
        p->on_count = above ? (uint16_t)(p->on_count + 1U) : 0U;
        if (p->on_count >= FINGER_ON_DEBOUNCE) { Finger_Place(p, ir, red); }
        return;
    }
    if (ir < PPG_FINGER_OFF_COUNTS || red < PPG_FINGER_OFF_COUNTS) {
        if (++p->off_count >= FINGER_OFF_DEBOUNCE) {
            Finger_Remove(p);
            return;
        }
        /* Short glitch: hold the last good sample, keep timing intact. */
        ir = p->last_ir;
        red = p->last_red;
    } else {
        p->off_count = 0U;
        p->last_ir = ir;
        p->last_red = red;
    }

    /* --- filtering. PPG falls when blood volume rises: invert so
     *     each heartbeat is a positive peak. --- */
    const float yi = -Chan_Step(&p->ir, (float)ir);
    const float yr = -Chan_Step(&p->red, (float)red);

    if ((uint32_t)(n - p->finger_since_n) < SETTLE_SAMPLES) {
        p->y2 = p->y1;
        p->y1 = yi;
        p->yr1 = yr;
        if (p->hist_valid < 2U) { p->hist_valid++; }
        p->last_peak_n = n;
        p->last_decay_n = n;
        return;
    }

    if (yi < p->trough) { p->trough = yi; }
    if (yr < p->red_min) { p->red_min = yr; }

    /* --- motion: excursion far larger than a normal beat --- */
    if (p->amp_avg > 0.0f && p->beats >= 2U && fabsf(yi) > MOTION_K * p->amp_avg) {
        if (n >= p->motion_until_n) { p->motion_start_n = n; }
        p->motion_until_n = n + MOTION_HOLD;
        p->have_last = 0U;
        if ((uint32_t)(n - p->motion_start_n) > MOTION_RESET) {
            /* Sustained change (e.g. finger re-seated): relearn. */
            ResetBeatState(p);
            p->motion_until_n = n + MOTION_HOLD;
            p->motion_start_n = n;
        }
    }
    const uint8_t blanked = (n < p->motion_until_n) || (n < p->sat_until_n);

    /* --- amplitude estimate decays if beats stop being found --- */
    if (p->amp_avg > 0.0f && (uint32_t)(n - p->last_decay_n) >= AMP_DECAY_PERIOD) {
        p->amp_avg *= 0.5f;
        p->last_decay_n = n;
    }

    /* --- local maximum at n-1 --- */
    if (p->hist_valid >= 2U && p->y1 > p->y2 && p->y1 >= yi) {
        const uint32_t peak_n = n - 1U;
        const float amp = p->y1 - p->trough;
        float thr = THRESH_FRAC * p->amp_avg;
        const float floor_amp = MIN_PERFUSION * p->ir.dc;
        if (thr < floor_amp) { thr = floor_amp; }

        if (!blanked && amp >= thr &&
            (uint32_t)(peak_n - p->last_peak_n) >= Refractory(p)) {
            const float tp = (float)peak_n + Parabola(p->y2, p->y1, yi);

            if (p->have_last) {
                const float rr_s = (tp - p->t_last) / FS;
                if (AcceptRR(p, rr_s)) {
                    p->last_beat_n = n;
                    /* RED measured at the same instants as IR: value at the
                     * IR peak minus the RED trough of the same cycle. */
                    const float amp_red = p->yr1 - p->red_min;
                    if (p->ir.dc > 0.0f && p->red.dc > 0.0f && amp_red > 0.0f) {
                        const float r = (amp_red / p->red.dc) / (amp / p->ir.dc);
                        if (r >= R_MIN && r <= R_MAX) { PushR(p, r); }
                    }
                }
            }

            /* Limit how much one large beat can raise the threshold. */
            float amp_used = amp;
            if (p->amp_avg > 0.0f && amp_used > 2.0f * p->amp_avg) {
                amp_used = 2.0f * p->amp_avg;
            }
            p->amp_avg = (p->amp_avg <= 0.0f) ? amp_used
                                              : 0.8f * p->amp_avg + 0.2f * amp_used;
            p->t_last = tp;
            p->have_last = 1U;
            p->last_peak_n = peak_n;
            p->last_decay_n = n;
            p->beats++;
            p->trough = yi;
            p->red_min = yr;
        }
    }

    p->y2 = p->y1;
    p->y1 = yi;
    p->yr1 = yr;
    if (p->hist_valid < 2U) { p->hist_valid++; }
}

void Ppg_GetResult(const Ppg *p, PpgResult *out)
{
    memset(out, 0, sizeof(*out));
    out->finger = p->finger;
    out->beats = p->beats;
    out->rr_rejected = p->rr_rejected;
    out->gaps = p->gaps;

    if (p->finger == 0U) {
        out->status = PPG_STATUS_NO_FINGER;
        return;
    }
    out->ir_dc = p->ir.dc;
    out->red_dc = p->red.dc;
    if (p->amp_avg > 0.0f && p->ir.dc > 0.0f) {
        out->perfusion_index = 100.0f * p->amp_avg / p->ir.dc;
    }

    out->bpm_valid = (p->rr_count >= RR_MIN_FOR_BPM) && (p->last_beat_n != 0U) &&
                     ((uint32_t)(p->n - p->last_beat_n) <= BEAT_TIMEOUT);
    if (out->bpm_valid) {
        out->bpm = 60.0f / Median(p->rr, p->rr_count);
    }

    if (p->n < p->sat_until_n) {
        out->status = PPG_STATUS_SATURATED;
    } else if (p->n < p->motion_until_n) {
        out->status = PPG_STATUS_MOTION;
    } else if (out->bpm_valid) {
        out->status = PPG_STATUS_OK;
    } else if ((uint32_t)(p->n - p->finger_since_n) < ACQUIRE_TIMEOUT) {
        out->status = PPG_STATUS_SETTLING;
    } else {
        out->status = PPG_STATUS_LOW_SIGNAL;
    }

    if (out->bpm_valid && p->r_count >= R_MIN_FOR_SPO2 &&
        out->status != PPG_STATUS_SATURATED) {
        const float r = Median(p->r_hist, p->r_count);
        float spo2 = PPG_SPO2_A - PPG_SPO2_B * r + PPG_SPO2_OFFSET;
        if (spo2 >= SPO2_MIN_VALID) {
            if (spo2 > 100.0f) { spo2 = 100.0f; }
            out->spo2_valid = 1U;
            out->spo2 = spo2;
            out->ratio = r;
        }
    }
}

const char *Ppg_StatusName(PpgStatus s)
{
    switch (s) {
    case PPG_STATUS_NO_FINGER:  return "NO_FINGER";
    case PPG_STATUS_SETTLING:   return "SETTLING";
    case PPG_STATUS_LOW_SIGNAL: return "LOW_SIGNAL";
    case PPG_STATUS_MOTION:     return "MOTION";
    case PPG_STATUS_SATURATED:  return "SATURATED";
    case PPG_STATUS_OK:         return "OK";
    default:                    return "UNKNOWN";
    }
}
