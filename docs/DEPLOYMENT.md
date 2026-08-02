# Deployment

The app ships as a **single Node web service**: Express serves the built SPA from
`demo/dist` *and* hosts the AI endpoint, so `GEMINI_API_KEY` never reaches the browser and
there is no CORS to configure.

## Render (Blueprint)

`render.yaml` at the repo root describes the whole service. In the Render dashboard choose
**New → Blueprint**, point it at this repo, and you'll be prompted for `GEMINI_API_KEY`
(declared `sync: false`, so it is entered by hand and never committed).

| Setting | Value |
|---|---|
| Build | `yarn install --frozen-lockfile && NODE_OPTIONS=--openssl-legacy-provider yarn build-demo` |
| Start | `node server/index.js` |
| Health check | `/healthz` |
| Node | 20.19.0 (`.node-version` + `NODE_VERSION`) |

Environment variables: `GEMINI_API_KEY` (required), `GEMINI_MODEL` (default
`gemini-3.6-flash`), `AI_RATE_LIMIT_PER_MIN` (default 20), `AI_TIMEOUT_MS` (default 45000).
`PORT` is injected by Render — don't declare it.

### Why the OpenSSL flag

This project builds with webpack 4, which hashes using OpenSSL's `md4`. Node 17 removed it,
so the build fails with `ERR_OSSL_EVP_UNSUPPORTED` unless `--openssl-legacy-provider` is
set. The flag is scoped to the build command only; the server itself runs clean. Node is
pinned to 20 — new enough for `@google/genai`, old enough that the legacy provider exists.

Don't let Render float to the latest Node: a future major may drop the legacy provider
entirely. The `.node-version` pin is what protects you.

### If the build ever breaks

`demo/dist` is committed (upstream tracks it — `.gitignore`'s `dist/*` is root-anchored and
does not match `demo/dist`). So you can drop the build command to
`yarn install --frozen-lockfile` and serve the committed bundle while you sort the build out.

### Yarn, not npm

Only `yarn.lock` exists. Mixing installers resolves transitive versions differently and is a
classic "works locally, breaks in production" source. If you'd rather use npm, generate and
commit a `package-lock.json` first. Never install with `--production`: webpack and babel are
devDependencies and are needed at build time.

## Local development

```bash
cp .env.example .env          # add your GEMINI_API_KEY
npm install

npm run start-server          # API + static, port 3000
npm start                     # webpack-dev-server, port 9000, proxies /api to :3000
```

The client always calls a relative `/api/ai/edit`. In production the same server serves both;
in development the dev-server proxy handles it. `window.__AI_API_BASE__` is available as an
override if you ever host the SPA separately.

Without a key the app still runs — `/healthz` reports `hasKey: false` and the chat shows a
clear "not configured" message rather than failing obscurely.

```bash
npm run test-ai               # 36 headless tests for the edit engine
npm run build-render          # production bundle with the OpenSSL flag
```

## Security note

`/api/ai/edit` is **unauthenticated**. Anyone who finds the URL can spend your Gemini quota.
`server/rate-limit.js` caps requests per IP per minute, but it is in-memory and therefore
per-instance — a speed bump, not access control.

If the URL is shared beyond you, either set a hard budget alert in Google Cloud or add a
shared-secret header. Prompt size, digest size (120 KB) and batch size (25 operations) are
all capped, and upstream error text is logged server-side but never returned to the client,
since it can echo request content.

## A note on packaging

This fork is deploy-oriented rather than npm-publish-oriented: `express` and `@google/genai`
sit in `dependencies` so a single install serves both the build and the server. The library
build (`build-commonjs` / `build-es`) only compiles `src/`, so `server/` never ends up in it.
