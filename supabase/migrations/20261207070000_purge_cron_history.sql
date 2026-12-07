-- O5 (docs/bug-register-2026-12.md): pg_cron keeps a row in
-- cron.job_run_details for every run, and near-and-now-tick runs every
-- minute: 1,440 rows a day, 28,867 rows (23 MB) by 7 Dec 2026, never purged.
-- Keep 7 days, cleaned every night at 03:23 UTC (08:53 IST, outside the
-- 8 PM loose-price jobs).

DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days';

SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'purge-cron-history';

SELECT cron.schedule(
  'purge-cron-history',
  '23 3 * * *',
  $$DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days'$$
);
