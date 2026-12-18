# Vajra AI

Vajra AI uses Groq for Chat, Google Gemini for Live Voice, and the existing Cloudflare Worker for Image Studio. Firebase Authentication is used for Google sign-in and email/password accounts.

## Local setup

1. Install Node.js 20 or newer.
2. Open `.env` and add your own Groq and Google AI Studio keys. `.env.example` is a template.
3. Run:

```bash
npm install
npm run dev
```

Open the local URL printed by the command (normally http://localhost:5173). The local server runs Vite and both API routes together; you do not need to sign in to Vercel.

## Mandatory multi-provider grounding

Every non-empty text question is sent to all six configured search integrations in parallel:

1. Google Vertex AI Search / Agent Search (`searchLite` for public-website engines)
2. Brave Search API
3. Tavily Search API
4. Exa Search API
5. Perplexity Agent API with `web_search` (the current successor path to the legacy Sonar chat-completions API)
6. xAI Grok Responses API with `web_search`

The backend merges duplicate URLs, keeps provider provenance, and requires at least `GROUNDING_MIN_PROVIDERS` providers to return usable source URLs (default `5`). It then asks Groq to audit the evidence for supported claims, conflicts, stale information and unsupported claims, followed by a separate Groq answer-generation call. The answer includes source markers and the UI displays the provider results and fact-check summary.

Missing API keys do not get silently substituted with invented search results. All six integrations are attempted, but only configured providers can return results. If fewer than the configured minimum succeed, the request fails closed instead of generating an ungrounded factual answer. The default requires at least five successful providers. Set `GROUNDING_MIN_PROVIDERS=6` to require all six, or lower it only if you intentionally want to accept fewer providers.

Google Vertex AI Search requires a configured public-website Search/Agent Search engine, project ID and API key. Its `searchLite` endpoint is limited to public website search; it is not a general-purpose unrestricted Google web search. Provider availability, pricing, quotas and model access depend on each provider account.

## Vercel deployment

Import this project into Vercel and add these server-side environment variables in Project Settings → Environment Variables:

- `GROQ_API_KEY` (required for Chat)
- `GROQ_CHAT_MODEL` = `qwen/qwen3.8-27b` (optional)
- `GEMINI_API_KEY` (required for Live Voice)
- `GEMINI_LIVE_MODEL` = `gemini-3.1-flash-live-preview` (optional)
- `VITE_IMAGE_WORKER_URL` (optional; defaults to the existing image worker URL)
- `GOOGLE_VERTEX_SEARCH_API_KEY`, `GOOGLE_VERTEX_PROJECT_ID`, `GOOGLE_VERTEX_ENGINE_ID`, `GOOGLE_VERTEX_LOCATION`
- `BRAVE_SEARCH_API_KEY`
- `TAVILY_API_KEY`
- `EXA_API_KEY`
- `PERPLEXITY_API_KEY`
- `XAI_API_KEY`, `XAI_SEARCH_MODEL` (optional; defaults to `grok-4.7`)
- `GROUNDING_MIN_PROVIDERS` (optional; defaults to `5`)

Redeploy after setting environment variables. Vercel deploys `api/chat.ts`, `api/live-token.ts`, and `api/health.ts` as serverless functions. The project intentionally has no catch-all `vercel.json` rewrite: Vercel must be allowed to resolve `/api/*` to serverless functions instead of rewriting API requests to the SPA `index.html`. After deployment, open `https://YOUR-DOMAIN/api/health`; it should return JSON with `"ok": true`.

## Separation of AI systems

- Chat: Groq (`api/_lib/groq.ts`, `api/chat.ts`, `src/lib/chat.ts`).
- Live Voice: Gemini. The Live Voice token route and voice client are unchanged in this grounding update.
- Image Studio: existing Cloudflare Worker integration is unchanged.

## Image Studio

The original Cloudflare Workers AI image worker is kept under `vedant-image-worker/`. It uses the existing deployed worker URL by default. If that worker is no longer deployed, deploy it from its folder and update `VITE_IMAGE_WORKER_URL` to the new `/generate-image` URL.

## Firebase Authentication

The app uses Firebase Authentication for Google sign-in and email/password accounts. Set the following Vite environment variables in your local `.env` file and in Vercel Project Settings → Environment Variables:

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`

In Firebase Console → Authentication → Sign-in method, enable **Google** and **Email/Password**. In Authentication → Settings → Authorized domains, add `localhost` for local development and your exact deployed Vercel domain for production. After changing Vercel environment variables, redeploy the app.

Chat history is kept separately in the current browser for each signed-in Firebase user. It is not cloud-synced between devices yet. The configured owner email `shivac917067@gmail.com` is marked with an Admin badge in the interface. The app currently has no project-editing or user-facing source-code controls; do not treat a client-side email check as server-side authorization for future privileged operations. Any future admin-only server actions must be protected with Firebase Admin SDK verified ID tokens and server-issued custom claims.

## Responsive layout

The app automatically adapts to phone, tablet, and desktop/laptop widths. On larger screens the chat-history sidebar stays visible beside the workspace; on tablet and phone it becomes a slide-out menu. Chat, Live Voice, Image Studio, login, and account controls use responsive sizing and safe-area spacing. No separate mobile/desktop build or manual display setting is required.

## Chat attachments and Send button

The chat composer enables the Send arrow when either a text prompt or a supported attachment is present. Selecting an image or supported text/code file enables the white Send arrow; clicking it submits the attachment to `/api/chat` together with the prompt. An image-only message automatically asks Vajra AI to analyze the image. Supported attachments are images and text-based files (TXT, MD, CSV, JSON, XML, JS, TS/TSX, JSX, HTML, and CSS), up to 3 MB. PDF and other binary document formats are not currently parsed by the chat endpoint.
