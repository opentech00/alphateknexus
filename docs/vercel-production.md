# Vercel production

This app is a Vite MPA. **Vercel** builds and hosts production. Database migrations and edge functions stay on Supabase and are applied with the CLI, not from Vercel.

## Project settings

Vercel should use:

- Framework: Vite (auto-detected)
- Build command: `npm run build`
- Output directory: `dist`
- Node.js: 24.x

Production URL: **https://www.alphateknexus.com**. `alphateknexus.vercel.app` still serves the same deployment. Pretty URLs are defined in `vercel.json`: `/admin`, `/employee`, and `/field` serve the matching HTML entry points. `/payment-return` and `/field-paid` serve the client app so Monime can return on HTTPS. Monime sends that return as POST; `middleware.ts` answers with a 303 so the browser loads the page with GET. A POST left on the static file is HTTP 405.

The iOS PWA (Add to Home Screen) only works on this production HTTPS origin in Safari on a real iPhone. It does not work in Chrome, in-app browsers, or localhost.

## Environment variables

Set these in the Vercel project (**Settings → Environment Variables**), for Production (and Preview if you use it):

| Name | Purpose |
|------|---------|
| `VITE_SUPABASE_URL` | Supabase project URL |
| `VITE_SUPABASE_ANON_KEY` | Supabase anon/public key |
| `MAPBOX_ACCESS_TOKEN` | Mapbox public token (`pk.`) for live map tiles. The app also accepts `VITE_MAPBOX_ACCESS_TOKEN`. |

`VITE_*` and `MAPBOX_ACCESS_TOKEN` are baked into the client bundle at build time. After changing them, trigger a new deploy. Use a public `pk.` token on Vercel. Do not put a secret `sk.` token in this variable.

**Do not** add `SUPABASE_SERVICE_ROLE_KEY`, `PHONE_OTP_PEPPER`, `MESSAGING_SECRETS_KEY`, `RESEND_API_KEY`, Twilio keys, or any other server secret to Vercel. This frontend must never ship those values. Mail/SMS keys are saved encrypted from Admin → Settings → Messaging, or as Supabase Edge Function secrets.

Mapbox address search and driving directions use the `MAPBOX_ACCESS_TOKEN` **Supabase Edge Function secret**. That secret stays on Supabase. The Vercel value with the same name is only the public map token.

## Database migrations

Apply schema changes locally (or from any trusted machine), not from Vercel:

```bash
supabase login
supabase link --project-ref your_project_ref
supabase db push --project-ref your_project_ref
```

Edge functions are deployed the same way, for example:

```bash
supabase functions deploy address-search --project-ref your_project_ref
```

## Local verification

```bash
npm ci
npm run typecheck
npm run lint
npm run build
```
