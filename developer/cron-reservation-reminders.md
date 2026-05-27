# Set up Cron job for RESERVATIONS REMINDER

## Step 1 — Enable pg_cron + pg_net (Dashboard)

In prod Dashboard → Database → Extensions → search for and enable:

pg_cron — toggle ON
pg_net — toggle ON
supabase_vault is already enabled, good.

## Step 2 — Find your prod project's Functions URL

Dashboard → Settings → API → look for "Project URL" or "API URL". It'll be https://<hltm-something>.supabase.co. The Functions URL is that with /functions/v1 appended.

## Step 3 — Create Vault secrets (SQL Editor)
  
```sql
select vault.create_secret(
  'https://<your-hltm-project-ref>.supabase.co/functions/v1',
  'project_functions_url',
  'pg_cron → Edge Functions base URL'
);

select vault.create_secret(
  '<paste-prod-sb_secret_*-from-Settings→API>',
  'service_role_key',
  'pg_cron → Edge Function auth — sb_secret_* matches runtime SUPABASE_SERVICE_ROLE_KEY'
);
```
  
## Step 4 - Schedule the three cron jobs
  
```sql
-- Reservation reminders: every minute
select cron.schedule(
  'dispatch_reservation_reminders',
  '* * * * *',
  $cron$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_functions_url') || '/dispatch_reservation_reminders',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
        'Content-Type', 'application/json'
      ),
      body := '{}'::jsonb
    );
  $cron$
);

-- Pending-payment alert: every 10 minutes
select cron.schedule(
  'dispatch_pending_payment_alert',
  '*/10 * * * *',
  $cron$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_functions_url') || '/dispatch_pending_payment_alert',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
        'Content-Type', 'application/json'
      ),
      body := '{}'::jsonb
    );
  $cron$
);

-- Pending-payment sweeper: every 5 minutes
select cron.schedule(
  'dispatch_pending_payment_sweeper',
  '*/5 * * * *',
  $cron$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_functions_url') || '/dispatch_pending_payment_sweeper',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
        'Content-Type', 'application/json'
      ),
      body := '{}'::jsonb
    );
  $cron$
);  
```
 
## Step 5 - Verify (wait ~60 - 90 seconds then run)
  
```sql
 -- Jobs scheduled?
select jobname, schedule, active from cron.job order by jobid;

-- 200s landing?
select status_code, created
from net._http_response
where created > now() - interval '5 minutes'
order by created desc;
 
```
Expect three jobs with active=true and 200s landing for the reservation reminder (every minute). The other two fire less often (every 5 / 10 min).

Run through steps 1-4 and paste the verification output. If anything in the sequence errors, paste the error and we'll diagnose.  
