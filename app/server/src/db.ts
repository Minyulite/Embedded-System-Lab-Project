// Postgres storage for spot-check measurements. The live dashboard keeps
// working without it: writes are refused and the server retries the
// connection in the background.
import pg from 'pg';
import type { MeasurementContext, MeasurementResult } from './measurement.js';

export type DbStatus = { state: 'connected' | 'connecting' | 'unavailable'; error: string | null };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS measurements (
  id                 serial PRIMARY KEY,
  device_id          text NOT NULL,
  context            text NOT NULL,
  note               text NOT NULL DEFAULT '',
  started_at         timestamptz NOT NULL,
  ended_at           timestamptz NOT NULL,
  duration_s         int NOT NULL,
  bpm                real,
  bpm_min            real,
  bpm_max            real,
  bpm_source         text,
  spo2               real,
  temperature_c      real,
  temperature_stable boolean NOT NULL DEFAULT false,
  respiration_rate   real,
  rmssd_ms           real,
  quality            text NOT NULL,
  quality_good_pct   int NOT NULL,
  quality_notes      text[] NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS measurements_context_idx ON measurements (context, started_at);
`;

/** How many earlier measurements a comparison uses at most. */
export const BASELINE_WINDOW = 10;
/** A comparison needs at least this many earlier measurements. */
export const BASELINE_MIN = 3;

export type Baseline = {
  n: number;
  from: string | null;
  to: string | null;
  bpm: number | null;
  spo2: number | null;
  temperature_c: number | null;
};

export type StoredMeasurement = MeasurementResult & { id: number; baseline: Baseline };

// Each row carries its own baseline: the median of up to BASELINE_WINDOW
// earlier measurements in the same context whose signal was not poor.
const SELECT_WITH_BASELINE = `
SELECT m.*, json_build_object(
  'n', b.n, 'from', b.first_at, 'to', b.last_at,
  'bpm', round(b.bpm::numeric, 1)::float,
  'spo2', round(b.spo2::numeric, 1)::float,
  'temperature_c', round(b.temp::numeric, 2)::float) AS baseline
FROM measurements m
LEFT JOIN LATERAL (
  SELECT count(*)::int AS n, min(started_at) AS first_at, max(started_at) AS last_at,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY bpm) AS bpm,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY spo2) AS spo2,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY temperature_c) AS temp
  FROM (SELECT * FROM measurements p
        WHERE p.context = m.context AND p.started_at < m.started_at AND p.quality <> 'poor'
        ORDER BY p.started_at DESC LIMIT ${BASELINE_WINDOW}) prev
) b ON true`;

export class Store {
  private pool: pg.Pool | null = null;
  private state: DbStatus['state'] = 'connecting';
  private lastError = '';
  private lastLoggedAt = 0;

  constructor(private readonly url: string | undefined) {}

  status(): DbStatus {
    return { state: this.state, error: this.state === 'connected' ? null : this.lastError || null };
  }

  get ready(): boolean {
    return this.state === 'connected' && this.pool !== null;
  }

  /** Connects and creates the table; keeps retrying every 10 s until it works. */
  async start(onChange: () => void): Promise<void> {
    if (!this.url) {
      this.state = 'unavailable';
      this.lastError = 'DATABASE_URL is not set';
      onChange();
      return;
    }
    const attempt = async () => {
      try {
        const pool = new pg.Pool({ connectionString: this.url, max: 5, connectionTimeoutMillis: 3000 });
        pool.on('error', (err) => { this.fail(err); onChange(); });
        const client = await pool.connect();
        try {
          // An advisory lock stops two server processes racing on CREATE TABLE.
          await client.query('SELECT pg_advisory_lock(73010)');
          await client.query(SCHEMA);
        } finally {
          await client.query('SELECT pg_advisory_unlock(73010)').catch(() => undefined);
          client.release();
        }
        this.pool = pool;
        this.state = 'connected';
        this.lastError = '';
        console.log('[db] connected to Postgres');
        onChange();
      } catch (err) {
        this.fail(err);
        onChange();
        setTimeout(attempt, 10000);
      }
    };
    await attempt();
  }

  private fail(err: unknown): void {
    this.state = 'unavailable';
    this.lastError = err instanceof Error ? err.message : String(err);
    const now = Date.now();
    if (now - this.lastLoggedAt > 30000) {
      console.warn(`[db] ${this.lastError}`);
      this.lastLoggedAt = now;
    }
  }

  private async run<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[] | null> {
    if (!this.ready) return null;
    try {
      return (await this.pool!.query<T>(sql, params)).rows;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/ECONNREFUSED|terminat|Connection/i.test(message)) this.fail(err);
      else console.warn(`[db] query failed: ${message}`);
      return null;
    }
  }

  async insert(m: MeasurementResult): Promise<StoredMeasurement | null> {
    const rows = await this.run<{ id: number }>(`INSERT INTO measurements
      (device_id, context, note, started_at, ended_at, duration_s, bpm, bpm_min, bpm_max, bpm_source, spo2,
       temperature_c, temperature_stable, respiration_rate, rmssd_ms, quality, quality_good_pct, quality_notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [m.device_id, m.context, m.note, m.started_at, m.ended_at, m.duration_s, m.bpm, m.bpm_min, m.bpm_max,
       m.bpm_source, m.spo2, m.temperature_c, m.temperature_stable, m.respiration_rate, m.rmssd_ms,
       m.quality, m.quality_good_pct, m.quality_notes]);
    return rows?.[0] ? this.get(rows[0].id) : null;
  }

  async get(id: number): Promise<StoredMeasurement | null> {
    const rows = await this.run<StoredMeasurement>(`${SELECT_WITH_BASELINE} WHERE m.id = $1`, [id]);
    return rows?.[0] ?? null;
  }

  async list(opts: { days: number | null; context: MeasurementContext | null; limit: number }): Promise<StoredMeasurement[] | null> {
    return this.run<StoredMeasurement>(`${SELECT_WITH_BASELINE}
      WHERE ($1::int IS NULL OR m.started_at >= now() - make_interval(days => $1::int))
        AND ($2::text IS NULL OR m.context = $2)
      ORDER BY m.started_at DESC LIMIT $3`, [opts.days, opts.context, opts.limit]);
  }

  async update(id: number, patch: { context?: MeasurementContext; note?: string }): Promise<StoredMeasurement | null> {
    const rows = await this.run<{ id: number }>(`UPDATE measurements SET
      context = COALESCE($2, context), note = COALESCE($3, note) WHERE id = $1 RETURNING id`,
      [id, patch.context ?? null, patch.note ?? null]);
    return rows?.[0] ? this.get(id) : null;
  }

  async remove(id: number): Promise<boolean> {
    const rows = await this.run<{ id: number }>('DELETE FROM measurements WHERE id = $1 RETURNING id', [id]);
    return (rows?.length ?? 0) > 0;
  }
}
