import { Queue, Worker } from 'bullmq';
import { ApiClient } from '../api-client';
import { QueueNames } from '../queues/names';
import { createRedisConnection } from '../queues/connection';

export const BRIEF_TIMEZONE = 'Asia/Kolkata';
/** The scheduled brief's hour, and the latest hour a missed brief is still sent (IST). */
export const BRIEF_HOUR_IST = 8;
export const BRIEF_CATCH_UP_UNTIL_HOUR_IST = 21;

/** The IST calendar day (YYYY-MM-DD) and hour of `now` (IST is UTC+05:30, no daylight saving). */
export function istClock(now: Date): { day: string; hour: number } {
  const ist = new Date(now.getTime() + 5.5 * 3_600_000);
  return { day: ist.toISOString().slice(0, 10), hour: ist.getUTCHours() };
}

/**
 * Queues today's brief once if the workers start after its time. BullMQ's upsertJobScheduler moves
 * the next run past a time that went by while the workers were down, so a brief missed during
 * downtime was never sent (24 Nov 2026: the services were off at 08:00 and the brief moved to the
 * next day). Between 08:00 and 21:00 IST a start queues one catch-up brief; the job id is per IST
 * day, so starts close together queue it once.
 *
 * Safe to repeat: the API keeps a per-user, per-IST-day delivery record and skips anyone whose brief
 * already went out today, so a restart after a delivered 08:00 brief sends nothing. The 14:00 digest
 * gets no catch-up: it is not yet at most once.
 */
export async function queueMissedBrief(
  queue: { add(name: string, data: object, opts: object): Promise<unknown> },
  now: Date,
  opts: object,
): Promise<boolean> {
  const { day, hour } = istClock(now);
  if (hour < BRIEF_HOUR_IST || hour >= BRIEF_CATCH_UP_UNTIL_HOUR_IST)
    return false;
  await queue.add('scheduled', {}, { ...opts, jobId: `brief-catch-up-${day}` });
  console.log(
    `[scheduler] daily-brief: started after today's ${BRIEF_HOUR_IST}:00 IST brief time; one catch-up brief queued (${day}); anyone already served today is skipped`,
  );
  return true;
}

/** 8:00 AM IST morning brief + 2:00 PM CONSIDER digest — the workers only pull
 *  the trigger; the API composes and sends (it owns the DB + Telegram). The
 *  job `name` selects which: 'scheduled' = brief, 'consider-digest' = digest. */
export function startDailyBriefWorker(api: ApiClient): Worker {
  return new Worker(
    QueueNames.DAILY_BRIEF,
    async (job) => {
      if (job.name === 'consider-digest') {
        const res = await api.triggerConsiderDigest();
        console.log(`[consider-digest] sent: ${res.sent}`);
        return res;
      }
      // Refresh source-trust before the morning's scoring reflects it — one
      // cheap aggregate; a failure here must never block the brief.
      try {
        const t = await api.recomputeSourceTrust();
        console.log(`[source-trust] recomputed: ${t.sources} sources`);
      } catch (err) {
        console.warn(`[source-trust] recompute skipped: ${String(err)}`);
      }
      // Refresh deterministic company signals (growth/velocity/departments) for
      // the whole corpus — SQL only, cheap, keeps the Opportunity Score current.
      try {
        const s = await api.deriveCompanySignals();
        console.log(`[company-signals] refreshed: ${s.companies} companies`);
      } catch (err) {
        console.warn(`[company-signals] refresh skipped: ${String(err)}`);
      }
      const res = await api.triggerDailyBrief();
      console.log(
        `[daily-brief] sent: ${res.sent}${res.skipped ? `, skipped ${res.skipped} (already sent today)` : ''}`,
      );
      return res;
    },
    { connection: createRedisConnection() },
  );
}

export async function ensureDailyBriefSchedule(
  now: Date = new Date(),
): Promise<void> {
  const queue = new Queue(QueueNames.DAILY_BRIEF, {
    connection: createRedisConnection(),
  });
  // 6 attempts, 1-2-4-8-16 min apart: about 31 min of retries. After a laptop wakes, the network can
  // flap for that long (22 Nov 2026: DNS failures from 22:09 to about 22:40 IST). The API refuses only
  // failures that certainly did not deliver, and skips users already served today, so a retry never
  // sends a brief twice.
  const opts = {
    attempts: 6,
    backoff: { type: 'exponential' as const, delay: 60_000 },
    removeOnComplete: true,
    removeOnFail: true,
  };
  // Without tz, BullMQ reads a pattern in the server's local time, so the same
  // pattern fires at different hours on a laptop and on a UTC server.
  await queue.upsertJobScheduler(
    'daily-brief-8am-ist',
    { pattern: '0 8 * * *', tz: BRIEF_TIMEZONE },
    { name: 'scheduled', opts },
  );
  await queue.upsertJobScheduler(
    'consider-digest-2pm-ist',
    { pattern: '0 14 * * *', tz: BRIEF_TIMEZONE },
    { name: 'consider-digest', opts },
  );
  await queueMissedBrief(queue, now, opts);
  await queue.close();
  console.log('[scheduler] daily-brief: 08:00 IST; consider-digest: 14:00 IST');
}
