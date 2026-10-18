# AGENTS.md

## Commands
- **Development**: `npm run dev`
- **Validation suite**: `npm run typecheck && npm run lint && npm test`
- **Local-only file guard**: `node scripts/check-local-only.js` (no dependencies required)
- **Playwright E2E**: `npx playwright test --project=chromium`; WebKit: `npx playwright test --project=webkit` *(Nobara/Fedora setup: `docs/webkit-on-fedora.md`)*
- **Production server build & start**: `npm run build && npm start`

## Architecture Summary
- **Stack**: React 19 + Vite 8 + Tailwind CSS 4 (Vite plugin) + TypeScript
- **Processing**: 100% browser-side processing (no upload backend)
- **Format Support**: Single source of truth at `src/engine/universal/types.ts`
- **Worker Tracing**: `src/workers/traceWorker.ts` and `traceWorkerClient.ts`
- **Production Server**: `start-server.js` with SPA fallback, CSP, and compression
- **Assets**: `public/` for web deployment (`design-assets/` ignored)

## Rules
- Maintain 100% client-side execution for image processing and conversions.
- Always consult `src/engine/universal/types.ts` for supported formats and capabilities.
- Keep output concise, structured, and free of filler or generic advice.

## File naming
- Name new files after the feature or behavior they cover, using clear, professional terms and the directory's existing conventions. For example, use `publication-guard.test.js` for tests of publication safeguards.
- Review new public filenames before committing or pushing. Keep standard suffixes such as `.test.js`; avoid vague, temporary, or internal-workflow labels.

## Local-only paths
Keep these repository-root paths ignored. Never stage, force-add, commit, or copy them into deployment assets:
- `project-notes/`
- `docs/superpowers/`
- `src/test/`
- `test/start-server.test.js` (superseded by `tests/server/start-server.test.js`)
- `src/engine/testEngine.ts`
- `src/utils/themeHelper.ts`
- `src/components/HoverBackground.tsx` and `src/components/HoverBackground.test.tsx`
- `src/components/VectorBackground.tsx` and `src/components/VectorBackground.test.tsx`
- `src/components/common/Tooltip.tsx`
- `public/background.mp4`
- `postcss.config.js`
- `Audit Prompt`

Do not publish private note contents or local filesystem paths in public files or GitHub text.
Keep real `.env` and `.env.*` files untracked at any depth. Only reviewed `.env.example` and `.env.*.example` files may be committed.
`test/fixtures/quadrantImage.ts` is shared test source and must stay tracked. The `test/` directory is not local-only. Keep the existing `.vscode/extensions.json` exception.
Run the local-only file guard before committing. It checks tracked paths without reading file contents.

## Commit and push prose
- Use plain, professional, product-focused wording in public filenames, code comments, app text, documentation, commit messages, and PR descriptions. Describe behavior, changes, and user or maintainer benefits; avoid chat-style wording, personal anecdotes, internal task labels, and unsupported claims.
- Before committing, inspect the complete staged diff and drafted commit message. Before pushing, inspect every outgoing commit and its message, including previously committed files, plus any accompanying PR text.
- Check for personal or account details, private notes, conversation excerpts, local filesystem paths, and personal agent or skill workflows. Keep these local; publish only material with a clear user or maintainer purpose. Preserve legitimate project attribution and licensing.
- Keep technical terms and existing commit conventions accurate. Preserve facts, code, commands, links, and data; do not invent facts or authorship. If wording or publication suitability is unclear, leave the affected material local and ask before publishing.
- If the push review finds needed fixes, use the normal authorized commit workflow. A push does not change existing commit contents; do not amend commits or rewrite history unless requested.
