# Email delivery

Signup codes, new messages, clock-in reminders, job assignments, receipts, invoices, withdrawals, support replies, booking reminders, campaigns, and other mail go through **Admin → Settings → Messaging**.

Recommended providers:

1. **Resend** — paste an API key and a verified from-address.
2. **Amazon SES** — Access Key ID, secret, and region.
3. **SendGrid** — a single API key.

Keys are encrypted in `messaging_secrets` (service role only). They never go into `VITE_*`, Vercel, or the Android bundle.

Optional fallback: set `RESEND_API_KEY` as a Supabase Edge Function secret. The dashboard key wins when both are present.

```bash
supabase secrets set RESEND_API_KEY=re_your_key_here
```

Never commit a real API key. If a key was ever pasted into this repo or a chat, rotate it in the provider dashboard.
