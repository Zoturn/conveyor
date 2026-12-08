---
paths:
  - "**/.env*"
  - "**/.gitignore"
  - "**/env*.{ts,js,mjs}"
  - "**/config/**"
  - "**/docker-compose*.{yml,yaml}"
  - "**/compose*.{yml,yaml}"
  - "**/Dockerfile*"
---
# Environment and secrets

- `.gitignore` ignores `.env*` and allows only `!.env.example`. Never commit any other env file.
- Every variable is declared once in a validated schema read at boot. The app fails fast and names the variable when one is missing or invalid. `.env.example` lists every variable with a safe placeholder.
- Differences between environments are explicit variables with defaults (e.g. `STORAGE_DRIVER`, `X_ENABLED`), not hidden branches on `NODE_ENV`; leave `NODE_ENV` to the framework and build. Production refuses unsafe values (in-memory stores, disabled security checks).
- Variables exposed to the browser (framework public prefixes such as `NEXT_PUBLIC_`, `VITE_`) are never secrets.
- When you add or rename a variable, update the schema, `.env.example`, CI and deploy config in the same change.
- Build and cache keys include every env file that affects the output.
