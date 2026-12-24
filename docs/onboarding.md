# Onboarding

## First Run

1. Run `npm run setup`
2. Run `npm run dev` for the browser/demo workspace or `npm run native:check` to compile-check the native shell
3. For the demo with sample hosts, open the browser preview with `?demo=1`; otherwise connections are live
4. Copy `.env.example` to `.env` if you need local release overrides; shared non-secret defaults
   already live in `.env.shared`

## What To Learn First

- `apps/desktop/src/lib/api.ts`: frontend transport seam
- `src-tauri/src/native_transport.rs`: native SSH, SFTP, forwarding, snippets, and trust tooling
- `src-tauri/src/keychain_support.rs`: native runtime secret persistence
- `docs/roadmap/roadmap.md`: product roadmap context and known risks
- GitHub Issues through `ai-pipeline`: active AI task state

## Safe Defaults

- Use demo mode for screenshots and seeded UI review.
- Use the native shell for real SSH, trust, and secret-storage checks.
- Run `npm run native:trust` before changing native key or trust behavior.
- Run `npm run native:notary:auth:test` before changing release credential logic.
