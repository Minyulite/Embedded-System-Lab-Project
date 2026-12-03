/* Offline test bench for integrate/Core/Src/ppg_proc.c.
 *
 * Build (any PC C compiler):
 *   gcc -O2 -I../../integrate/Core/Inc ppg_sim.c ../../integrate/Core/Src/ppg_proc.c -lm -o ppg_sim
 *
 * Usage:
 *   ppg_sim              run synthetic scenarios and print pass/fail
 *   ppg_sim -v           same, plus one line per simulated second
 *   ppg_sim file.csv     replay recorded samples, one "ir,red" (or "R,ir,red")
 *                        per line at 100 Hz; "GAP,<lost>" marks lost samples.
 *                        Prints one result line per second.
 *
 * The synthetic signals are a model, not real data: passing here shows the
 * algorithm behaves as designed, not that it is accurate on a real finger.
 */
#include "ppg_proc.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FS 100
#define PI_F 3.14159265f

static int g_verbose = 0;

/* ------------------------- deterministic RNG ------------------------ */
static uint32_t g_rng = 12345U;
static float Uniform(void)
{
    g_rng = g_rng * 1664525U + 1013904223U;
    return (float)(g_rng >> 8) / 16777216.0f;
}
static float Gauss(void)
{
    float u1 = Uniform(), u2 = Uniform();
    if (u1 < 1e-7f) { u1 = 1e-7f; }
    return sqrtf(-2.0f * logf(u1)) * cosf(2.0f * PI_F * u2);
}

/* ------------------------- synthetic PPG model ---------------------- */
typedef struct {
    float phase;        /* 0..1 within the current beat */
    float period_s;     /* current beat period */
    float bpm_target;
    float resp_phase;
} Model;

static float PulseShape(float ph)
{
    float a = (ph - 0.15f) / 0.07f;
    float b = (ph - 0.45f) / 0.08f;
    return expf(-a * a) + 0.35f * expf(-b * b);   /* systolic + dicrotic */
}

typedef struct {
    float ir_dc, red_dc;
    float pi;           /* IR AC/DC */
    float r;            /* ratio of ratios */
    float noise;        /* counts, std dev */
    float resp_amp;     /* respiration baseline, x IR AC amplitude */
} Signal;

static void ModelStep(Model *m, const Signal *s, float *ir, float *red)
{
    m->phase += (1.0f / FS) / m->period_s;
    if (m->phase >= 1.0f) {
        m->phase -= 1.0f;
        /* +/-3% beat-to-beat variability */
        m->period_s = (60.0f / m->bpm_target) * (1.0f + 0.03f * (2.0f * Uniform() - 1.0f));
    }
    m->resp_phase += 0.25f / FS;   /* 15 breaths/min */
    const float pulse = PulseShape(m->phase);
    const float resp = sinf(2.0f * PI_F * m->resp_phase);
    const float ir_ac = s->pi * s->ir_dc;
    const float red_ac = s->r * s->pi * s->red_dc;
    /* More blood -> more absorption -> less light: raw falls on a beat. */
    *ir = s->ir_dc - ir_ac * pulse + s->resp_amp * ir_ac * resp + s->noise * Gauss();
    *red = s->red_dc - red_ac * pulse + s->resp_amp * red_ac * resp + s->noise * Gauss();
}

static uint16_t Clip(float v)
{
    if (v < 0.0f) { return 0U; }
    if (v > 65535.0f) { return 65535U; }
    return (uint16_t)(v + 0.5f);
}


/* -------------- legacy algorithm (pre-branch app_stage1.c) ---------- */
/* Faithful port of the old PPG_Add / PPG_Estimate for comparison:
 * 600-sample window, full reset on any out-of-range sample or gap,
 * linear detrend + 3-point average + autocorrelation once per second. */
#define L_WIN 600
#define L_LAG_MIN 40
#define L_LAG_MAX 150
typedef struct {
    uint16_t ir[L_WIN], red[L_WIN];
    uint16_t head, count;
    uint8_t finger;
} Legacy;
static float g_lres_ir[L_WIN], g_lres_red[L_WIN], g_lw_ir[L_WIN], g_lw_red[L_WIN];

static void Legacy_Add(Legacy *L, uint16_t ir, uint16_t red)
{
    if (ir < 1000U || red < 1000U || ir > 65000U || red > 65000U) {
        L->finger = 0; L->head = 0; L->count = 0; return;
    }
    L->finger = 1;
    L->ir[L->head] = ir; L->red[L->head] = red;
    L->head = (uint16_t)((L->head + 1U) % L_WIN);
    if (L->count < L_WIN) { L->count++; }
}
static void Legacy_Gap(Legacy *L) { L->head = 0; L->count = 0; }

static int Legacy_Estimate(const Legacy *L, float *bpm, float *spo2)
{
    if (!L->finger || L->count < L_WIN) { return 0; }
    float irm = 0, redm = 0;
    for (int i = 0; i < L_WIN; ++i) { int k = (L->head + i) % L_WIN; irm += L->ir[k]; redm += L->red[k]; }
    irm /= L_WIN; redm /= L_WIN;
    float in = 0, rn = 0, den = 0;
    for (int i = 0; i < L_WIN; ++i) {
        int k = (L->head + i) % L_WIN; float t = i - (L_WIN - 1) / 2.0f;
        in += t * (L->ir[k] - irm); rn += t * (L->red[k] - redm); den += t * t;
    }
    float is = in / den, rs = rn / den;
    for (int i = 0; i < L_WIN; ++i) {
        int k = (L->head + i) % L_WIN; float t = i - (L_WIN - 1) / 2.0f;
        g_lres_ir[i] = L->ir[k] - (irm + is * t); g_lres_red[i] = L->red[k] - (redm + rs * t);
    }
    float iss = 0, rss = 0;
    for (int i = 0; i < L_WIN; ++i) {
        int a = i == 0 ? i : i - 1, b = i == L_WIN - 1 ? i : i + 1;
        g_lw_ir[i] = (g_lres_ir[a] + g_lres_ir[i] + g_lres_ir[b]) / 3;
        g_lw_red[i] = (g_lres_red[a] + g_lres_red[i] + g_lres_red[b]) / 3;
        iss += g_lw_ir[i] * g_lw_ir[i]; rss += g_lw_red[i] * g_lw_red[i];
    }
    float irr = sqrtf(iss / L_WIN), rrr = sqrtf(rss / L_WIN);
    if (irr / irm < 0.0004f || rrr / redm < 0.0004f) { return 0; }
    float corr[L_LAG_MAX + 2] = {0};
    for (int lag = L_LAG_MIN - 1; lag <= L_LAG_MAX + 1; ++lag) {
        float xy = 0, xx = 0, yy = 0;
        for (int i = 0; i < L_WIN - lag; ++i) {
            float x = g_lw_ir[i], y = g_lw_ir[i + lag]; xy += x * y; xx += x * x; yy += y * y;
        }
        if (xx > 0 && yy > 0) { corr[lag] = xy / sqrtf(xx * yy); }
    }
    int best = 0; float bc = 0.40f;
    for (int lag = L_LAG_MIN; lag <= L_LAG_MAX; ++lag) {
        if (corr[lag] > bc && corr[lag] > corr[lag - 1] && corr[lag] >= corr[lag + 1]) { bc = corr[lag]; best = lag; }
    }
    if (!best) { return 0; }
    *bpm = 6000.0f / best;
    float ratio = (rrr / redm) / (irr / irm);
    *spo2 = 110.0f - 25.0f * ratio;
    if (!(ratio >= 0.3f && ratio <= 1.5f && *spo2 >= 70.0f && *spo2 <= 100.0f)) { *spo2 = -1.0f; }
    return 1;
}

/* ------------------------------ scenarios --------------------------- */
typedef enum { EV_NONE, EV_GLITCH, EV_GAP, EV_MOTION, EV_NOFINGER, EV_SATURATE } EventKind;

typedef struct {
    const char *name;
    int seconds;
    float bpm_start, bpm_end;     /* step change at change_s */
    int change_s;
    EventKind event;
    int event_from_s, event_to_s; /* for MOTION / NOFINGER / SATURATE */
    int expect_bpm;               /* 0 for the no-finger scenario */
    float pi;                     /* IR perfusion index; 0 -> 1% */
    float noise;                  /* noise std dev in counts; 0 -> 8 */
} Scenario;

typedef struct {
    float first_bpm_s;
    int seconds_checked;
    int seconds_missing;
    int max_gap_s;
    float mae;
    int mae_n;
    int wild;                    /* outputs > 15 BPM off */
    float spo2_sum;
    int spo2_n;
    int false_bpm;
    float track_s;               /* after step change: time to within 5 BPM */
} Metrics;

static Legacy g_legacy;

static void RunScenario(const Scenario *sc, Metrics *mt, int legacy)
{
    Ppg p;
    Legacy *L = &g_legacy;
    memset(L, 0, sizeof(*L));
    Model m = {0.0f, 60.0f / sc->bpm_start, sc->bpm_start, 0.0f};
    Signal s = {40000.0f, 30000.0f, 0.01f, 0.52f, 8.0f, 1.0f};   /* R 0.52 ~ 97% */
    if (sc->pi > 0.0f) { s.pi = sc->pi; }
    if (sc->noise > 0.0f) { s.noise = sc->noise; }
    Ppg_Init(&p);
    memset(mt, 0, sizeof(*mt));
    mt->first_bpm_s = -1.0f;
    mt->track_s = -1.0f;
    int gap_run = 0;
    g_rng = 12345U;

    for (int i = 0; i < sc->seconds * FS; ++i) {
        const float t = (float)i / FS;
        const int sec = i / FS;
        if (sc->change_s > 0 && sec >= sc->change_s) { m.bpm_target = sc->bpm_end; }
        float ir, red;
        ModelStep(&m, &s, &ir, &red);

        const int in_event = sec >= sc->event_from_s && sec < sc->event_to_s;
        switch (sc->event) {
        case EV_GLITCH:   /* one bad sample every 3 s (old code reset on this) */
            if (i % 300 == 150) { ir = 500.0f; red = 400.0f; }
            break;
        case EV_GAP:      /* FIFO overflow: 10 samples lost every 4 s */
            if (i % 400 == 200) {
                for (int k = 0; k < 10; ++k) { ModelStep(&m, &s, &ir, &red); }
                if (legacy) { Legacy_Gap(L); } else { Ppg_MarkGap(&p, 10U); }
            }
            break;
        case EV_MOTION:
            if (in_event) {
                ir += 3000.0f * sinf(2.0f * PI_F * 1.3f * t) + 800.0f * Gauss();
                red += 2200.0f * sinf(2.0f * PI_F * 1.3f * t) + 600.0f * Gauss();
            }
            break;
        case EV_NOFINGER:
            if (in_event) { ir = 300.0f + 20.0f * Gauss(); red = 250.0f + 20.0f * Gauss(); }
            break;
        case EV_SATURATE:
            if (in_event) { ir += 30000.0f; }
            break;
        default:
            break;
        }

        if (legacy) { Legacy_Add(L, Clip(ir), Clip(red)); }
        else { Ppg_AddSample(&p, Clip(ir), Clip(red)); }

        if ((i + 1) % FS == 0) {          /* one "summary" per second */
            PpgResult r;
            Ppg_GetResult(&p, &r);
            if (legacy) {
                float bpm = 0.0f, spo2 = -1.0f;
                memset(&r, 0, sizeof(r));
                r.bpm_valid = (uint8_t)Legacy_Estimate(L, &bpm, &spo2);
                r.bpm = bpm;
                r.spo2_valid = r.bpm_valid && spo2 > 0.0f;
                r.spo2 = spo2;
            }
            const float truth = m.bpm_target;
            if (g_verbose) {
                printf("  %-22s t=%2d %-10s truth=%5.1f bpm=%5.1f%s spo2=%5.1f beats=%lu rej=%lu\n",
                       sc->name, sec + 1, Ppg_StatusName(r.status), truth, r.bpm,
                       r.bpm_valid ? "" : "(x)", r.spo2, (unsigned long)r.beats,
                       (unsigned long)r.rr_rejected);
            }
            if (!sc->expect_bpm) {
                if (r.bpm_valid) { mt->false_bpm++; }
                continue;
            }
            if (r.bpm_valid && mt->first_bpm_s < 0.0f) { mt->first_bpm_s = t + 0.01f; }
            if (r.spo2_valid) { mt->spo2_sum += r.spo2; mt->spo2_n++; }
            if (mt->first_bpm_s >= 0.0f) {
                const int excluded = (sc->event == EV_MOTION || sc->event == EV_NOFINGER ||
                                      sc->event == EV_SATURATE) &&
                                     sec >= sc->event_from_s && sec < sc->event_to_s + 8;
                if (!excluded) {
                    mt->seconds_checked++;
                    if (!r.bpm_valid) {
                        mt->seconds_missing++;
                        if (++gap_run > mt->max_gap_s) { mt->max_gap_s = gap_run; }
                    } else {
                        gap_run = 0;
                    }
                }
                if (r.bpm_valid) {
                    const float err = fabsf(r.bpm - truth);
                    const int settling_after_change = sc->change_s > 0 &&
                        sec >= sc->change_s && sec < sc->change_s + 10;
                    if (err > 15.0f && !settling_after_change) { mt->wild++; }
                    if (!excluded && !settling_after_change) { mt->mae += err; mt->mae_n++; }
                    if (sc->change_s > 0 && sec >= sc->change_s && mt->track_s < 0.0f && err <= 5.0f) {
                        mt->track_s = t + 0.01f - (float)sc->change_s;
                    }
                }
            }
        }
    }
    if (mt->mae_n > 0) { mt->mae /= (float)mt->mae_n; }
}

static int RunSynthetic(void)
{
    const Scenario scenarios[] = {
        {"steady 75 BPM",          60,  75,  75,  0, EV_NONE,     0,  0, 1, 0.0f, 0.0f},
        {"slow 45 BPM",            60,  45,  45,  0, EV_NONE,     0,  0, 1, 0.0f, 0.0f},
        {"fast 160 BPM",           60, 160, 160,  0, EV_NONE,     0,  0, 1, 0.0f, 0.0f},
        {"step 70 -> 110 BPM",     70,  70, 110, 30, EV_NONE,     0,  0, 1, 0.0f, 0.0f},
        {"glitch every 3 s",       60,  75,  75,  0, EV_GLITCH,   0,  0, 1, 0.0f, 0.0f},
        {"FIFO gap every 4 s",     60,  75,  75,  0, EV_GAP,      0,  0, 1, 0.0f, 0.0f},
        {"motion 20-25 s",         60,  75,  75,  0, EV_MOTION,  20, 25, 1, 0.0f, 0.0f},
        {"saturation 20-23 s",     60,  75,  75,  0, EV_SATURATE,20, 23, 1, 0.0f, 0.0f},
        {"no finger",              30,  75,  75,  0, EV_NOFINGER, 0, 30, 0, 0.0f, 0.0f},
        {"weak: PI 0.3%, noise 15",60,  75,  75,  0, EV_NONE,     0,  0, 1, 0.003f, 15.0f},
    };
    int failures = 0;
    for (int legacy = 1; legacy >= 0; --legacy) {
    printf("\n%s\n", legacy ? "LEGACY algorithm (old autocorrelation, for comparison only)"
                            : "NEW algorithm (ppg_proc.c)");
    printf("%-23s %8s %9s %7s %6s %6s %5s %7s %7s\n",
           "scenario", "firstBPM", "missing%", "maxGap", "MAE", "wild", "SpO2", "track", "result");
    for (size_t k = 0; k < sizeof(scenarios) / sizeof(scenarios[0]); ++k) {
        const Scenario *sc = &scenarios[k];
        Metrics mt;
        RunScenario(sc, &mt, legacy);
        int ok;
        if (!sc->expect_bpm) {
            ok = mt.false_bpm == 0;
            printf("%-23s %8s %9s %7s %6s %6s %5s %7s %7s  (false BPM outputs: %d)\n",
                   sc->name, "-", "-", "-", "-", "-", "-", "-", ok ? "PASS" : "FAIL", mt.false_bpm);
        } else {
            const float missing = mt.seconds_checked ? 100.0f * mt.seconds_missing / mt.seconds_checked : 100.0f;
            const float spo2 = mt.spo2_n ? mt.spo2_sum / mt.spo2_n : 0.0f;
            ok = mt.first_bpm_s > 0.0f && mt.first_bpm_s <= 8.0f &&
                 missing < 5.0f && mt.max_gap_s <= 3 && mt.mae <= 3.0f && mt.wild == 0 &&
                 (sc->change_s == 0 || (mt.track_s >= 0.0f && mt.track_s <= 8.0f));
            char track[16] = "-";
            if (sc->change_s > 0) { snprintf(track, sizeof(track), "%.0fs", mt.track_s); }
            printf("%-23s %7.0fs %8.1f%% %6ds %6.2f %6d %5.1f %7s %7s\n",
                   sc->name, mt.first_bpm_s, missing, mt.max_gap_s, mt.mae, mt.wild,
                   spo2, track, ok ? "PASS" : "FAIL");
        }
        if (!ok && !legacy) { failures++; }
    }
    }
    printf("\nExpected SpO2 in the model: %.1f (R = 0.52)\n", 110.0f - 25.0f * 0.52f);
    printf("%s: %d scenario(s) failed\n", failures ? "FAIL" : "OK", failures);
    return failures ? 1 : 0;
}

/* ------------------------------- replay ----------------------------- */
static int Replay(const char *path)
{
    FILE *f = fopen(path, "r");
    if (!f) { perror(path); return 2; }
    Ppg p;
    Ppg_Init(&p);
    char line[128];
    unsigned long samples = 0;
    while (fgets(line, sizeof(line), f)) {
        unsigned ir, red, lost;
        if (sscanf(line, "GAP,%u", &lost) == 1) {
            Ppg_MarkGap(&p, (uint8_t)(lost > 255U ? 255U : lost));
            samples += lost;
            continue;
        }
        if (sscanf(line, "R,%u,%u", &ir, &red) != 2 && sscanf(line, "%u,%u", &ir, &red) != 2) {
            continue;   /* skip debug lines and headers */
        }
        Ppg_AddSample(&p, (uint16_t)ir, (uint16_t)red);
        if (++samples % FS == 0) {
            PpgResult r;
            Ppg_GetResult(&p, &r);
            printf("t=%5lus %-10s BPM=", samples / FS, Ppg_StatusName(r.status));
            if (r.bpm_valid) { printf("%5.1f", r.bpm); } else { printf("   NA"); }
            printf(" SpO2=");
            if (r.spo2_valid) { printf("%5.1f R=%.3f", r.spo2, r.ratio); } else { printf("   NA        "); }
            printf(" PI=%.2f%% beats=%lu rej=%lu\n", r.perfusion_index,
                   (unsigned long)r.beats, (unsigned long)r.rr_rejected);
        }
    }
    fclose(f);
    return 0;
}

int main(int argc, char **argv)
{
    if (argc > 1 && strcmp(argv[1], "-v") == 0) { g_verbose = 1; return RunSynthetic(); }
    if (argc > 1) { return Replay(argv[1]); }
    return RunSynthetic();
}
