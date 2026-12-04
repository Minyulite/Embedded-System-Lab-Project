// Alert rules shown on the dashboard. A condition must hold for its hold time
// before it raises, and must be false for CLEAR_MS before it clears, so a
// single noisy reading never flickers an alert on and off.
import type { QualityLevel, TemperatureTrend } from './analysis.js';

export type Severity = 'info' | 'warning' | 'critical';
export type AlertCode =
  | 'device_stale' | 'no_finger' | 'poor_signal'
  | 'bpm_high' | 'bpm_low' | 'temp_high' | 'spo2_low';

export type ActiveAlert = {
  code: AlertCode;
  severity: Severity;
  message: string;
  since: string;
};

export type AlertInputs = {
  now: number;
  hasData: boolean;
  deviceLive: boolean;
  finger: boolean | null;
  quality: QualityLevel;
  qualityReason: string | null;
  bpm: number | null;
  temperature: number | null;
  temperatureTrend: TemperatureTrend;
  spo2: number | null;
};

type Rule = {
  code: AlertCode;
  holdMs: number;
  check: (x: AlertInputs) => { severity: Severity; message: string } | null;
};

export const LIMITS = { bpmHigh: 120, bpmLow: 50, tempHigh: 37.5, tempCritical: 38.5, spo2Low: 92 };
const CLEAR_MS = 3000;

const physiological = (x: AlertInputs) => x.deviceLive && x.finger === true;

const RULES: Rule[] = [
  { code: 'device_stale', holdMs: 5000, check: (x) => x.hasData && !x.deviceLive
      ? { severity: 'warning', message: 'No data from the device for over 10 s. Check the STM32, ESP32-S3 or Wi-Fi' } : null },
  { code: 'no_finger', holdMs: 10000, check: (x) => x.deviceLive && x.finger === false
      ? { severity: 'info', message: 'No finger on the MAX30100 for over 10 s' } : null },
  { code: 'poor_signal', holdMs: 10000, check: (x) => physiological(x) && x.quality === 'poor'
      ? { severity: 'info', message: `Poor signal quality${x.qualityReason ? `: ${x.qualityReason.toLowerCase()}` : ''}` } : null },
  { code: 'bpm_high', holdMs: 10000, check: (x) => physiological(x) && x.quality !== 'poor' && x.bpm !== null && x.bpm > LIMITS.bpmHigh
      ? { severity: 'warning', message: `Heart rate above ${LIMITS.bpmHigh} BPM (${x.bpm.toFixed(0)} BPM)` } : null },
  { code: 'bpm_low', holdMs: 10000, check: (x) => physiological(x) && x.quality !== 'poor' && x.bpm !== null && x.bpm < LIMITS.bpmLow
      ? { severity: 'warning', message: `Heart rate below ${LIMITS.bpmLow} BPM (${x.bpm.toFixed(0)} BPM)` } : null },
  { code: 'temp_high', holdMs: 10000, check: (x) => x.deviceLive && x.temperature !== null && x.temperature > LIMITS.tempHigh
      ? { severity: x.temperature > LIMITS.tempCritical ? 'critical' : 'warning',
          message: `Temperature above ${LIMITS.tempHigh} °C (${x.temperature.toFixed(1)} °C)` } : null },
  { code: 'spo2_low', holdMs: 10000, check: (x) => physiological(x) && x.spo2 !== null && x.spo2 < LIMITS.spo2Low
      ? { severity: 'warning', message: `SpO₂ demo estimate below ${LIMITS.spo2Low}% (${x.spo2.toFixed(1)}%, uncalibrated)` } : null },
];

export class AlertEngine {
  private firstTrue = new Map<AlertCode, number>();
  private lastTrue = new Map<AlertCode, number>();
  private active = new Map<AlertCode, ActiveAlert>();

  evaluate(x: AlertInputs): { active: ActiveAlert[]; started: ActiveAlert[]; ended: ActiveAlert[] } {
    const started: ActiveAlert[] = [];
    const ended: ActiveAlert[] = [];
    for (const rule of RULES) {
      const hit = rule.check(x);
      const current = this.active.get(rule.code);
      if (hit) {
        this.lastTrue.set(rule.code, x.now);
        if (!this.firstTrue.has(rule.code)) this.firstTrue.set(rule.code, x.now);
        if (current) {
          current.message = hit.message;
          current.severity = hit.severity;
        } else if (x.now - this.firstTrue.get(rule.code)! >= rule.holdMs) {
          const alert: ActiveAlert = { code: rule.code, severity: hit.severity, message: hit.message,
                                       since: new Date(this.firstTrue.get(rule.code)!).toISOString() };
          this.active.set(rule.code, alert);
          started.push(alert);
        }
      } else {
        this.firstTrue.delete(rule.code);
        if (current && x.now - (this.lastTrue.get(rule.code) ?? 0) >= CLEAR_MS) {
          this.active.delete(rule.code);
          ended.push(current);
        }
      }
    }
    return { active: this.list(), started, ended };
  }

  list(): ActiveAlert[] {
    const order: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
    return [...this.active.values()].sort((a, b) => order[a.severity] - order[b.severity]);
  }

}
