-- ArenaGrade: send the daily summary email at exactly 11:00 PM Sri Lanka time.
--
-- WHY: Vercel Hobby cron jobs run once a day at an unpredictable minute within
-- the scheduled hour, so they cannot hit 11:00 PM exactly. Supabase pg_cron runs
-- on the minute. It calls the same endpoint as the Vercel cron. The endpoint
-- claims each report day once (job_runs), so whichever call arrives first sends
-- the email and the other is a no-op. Vercel stays as the fallback (23:30-00:29).
--
-- RUN ONCE in Supabase Dashboard -> SQL Editor, only after approval and after
-- this code is deployed (the endpoint's report day now ends at 23:00).
--   1. Replace PASTE_CRON_SECRET_HERE below with the CRON_SECRET value from
--      Vercel -> Settings -> Environment Variables (Production). Do not save
--      this file with the real value, and do not paste it into chat.
--   2. Run the whole script. It is safe to re-run (it replaces the job).
--
-- 17:30 UTC = 23:00 Asia/Colombo (UTC+05:30, no daylight saving).
-- To undo: select cron.unschedule('arenagrade-daily-summary');

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Store the secret encrypted in Supabase Vault (not in the job definition).
do $$
begin
  if exists (select 1 from vault.secrets where name = 'arenagrade_cron_secret') then
    perform vault.update_secret((select id from vault.secrets where name = 'arenagrade_cron_secret'), 'PASTE_CRON_SECRET_HERE');
  else
    perform vault.create_secret('PASTE_CRON_SECRET_HERE', 'arenagrade_cron_secret', 'Bearer secret for /api/cron/daily-report');
  end if;
end $$;

-- Remove this job if it exists, and the older 10 PM job from the first version of this script.
select cron.unschedule(jobname) from cron.job where jobname in ('arenagrade-daily-summary', 'arenagrade-daily-report');

select cron.schedule(
  'arenagrade-daily-summary',
  '30 17 * * *',
  $job$
  select net.http_get(
    url := 'https://www.arenagrade.lk/api/cron/daily-report',
    headers := jsonb_build_object('Authorization', 'Bearer ' ||
      (select decrypted_secret from vault.decrypted_secrets where name = 'arenagrade_cron_secret')),
    timeout_milliseconds := 55000
  );
  $job$
);

-- Check: the job exists, and after 11 PM the call returned 200.
select jobname, schedule, active from cron.job where jobname = 'arenagrade-daily-summary';
-- select status_code, content::text, created from net._http_response order by created desc limit 3;
