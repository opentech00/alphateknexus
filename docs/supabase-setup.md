# Supabase Local Setup (Quickstart)

This document explains how to set up Supabase for local development and link to the cloud project.

Prerequisites

- Node.js 24.x and `npm` installed
- Supabase CLI: https://supabase.com/docs/guides/cli

Steps

1. Copy environment variables

```bash
cp .env.example .env
# Then open .env and replace placeholder values with real ones from the Supabase project
```

2. Populate `.env` (developer guidance)

- `VITE_SUPABASE_URL` — the project URL from Supabase dashboard (e.g. https://xyz.supabase.co)
- `VITE_SUPABASE_ANON_KEY` — the anon/public key for client-side builds
- `SUPABASE_SERVICE_ROLE_KEY` — service role key (server-only, do NOT add to frontend code)

3. Link the repo to your Supabase cloud project and run migrations

Replace `your-project-ref` with the project ref shown in the Supabase dashboard.

```bash
# login to supabase CLI (it will open a browser flow or you can use a token)
supabase login

## CLI personal access token and validation

This project uses the `supabase` CLI for migrations and automation. For non-interactive CI and local automation you need a personal CLI token (not the service role key).

Steps to create and validate a CLI token:

1. In the Supabase dashboard, go to your account settings and create a new Personal Access Token.
2. Tokens for the CLI start with `sbp_` — do NOT use `sb_secret_` or the anon key for CLI auth.
3. Copy the token and set it to `SUPABASE_ACCESS_TOKEN` in your local `.env` (do NOT commit the `.env` file).

Use the included validation script to check your token locally without printing it:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\validate-supabase-token.ps1
```

The script will return a non-zero exit code if the token is missing, malformed, or rejected by the CLI.

If you need automation guidance, keep `SUPABASE_ACCESS_TOKEN` in your local `.env` (never commit it) and use `supabase login --token "$SUPABASE_ACCESS_TOKEN"`.


# link this workspace to the cloud project
./scripts/supabase-init.sh your-project-ref

# The repository includes a default project ref. To use it, omit the arg or set SUPABASE_PROJECT_REF in your shell.
# Example: ./scripts/supabase-init.sh

# or manually:
supabase link --project-ref your-project-ref
supabase db push --project-ref your-project-ref
```

4. Run the app locally

```bash
npm ci
npm run dev
```

Notes & best practices

- Never commit real secrets. Keep `.env` in `.gitignore` (this repo already uses `.env.example`).
- Production is Vercel. Set `VITE_*` build variables there as described in `docs/vercel-production.md`.
- Use `SUPABASE_SERVICE_ROLE_KEY` only on your machine or in Supabase itself. Do not add it to Vercel or client code.

Monime.io (primary client payment: bookings, invoices, wallet top-up)

Set these as **Supabase Edge Function secrets** (Dashboard → Edge Functions → Secrets), never as Vite/`VITE_*` variables and never on Vercel:

- `MONIME_ACCESS_KEY` — API bearer token
- `MONIME_SPACE_ID` — `Monime-Space-Id` header
- `MONIME_WEBHOOK_SECRET` — HMAC secret for inbound webhooks (required; the webhook fails closed if missing)

Pin requests to API version `caph.2025-08-23` (`Monime-Version` header). Checkout sessions enable cards, Sierra Leone banks, and mobile money (`disable: false` so Monime shows every MoMo it supports, currently Orange Money `m17` and AfriMoney `m18`). Do not send `m13` in `enabledProviders`; the Caph create-session schema rejects it with HTTP 400.

Set Edge Function secret `MONIME_RETURN_ORIGIN=https://alphateknexus.vercel.app` so Monime cancel/success use `/payment-return` on production HTTPS. Loopback Origins (`localhost`) are ignored so iPhone/Safari does not bounce through a local Vite URL. Keep those URLs under 255 characters.

In the Monime dashboard, register:

```
https://<your-project-ref>.supabase.co/functions/v1/monime-webhook
```

Subscribe that URL to:

- `checkout_session.completed`
- `checkout_session.expired`
- `checkout_session.cancelled`

Webhooks are the source of truth. `verify-monime-payment` is a backup when the client returns from checkout before the webhook arrives. The browser must never write `payment_status: paid`.

How amounts and crediting work:

- **Amounts are set by the server.** For bookings and invoices, `create-monime-checkout` charges the balance due from the ledger (booking `details` total minus `bookings.amount_paid_sle`; invoice total minus amount paid). The client amount is only used for wallet top-ups (SLE 5 minimum). Optional secret `MONIME_MAX_SLE` caps a single online payment (default 10,000).
- **Crediting is atomic.** `apply_monime_ledger(monime_payment_id)` credits a booking or invoice exactly once, supports partial payments, and sets booking `payment_status` to `deposit_paid` or `paid`.
- **Paying again.** Each attempt gets its own Monime idempotency key and reference, so a cancelled or expired session never blocks a new one. A live pending session for the same payment is reused.
- **Quote deposits.** Staff can set a deposit when pricing a quote (`set_quote_deposit`). The client chooses deposit or full in checkout; the balance is paid later by Monime, wallet, cash, or field collection.
- **Field collection.** `create-field-collection` lets the assigned crew show a Monime QR for the booking balance. The payment is credited to the client's booking by the same webhook.
- **Unmatched webhooks.** Signed events that match no local payment are stored in `monime_webhook_unmatched` and shown in Finance → Mobile Money. Completed ones also notify admins.

- **Failed payments.** Webhooks and `verify-monime-payment` record `failure_code` and `failure_reason` on `monime_payments` (insufficient funds, declined, expired, cancelled). The client shows a Retry / Cancel screen and does not leave automatically on failure. Wallet history lists failed top-up attempts; they do not change the balance.

Platform upgrades (queues, knowledge search, JWT claims, image transforms)

- **Job queue.** `job_queue` uses `FOR UPDATE SKIP LOCKED` with retries and a dead letter. Unmatched Monime webhooks enqueue `retry_monime`; new help articles enqueue `index_article`. Cron calls `process-jobs` every minute. Admins can retry jobs in Settings-adjacent **Notification Log**.
- **Knowledge search.** `knowledge_articles` has full-text search (and optional pgvector embeddings). Clients search on Support. Staff edit articles under Admin → Support → Help articles. Optional Edge Function secret `OPENAI_API_KEY` enables semantic search (`text-embedding-3-small`); without it, keyword search still works.
- **Finance recon and credits.** Daily `run_finance_recon` compares Monime settled vs wallet / invoice / booking ledgers (Finance → Recon). Wallet refunds are audited `issue_wallet_credit` rows — there is no Monime refunds API. Playbook: [docs/finance-ops-playbook.md](finance-ops-playbook.md).
- **Custom access token hook.** `public.custom_access_token_hook` stamps `app_role` on the JWT. Enable it in Dashboard → Authentication → Hooks (Custom Access Token), or run `npm run platform:live`. Until the hook is enabled, `is_admin()` and the client still round-trip `profiles.role`.
- **Image transforms.** Logos and avatars use Storage Image Transformation (`getPublicUrl` / `createSignedUrl` with width/height). Private documents still use short-lived signed URLs.
- **Field presence.** Field app and Field Dispatch share Realtime Presence channel `field-ops`. No extra table: crew appear live while the app is open.

After changing checkout, verify, webhook, fulfillment, jobs, or knowledge search:

```bash
npm run platform:live
```

That enables the custom access token hook, sets `MONIME_RETURN_ORIGIN=https://alphateknexus.vercel.app`, deploys `create-monime-checkout` and `create-field-collection`, and stores `OPENAI_API_KEY` only if it is already in `.env`. Individual deploys:

```bash
supabase db push --project-ref "$SUPABASE_PROJECT_REF"
supabase functions deploy create-monime-checkout
supabase functions deploy verify-monime-payment
supabase functions deploy monime-webhook
supabase functions deploy create-field-collection
supabase functions deploy process-monime-payout
supabase functions deploy process-jobs
supabase functions deploy search-knowledge
```

Campaign email and push delivery

Campaigns use the notification outbox and always honor each client's **Offers & marketing** preference plus their email, push, and in-app channel toggles.

Configure email and SMS in **Admin → Settings → Messaging** (Resend, Amazon SES, or SendGrid; Twilio, Africa's Talking, or Termii). Keys are encrypted server-side.

Optional Edge Function secret fallbacks (dashboard keys win when both exist):

- `RESEND_API_KEY` — Resend fallback if no dashboard email key is saved
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` — SMS fallback
- `MESSAGING_SECRETS_KEY` — AES key for dashboard credentials (falls back to `PHONE_OTP_PEPPER`)
- `APP_URL=https://alphateknexus.vercel.app` — CTA, push, and preference links
- `FCM_SERVICE_ACCOUNT_JSON` — preferred Firebase service-account JSON for FCM HTTP v1
- `FCM_SERVER_KEY` — optional legacy fallback only

Then apply the campaign migration and deploy both delivery functions:

```bash
supabase db push --project-ref "$SUPABASE_PROJECT_REF"
supabase functions deploy send-campaign
supabase functions deploy send-notification
```

Native push permission is requested only when the user enables Push Notifications in settings. Android uses separate `general` and `marketing` notification channels. Campaign performance records unique banner views, CTA clicks, and dismissals without exposing service-role credentials to the client.

Client sign-up collects a unique E.164 phone. When **SMS OTP** is on in Messaging and an SMS provider is configured, the 6-digit code is sent by SMS (never shown in the app, never `VITE_*`, never Vercel). Email verification uses the Messaging email provider the same way.

- `PHONE_OTP_PEPPER` — long random string used to hash OTP codes at rest (Edge Function secret)
- `MESSAGING_SECRETS_KEY` — optional dedicated AES key for provider credentials

Signup only gates OTP when the matching provider is actually configured, so users are not stuck.

After changing these functions:

```bash
supabase db push --project-ref "$SUPABASE_PROJECT_REF"
supabase functions deploy manage-messaging
supabase functions deploy create-account
supabase functions deploy send-phone-otp
supabase functions deploy verify-phone-otp
supabase functions deploy change-phone-otp
supabase functions deploy send-verification-code
supabase functions deploy send-notification
```

Optional: Running Supabase locally

Supabase provides a local emulator for some workflows; consult Supabase docs if you prefer a fully local stack.

If you'd like, I can also add a shortened `CONTRIBUTING` section to `README.md` that points to this file. Reply "yes" to add it.
