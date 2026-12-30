import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// Functional directives (Vitest environment, ts/eslint/prettier pragmas) are
// consumed by tooling, not prose for readers, so they never need an allowlist
// entry.
const DIRECTIVE = /^\/\/\s*@(?:vitest-environment|ts-ignore|ts-expect-error|ts-nocheck|eslint|prettier)\b/

const allowed = new Map([
  ["scripts/check-comments.mjs", [
    "// Functional directives (Vitest environment, ts/eslint/prettier pragmas) are",
    "// consumed by tooling, not prose for readers, so they never need an allowlist",
    "// entry.",
  ]],
  ["scripts/decision-model-export.mjs", [
    "// Local-only Phase 0 eval-set exporter for the decision model.",
    "// Exports hierarchical classification datasets as JSONL:",
    "//   router-l1.jsonl : top-level folder router (01 Concepts, 02 Papers, ...)",
    "//   body-l2.jsonl   : 07 Body sub-folder classifier (전신교정, 골반·허리, ...)",
    "//",
    "// Read-only: D1 access is SELECT-only via `wrangler d1 execute --remote --json`.",
    "// Extracted data stays in --out-dir (default /tmp/decision-model-eval) and must",
    "// never be committed. Each row: { id, title, state, label, task, expected_output }.",
    "//",
    "// Usage:",
    "//   node scripts/decision-model-export.mjs --user-id <id> [--out-dir /tmp/decision-model-eval]",
    "//        [--source d1|api] [--dry-run] [--limit N] [--min-class-size 5]",
    "//        [--exclude \"00 Inbox,99 Archive\"] [--state-chars 1200]",
    "//   # API fallback (when wrangler auth is unavailable):",
    "//   node scripts/decision-model-export.mjs --source api --base http://localhost:7712 --token ink_...",
    "/** Compress raw note content into a compact classification state string. */",
    "//   node scripts/decision-model-export.mjs --user-id <id> [--out-dir /tmp/decision-model-eval]",
    "//   node scripts/decision-model-export.mjs            # prints per-account counts, exports nothing",
    "//   node scripts/decision-model-export.mjs --all-users  # old mixed-account behaviour",
    "// Production D1 holds multiple accounts; training and inference must stay",
    "// per-user, so exports are single-account by default.",
    "/** Read-only per-account row counts so the caller picks a user_id explicitly. */",
  ]],
  ["scripts/decision-model-bench.mjs", [
    "// Local-only Phase 0/0.5 benchmark for the wiki decision model.",
    "//",
    "// Primary provider `nvidia-logprobs`: NVIDIA NIM OpenAI-compatible",
    "// chat/completions with max_tokens=1, temperature=0, logprobs=true,",
    "// top_logprobs=20. Choice-letter token logprobs are softmax-renormalized into",
    "// per-choice probabilities -> accuracy, 10-bin ECE, coverage vs auto-handling",
    "// accuracy at T=0.70/0.80/0.85/0.90, latency p50/p95, usage/cost estimate.",
    "//",
    "// Phase 0.5 additions:",
    "//   --permutations k   cyclic option-order permutations averaged per note",
    "//                      (probability space) to cancel first-option bias.",
    "//   --few-shot k       k shortest-state examples per class, taken from rows",
    "//                      NOT in the stratified eval sample (no data leakage).",
    "//   --calibrate        2-fold cross-fit temperature scaling; reports raw vs",
    "//                      calibrated 10-bin ECE and thresholds.",
    "//",
    "// Usage:",
    "//   node scripts/decision-model-bench.mjs --task router-l1 --limit 40",
    "//   node scripts/decision-model-bench.mjs --task body-l2 --limit 40 --permutations 3",
    "//   node scripts/decision-model-bench.mjs --task router-l1 --limit 40 \\",
    "//        --permutations 3 --few-shot 1 --calibrate --model nemotron-3.5-lightning-30b-a3b",
    "//   node scripts/decision-model-bench.mjs --input /path/to/file.jsonl ...",
    "//   node scripts/decision-model-bench.mjs --provider gradiated   # stub, needs GRADIATED_API_KEY",
    "//   node scripts/decision-model-bench.mjs --provider cloudflare-clef --clef-model clef-2 --task router-l1 --limit 40",
    "//   node scripts/decision-model-bench.mjs --provider cloudflare-clef --clef-model clef-flash --task body-l2",
    "//        cloudflare-clef builds the same choice question/criteria as",
    "//        src/worker/lib/clef-folder-classifier.ts (no permutations/few-shot/calibration).",
    "//",
    "// NVIDIA_API_KEY or ~/.config/opencode/secrets/nvidia.token feeds nvidia-logprobs;",
    "// cloudflare-clef reads CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID.",
    "// Never logs token values. Data/results stay under /tmp/decision-model-eval.",
    "/** Deterministic PRNG so few-shot selection and fold splits are reproducible. */",
    "/** letter -> label, validated for consistency across rows */",
    "/** Rotate the canonical choice list left by r; prompt letters re-assigned A.. */",
    "/**\n * Few-shot examples per class from rows NOT in the eval sample (leakage guard).\n * Deterministic: shortest-state first per class.\n */",
    "/** Default model chain from opencode.json + known-good fallbacks. */",
    "/* ignore */",
    "/* keep null */",
    "/** Request with retry/backoff for 429/5xx/network. Non-retryable: 400/401/403/404/410. */",
    "/** Map one top-logprob token to a choice letter (case-insensitive), else null. */",
    "/**\n * Softmax-renormalized probabilities over choice letters from top_logprobs,\n * returned as an array aligned to the ordered (possibly rotated) choices.\n * Case variants of a letter are summed in linear space; letters absent from\n * top-20 get min(present) - 5 nats (documented approximation).\n */",
    "// A permutation call whose top-20 logprobs contain no choice letter",
    "// (rare prose start). Keep going; drop the row only if none succeed.",
    "/**\n * Temperature scaling fitted on log-prob \"logits\": p_i ∝ exp(log_i / T).\n * Grid search minimizing NLL; argmax is invariant so accuracy is unchanged.\n */",
    "/** 2-fold cross-fit: fit T on one half, apply to the other, then swap. */",
  ]],
  ["scripts/decision-model-tfidf-bench.mjs", [
    "// Local-only non-LLM baseline for the wiki decision model: TF-IDF over",
    "// Korean character n-grams (2-4 per whitespace token) + token unigrams, with",
    "// three dependency-free classifiers (Multinomial Naive Bayes, softmax",
    "// logistic regression via AdaGrad, cosine nearest-centroid).",
    "//",
    "// Runs Stratified k-fold CV on the FULL exported eval sets (no sampling) and",
    "// reports the same metrics as decision-model-bench.mjs: accuracy, macro-F1,",
    "// 10-bin ECE before/after temperature scaling, coverage vs auto-handling",
    "// accuracy at T=0.70/0.80/0.85/0.90, top confusion pairs, per-note predict",
    "// latency. Temperature T is fitted per fold on an inner calibration split of",
    "// the training fold (no test leakage); the classifier is then retrained on",
    "// the full training fold and evaluated on the untouched test fold.",
    "//",
    "// Usage:",
    "//   node scripts/decision-model-tfidf-bench.mjs --task router-l1",
    "//   node scripts/decision-model-tfidf-bench.mjs --task body-l2 [--folds 5] [--seed 42]",
    "//   node scripts/decision-model-tfidf-bench.mjs --input /path/file.jsonl [--clf nb,logreg,centroid]",
    "//",
    "// Data/results stay under /tmp/decision-model-eval and must never be committed.",
    "/** Token unigrams + char n-grams (2-4) of each whitespace token. */",
    "/**\n * Vectorizer fitted on a training fold only (no leakage). Sublinear TF,\n * smooth IDF, L2-normalized TF-IDF rows, plus raw-count sparse rows for NB.\n */",
    "/** Deterministic stratified k-fold assignment (seeded round-robin per class). */",
    "/** Stratified 75/25 inner split for temperature calibration. */",
    "// --- classifiers: fit(trainDocs, trainY) -> model with scores(doc) -> logits ---",
    "/** Multinomial NB on raw counts; logits are class joint log-likelihoods. */",
    "/** Softmax logistic regression on TF-IDF; full-batch AdaGrad, L2 regularized. */",
    "/** Cosine nearest-centroid on TF-IDF; logits are cosine similarities. */",
    "/** Grid-search T minimizing NLL of softmax(logits / T) against true labels. */",
    "/** Full CV run for one classifier; returns pooled metrics over test folds. */",
  ]],
  ["scripts/check-i18n.mjs", [
    "// The OAuth consent page is a self-contained HTML document with its own",
    "// language switch (cookie-based); it does not use the React i18n layer.",
  ]],
  ["scripts/llm-wiki-local-distill.mjs", [
    "// Local distill helper: POST /api/distill via Bearer ink_ token",
    "// Usage:",
    "//   node scripts/llm-wiki-local-distill.mjs --base http://localhost:7712 --token ink_... --dry-run",
    "//   node scripts/llm-wiki-local-distill.mjs --base http://localhost:7712 --token ink_... --dry-run --folder-id <id>",
    "//   node scripts/llm-wiki-local-distill.mjs --base http://localhost:7712 --token ink_... --limit 3",
    "//   node scripts/llm-wiki-local-distill.mjs --base http://localhost:7712 --token ink_... --note-id <note_id>",
    "//   node scripts/llm-wiki-local-distill.mjs --base http://localhost:7712 --token ink_... --limit 1 --folder-id <id>",
    "// batch — sequential to avoid neuron burst",
  ]],
  ["scripts/llm-wiki-local-ingest.mjs", [
    "// Local ingest helper: POST /api/capture via Bearer ink_ token",
    "// Usage:",
    "//   node scripts/llm-wiki-local-ingest.mjs --base http://localhost:7712 --token ink_... --url https://example.com",
    "//   node scripts/llm-wiki-local-ingest.mjs --base http://localhost:7712 --token ink_... --file ./draft.md --title \"My Concept\" --folder-id <id>",
  ]],
  ["src/client/editor/CodeEditor.tsx", [
    "// Preserve undo history across mode changes once editing has started.",
  ]],
  ["src/client/editor/codeLanguages.ts", [
    "// Highlighting removed: no code languages are loaded.",
    "// Kept as empty array so the editor behaves as plain Markdown without syntax colors.",
  ]],
  ["src/client/editor/live-preview.ts", [
    "// Preserve the source line under the pointer, including rows inside tables/lists.",
    "/** Decorations change presentation only; all editing, undo, search and saving use Markdown. */",
    "// Keep typing synchronous and cheap. Reparse after a short idle window; never",
    "// display stale HTML for a block whose source was touched in the meantime.",
  ]],
  ["src/client/features/graph/GraphPanel.tsx", [
    "// Private browsing or a locked-down browser can reject local preferences.",
  ]],
  ["src/client/features/preview/block-edit.ts", [
    "/** Pure helpers for per-block click-to-edit inside the reading preview.\n *\n * Blocks map to Markdown source lines: the renderer stamps top-level preview\n * elements with `data-line` (0-based start line). The end line is derived from\n * the next sibling block's start line, falling back to the total line count.\n * All edits splice plain source lines so the existing revision-safe\n * `editContent` path stays the single writer.\n */",
    "/** Slice the half-open `[startLine, endLine)` range; out-of-range ends clamp. */",
    "/**\n * Replace the half-open `[startLine, endLine)` range with draft lines.\n * Returns the original source untouched when the range is invalid, so callers\n * can never corrupt a note from a stale block anchor.\n */",
    "/** End line for the block starting at `startLine`: next sibling start or EOF. */",
    "/**\n * Map a click target to the top-level preview block being edited. Nested\n * `data-line` elements (tables, callouts) ascend to the direct child of the\n * preview host so one tap edits exactly the visible block.\n */",
    "/** Links, media, tasks, tabs and toolbar buttons keep their own behavior. */",
  ]],
  ["src/client/features/preview/BlockEditor.tsx", [
    "/** In-place per-block editor: readable view stays, tools appear only here. */",
  ]],
  ["src/client/features/preview/Preview.tsx", [
    "/** Click a rendered block to edit it in place. Defaults to true. */",
    "// Per-block click-to-edit: the rendered block is hidden and a small editor",
    "// is mounted in its place. Writes go through the same revision-safe",
    "// `editContent` path as the full editor, so no edit capability is lost.",
    "// While a block is being edited the preview DOM hosts the editor mount;",
    "// defer re-rendering so the draft is never wiped, then refresh on close.",
    "// An editor opened while this prepare was in flight: never wipe its",
    "// DOM node, defer the refresh until the editor closes instead.",
    "// Clicks inside the in-place block editor belong to the editor.",
    "// Reading view stays readable by default; a plain click on a rendered",
    "// block opens it for editing right in place. Focus leaving the editor",
    "// (save on blur, cancel on Escape) restores the read appearance.",
  ]],
  ["src/client/features/settings/PushSettings.tsx", [
    "/** CKCZ-27: per-device Web Push opt-in. Default off; state lives in the push service, not in user settings. */",
    "// toJSON keys are already base64url, matching the server format.",
    "// CKCZ-29: trigger switches are per member, so they load independently of",
    "// this device's subscription state.",
  ]],
  ["src/client/features/share/share-form.ts", [
    "// A new or replaced passcode must be at least 4 characters (the server",
    "// enforces the same minimum); short codes are trivially brute-forced.",
  ]],
  ["src/client/features/workspace/reading-position.ts", [
    "// Reading position is optional when browser storage is unavailable.",
  ]],
  ["src/client/lib/api.ts", [
    "// CKCZ-83: clipboard capture reuses the shortcut endpoint; the web session",
    "// cookie authenticates, and jina enrichment runs server-side (can be slow).",
  ]],
  ["src/client/lib/capture.ts", [
    "/** CKCZ-83: one-tap clipboard capture for the web app (session auth, no API key setup). */",
    "/**\n * Extracts the first http(s) URL from arbitrary clipboard text, trimming the\n * trailing punctuation prose picks up. A closing parenthesis is only dropped\n * when unbalanced, so wiki URLs like /wiki/Foo_(bar) survive.\n */",
    "/**\n * One-tap capture: reads the clipboard, captures the first URL through the\n * same server pipeline the iOS shortcut uses (jina enrichment, MCP write\n * gate). When the browser cannot read the clipboard or it is empty, callers\n * open the manual paste dialog instead. Only a real capture failure falls\n * back to the shared error toast. Never throws - UI callers only need to\n * clear their busy state.\n */",
    "/** Manual fallback: captures the first URL from text the user pasted themselves. */",
  ]],
  ["src/client/lib/autosave.ts", [
    "/**\n * Autosave scheduling for the editor.\n *\n * Short notes save on the user's own `autoSaveDelay`. Long notes add delay as\n * they grow: every save sends the whole body and queues a full-text re-index of\n * it, so typing at the end of a 100k-character note would otherwise cost the\n * same as a fresh paragraph every time the writer pauses. The extra delay is\n * bounded, and content is written to the local outbox on every keystroke, so a\n * longer debounce never risks the draft.\n */",
    "/** Notes at or below this size save exactly on the user's configured delay. */",
    "/** Characters of growth that add one `AUTOSAVE_GROWTH_STEP_MS` of delay. */",
    "/** Ceiling on the added delay. */",
  ]],
  ["src/client/lib/i18n.ts", [
    "/** Provides typed runtime localization with on-demand locale loading. */",
    "// Preload the other locale in background for instant switching, but don't block init",
  ]],
  ["src/client/lib/markdown/renderer.ts", [
    "/** Builds the sanitized Markdown rendering pipeline and its Inkstone-specific syntax extensions. */",
    "/** Parse once with the full document environment so reference links retain their targets. */",
  ]],
  ["src/client/lib/sync.ts", [
    "/**\n * CKCZ-26: floor for the polling fallback. Realtime stays untouched; only\n * the no-realtime poll path is slowed (was 5s).\n */",
    "/**\n * Idle backoff ceiling: consecutive no-change polls back off up to this.\n * CKCZ-31: doubled from 5 to 10 minutes — quiet tabs now poll D1 at most\n * ~6x/hour instead of ~12x/hour. Realtime pushes bypass this entirely.\n */",
    "/** After this many consecutive no-change polls the backoff is maxed out. */",
    "/**\n * Effective poll gap for the fallback path: doubles per consecutive\n * no-change poll (30s → 60s → 120s → 240s → 480s → 600s cap). Any poll that\n * observes a change resets the streak to zero. Pure helper for tests.\n */",
    "/** Test seam: current idle streak driving the poll backoff. */",
    "/**\n   * Applies live setting changes (realtime toggle, poll interval) without\n   * tearing down the engine, its WebSocket, or its leadership claim.\n   */",
    "// CKCZ-26: idle backoff — consecutive no-change polls stretch the gap",
    "// so quiet tabs stop hammering D1. Realtime pushes bypass this via",
    "// schedulePull; only the timer path is throttled.",
    "// The engine is created exactly once; later setting changes are pushed",
    "// through updateConfig instead of rebuilding the whole engine.",
  ]],
  ["src/client/store/notes.ts", [
    "/** Coordinates the note cache, offline write-ahead log, optimistic updates, and server synchronization. */",
    "// Keep the current document for fast reads; only slow reads need a loading page.",
    "// Loaded content keeps its revision until the full note arrives.",
  ]],
  ["src/client/store/pwa.ts", [
    "// Reset the flag once the toast is gone, so a later installed worker can",
    "// notify again instead of being permanently suppressed.",
  ]],
  ["src/client/store/session.ts", [
    "// Push unsaved offline edits before clearing local data, otherwise",
    "// they would be silently dropped. Dynamic import keeps the session",
    "// store free of a circular dependency on the notes store.",
  ]],
  ["src/client/styles/editor.css", [
    "/* Live preview shares the preview typography without nesting scroll containers. */",
  ]],
  ["src/client/styles/tokens.css", [
    "/* Small labels are used on both the editor and the darker sunken sidebar. */",
  ]],
  ["src/shared/constants.ts", [
    "// D1 limits an entire row to 2,000,000 bytes; reserve room for note metadata.",
    "// CKCZ-26: slower polling fallback so quiet tabs stop hammering D1.",
  ]],
  ["src/shared/markdown-utils.ts", [
    "/** Provides pure Markdown analysis shared by the browser and Worker runtimes. */",
    "// md-example fences are rendered as live markdown by the client renderer,",
    "// so references inside them count even though stripCodeRegions discards",
    "// them as ordinary code regions.",
    "// A closing fence may only be followed by spaces or tabs.",
  ]],
  ["src/shared/types.ts", [
    "/** POST /api/capture response (shared by the iOS shortcut and the web clipboard capture). */",
    "/** CKCZ-29: per-member push trigger switches (stored per user, like the vocab schedule). */",
    "/** KST weekdays, 0 = Sunday … 6 = Saturday. */",
  ]],
  ["src/worker/attachments/references.ts", [
    "// Retained versions must remain restorable after unused attachments are pruned.",
  ]],
  ["src/worker/backup/snapshot.ts", [
    "/** Produces restorable JSON, readable Markdown, and attachment files for every backup target. */",
  ]],
  ["src/worker/db/fts.ts", [
    "/**\n * Most recently queued notes, newest first. A search uses the ids to read the\n * few notes whose index entry is still settling straight from `notes` instead\n * of abandoning FTS for a full-table LIKE scan.\n *\n * `truncated` means there are more queued notes than the window asked for —\n * the index is genuinely behind (bulk import, fresh database) and the caller\n * should fall back to the LIKE scan.\n */",
  ]],
  ["src/worker/db/tags.ts", [
    "// Tag note counts must start from note_tags. Without the explicit CROSS JOIN",
    "// SQLite starts from notes(user_id) and rescans every note once per tag, which",
    "// turns a personal tag list into hundreds of thousands of D1 row reads.",
  ]],
  ["src/worker/db/writes.ts", [
    "/** Keeps tags, backlinks, full-text indexes, and change records consistent with note writes. */",
    "/**\n   * Content before this write, when the caller already loaded the row. Lets\n   * the FTS queue skip a re-index whose indexed text (the title plus the\n   * truncated body) did not actually change.\n   */",
    "// Re-resolve links that point at this title on every write. A create claims",
    "// existing \"wanted\" links, and an edit repairs rows left stale by an older",
    "// write or a title_key mismatch.",
    "/**\n * True when the text `notes_fts` stores for this note differs from what it\n * stored before. Only the title and the first `ftsContentChars` of the body\n * are indexed, so appending to a very long note past that window leaves the\n * index entry correct and the whole-note re-index unnecessary.\n */",
  ]],
  ["src/worker/env.ts", [
    "/** Workers AI binding for semantic search; optional so AI search degrades gracefully. */",
    "/**\n   * Optional folder-classifier engine switch: \"clef-2\" or \"clef-flash\" routes\n   * shadow folder suggestions through Workers AI's Clef decision model, and any\n   * Clef failure or quota error falls back to the TF-IDF classifier. Unset or\n   * empty keeps the TF-IDF classifier only. Plain Worker var, e.g.\n   * `CLEF_MODEL = \"clef-2\"` under [vars] in wrangler.toml.\n   */",
    "/** Optional jina Reader API key to avoid 429 rate limits on Worker egress IPs. */",
    "/**\n   * NVIDIA NIM API key (CKCZ-48), used as the third chat-generation fallback\n   * after Workers AI's model chain. Set it without committing the value:\n   *   npx wrangler secret put NVIDIA_API_KEY\n   * Optional NVIDIA_MODEL overrides the default\n   * `meta/llama-3.3-70b-instruct` NIM model.\n   */",
    "/**\n   * Web Push (VAPID) bindings for PWA notifications (CKCZ-27).\n   * Provisioning (owner, one time):\n   *   1. Generate a P-256 VAPID pair. Any tool works, e.g.:\n   *        npx --yes web-push generate-vapid-keys --json\n   *   2. Store the secrets (never commit them):\n   *        npx wrangler secret put VAPID_PUBLIC_KEY   # base64url public key\n   *        npx wrangler secret put VAPID_PRIVATE_KEY  # base64url private key\n   *        npx wrangler secret put VAPID_SUBJECT      # e.g. mailto:owner@example.com\n   *   The public key is exposed to signed-in clients via GET /api/push/vapid-key\n   *   so browsers can subscribe; the private key never leaves the Worker.\n   *   Until the secrets exist, push endpoints report `configured: false` and\n   *   subscriptions are accepted but no messages are sent.\n   */",
  ]],
  ["src/worker/index.ts", [
    "// Codex CLI drops the `iss` callback parameter while its rmcp",
    "// dependency enforces it whenever the authorization server advertises",
    "// `authorization_response_iss_parameter_supported` (openai/codex#31573), so",
    "// login fails even though the parameter is on the wire. Serve the metadata",
    "// without that flag to keep codex compatible; the standard RFC 9207 `iss`",
    "// parameter is still appended to callbacks for conforming clients.",
    "// CKCZ-28: daily word (3x) + quiz (1x) pushes. Best-effort internally;",
    "// the outer catch keeps one flaky user from breaking the shared cron.",
    "// CKCZ-29: weekly workout reminders; best-effort like the vocab push.",
  ]],
  ["src/worker/lib/ai-budget.test.ts", [
    "// Minimal in-memory D1Database stub: only the app_meta access used by the",
    "// budget helpers (getMeta/setMeta plus the LIKE scan in listAiBudgetUsage).",
    "// Caller binds `${PREFIX}%:${day}`; emulate the LIKE match.",
    "// Other users and other days are unaffected.",
  ]],
  ["src/worker/lib/ai-budget.ts", [
    "/**\n * Per-user daily budget for Workers AI chat calls (distill + query share one\n * account-wide neuron pool, so each user gets their own daily call cap and a\n * member who burns through theirs can't starve the owner's crons).\n */",
    "/** app_meta key holding an admin-configured override for the daily cap. */",
    "/** app_meta key prefix for per-user daily usage: `ai_budget:<user_id>:<day>`. */",
    "/** UTC day (`YYYY-MM-DD`) a usage counter belongs to. */",
    "/** Meta key tracking one user's AI calls for one UTC day. */",
    "/** Inverse of {@link aiBudgetKey}; null when the key is not a budget key. */",
    "/** Parse a stored usage counter; garbage reads as zero so one bad row can't lock a user out. */",
    "/** Sanitize a configured cap; non-positive garbage falls back to the default. */",
    "/** Effective per-user daily cap: admin override from meta, else the default constant. */",
    "/** How many AI calls a user has consumed on the given UTC day. */",
    "/** Full budget status for one user on the given UTC day. */",
    "/** Every user's usage for one UTC day (for monitoring, e.g. the lint report). */",
    "/**\n * Reserve one AI call for a user. Returns `allowed: false` (and does NOT\n * consume) when the user already hit their daily cap — callers must skip the\n * model call and warn instead of throwing, so one over-budget member never\n * breaks other users' pipelines.\n */",
  ]],
  ["src/worker/lib/ai-chat.ts", [
    "// Primary and fallback Workers AI chat models. Every model in the chain must",
    "// accept { messages, max_tokens, temperature } so one prompt shape works",
    "// across fallbacks. Shared by the distill and query pipelines.",
    "// CKCZ-48: third fallback. When every Workers AI model fails (neuron cap, 429,",
    "// outage) and NVIDIA_API_KEY is configured, generation retries against NVIDIA",
    "// NIM's OpenAI-compatible endpoint so distill/query/vocab keep working.",
    "// Minimal environment needed for chat generation: the Workers AI binding and",
    "// the optional NVIDIA fallback credentials. Callers pass the full Worker Env.",
    "// True when at least one chat provider is configured: the Workers AI binding",
    "// or the NVIDIA NIM fallback key. Routes gate on this instead of AI alone so a",
    "// deployment can run on NVIDIA only, and so a runtime AI outage still degrades",
    "// to the fallback instead of failing the request outright.",
    "// Runs the Workers AI chain, then the NVIDIA NIM fallback. Returns the first",
    "// non-empty response. Returns null when every provider fails or returns",
    "// garbage; never throws.",
  ]],
  ["src/worker/lib/cron-schedule.ts", [
    "/**\n * Cron gating for the scheduled handler.\n *\n * `wrangler.toml` registers `0 * * * *` and `15,45 * * * *`, so `scheduled()`\n * runs 72 times a day and used to re-run every maintenance job each time:\n * backups, four purges, the OAuth provider purge, AI and FTS queue drains,\n * distill, wiki lint and vocab push, each reading and writing D1 rows even\n * when it has nothing to do.\n *\n * Two cadences replace that:\n * - Backups keep an hourly slot on the hourly trigger, because the per-account\n *   schedule setting goes down to `hourly` and `sixHourly` is the default\n *   (BACKUP_INTERVALS); the sweep itself decides who is due.\n * - Everything else is not minute-critical and runs twice a day, at 01:00 and\n *   13:00 UTC (10:00 and 22:00 KST). The Inbox enrich backfill also self-caps\n *   to one small batch per UTC day (CKCZ-17).\n * Vocab pushes and workout reminders keep their own KST slot gating in\n * push-window.ts: a tick runs them only while a configured slot is inside its\n * send window, so their KST punctuality is unchanged.\n */",
  ]],
  ["src/worker/lib/kst-time.ts", [
    "/**\n * Small KST clock helpers shared by the scheduled push jobs (vocab, workout).\n * Korea has no DST, so a fixed +9h offset is exact.\n */",
    "/** Current time in KST as a calendar day plus minutes since midnight. */",
    "/** Parses `HH:MM` into minutes since midnight; null when malformed. */",
    "/** True while inside the send window after a slot's configured time. */",
    "/** Weekday for a `YYYY-MM-DD` calendar day, 0 = Sunday; -1 when unparseable. */",
  ]],
  ["src/worker/lib/notify.ts", [
    "/**\n * How long continuous editing may postpone an FTS re-index. Every save re-arms\n * the settle window, so without this a note typed for minutes would stay out of\n * the index until the writer paused; past this budget the burst indexes the\n * current state once and the window starts over.\n */",
    "/**\n * Round budget for one deferral window. A round either indexes what has\n * settled or waits one more window, so this caps how many waits (and forced\n * passes) a single window may spend before the next budget restarts.\n */",
    "/** When the current deferral budget started. */",
    "/** Drains queued notes; `force` ignores the settle window. */",
    "/** Resolves after one settle window has elapsed (arming it if needed). */",
    "/**\n * The background drain loop for one burst of note writes.\n *\n * `drain(max, false)` honours the settle window, so a note that changed a\n * moment ago is left in the queue and the whole-note FTS re-index is deferred\n * until the writer pauses. When the round budget runs out with work still\n * queued, one forced drain indexes the current state so the queue never\n * drifts far behind the notes table.\n */",
    "// A budget that ran out stops waiting: the next tick indexes the current",
    "// state instead of postponing it again for another settle window.",
    "// The budget restarts once a pass indexes the state being written.",
    "/**\n * Schedules the background FTS drain for this account.\n *\n * A save re-arms the settle window instead of adding work, so a burst of\n * autosaves (a long note being typed) costs one FTS re-index when the writer\n * pauses rather than one per save. Search freshness is unaffected: reads merge\n * the notes still in the queue straight from `notes`.\n */",
    "// A save that lands while the loop is finishing marks the burst for",
    "// another pass; give it one before the entry is dropped, so that note is",
    "// not left queued until the next write.",
  ]],
  ["src/worker/lib/oauth-request.ts", [
    "// Rebuild after consuming the bounded body so the provider can read it once.",
  ]],
  ["src/worker/lib/push-trigger-settings.ts", [
    "/**\n * CKCZ-29: per-member push trigger switches. Stored as one JSON meta row per\n * user (same pattern as the CKCZ-28 vocab schedule), so triggers are isolated\n * between members and never touch the shared settings payload.\n */",
    "/** A workout slot counts as due for this long after its configured time. */",
    "/** True when the workout reminder should fire for this KST day/minute. */",
  ]],
  ["src/worker/lib/push-triggers.ts", [
    "/**\n * CKCZ-29: weekly workout-plan reminder. Runs on every scheduled tick and\n * fires once per KST day for members whose workout days/time are due. The\n * per-day sent marker keeps the two crons from double-sending.\n */",
  ]],
  ["src/worker/lib/request.ts", [
    "// CF-Connecting-IP is injected by the Cloudflare edge and cannot be",
    "// spoofed there. On any other runtime the header is client-controlled,",
    "// so ignore it rather than trusting it for throttling.",
  ]],
  ["src/worker/lib/search-budget.test.ts", [
    "// Minimal in-memory D1Database stub: only the app_meta access used by the",
    "// budget helpers (getMeta/setMeta plus the LIKE scans in the list helpers).",
    "// Caller binds `${PREFIX}%:${day}`; emulate the LIKE match.",
  ]],
  ["src/worker/lib/search-budget.ts", [
    "/**\n * Per-user daily budget for lexical/semantic search calls (CKCZ-26).\n *\n * Tables are small but FTS `MATCH` + `bm25` scores every match before LIMIT\n * and LIKE fallbacks do full-table scans, so cost is cumulative across\n * calls. This mirrors the ai-budget pattern (CKCZ-24): per-user daily call\n * counters in app_meta, warn-and-skip / 429 semantics, generous default cap.\n */",
    "/** app_meta key holding an admin-configured override for the daily cap. */",
    "/** app_meta key prefix for per-user daily usage: `search_budget:<user_id>:<day>`. */",
    "/** app_meta key prefix for per-user daily sync-poll counts: `sync_poll:<user_id>:<day>`. */",
    "/** UTC day (`YYYY-MM-DD`) a usage counter belongs to. Reuses the AI-budget clock. */",
    "/** Meta key tracking one user's search calls for one UTC day. */",
    "/** Inverse of {@link searchBudgetKey}; null when the key is not a search-budget key. */",
    "/** Meta key tracking one user's sync pulls for one UTC day. */",
    "/** Inverse of {@link syncPollKey}; null when the key is not a sync-poll key. */",
    "/** Effective per-user daily cap: admin override from meta, else the default constant. */",
    "/** How many search calls a user has consumed on the given UTC day. */",
    "/** Full budget status for one user on the given UTC day. */",
    "/** Every user's search usage for one UTC day (for monitoring, e.g. the lint report). */",
    "/**\n * Reserve one search call for a user. Returns `allowed: false` (and does NOT\n * consume) when the user already hit their daily cap — callers must skip the\n * D1 query and warn / answer 429 instead of running it, so one abusive\n * client can't burn the account's daily rows-read quota.\n */",
    "/**\n * Record one sync pull for monitoring (no cap — the client backoff in\n * `src/client/lib/sync.ts` is the throttle; this counter only feeds the lint\n * report so runaway pollers are visible without a Cloudflare API token).\n * No longer called by `GET /api/sync`: one app_meta row write per poll was pure\n * D1 quota burn. Kept exported for ad-hoc diagnostics and existing tests.\n */",
    "/** How many sync pulls a user has made on the given UTC day. */",
    "/** Every user's sync-poll counts for one UTC day (for the lint report). */",
  ]],
  ["src/worker/lib/push-window.ts", [
    "/**\n * KST slot windows for the scheduled push jobs.\n *\n * Vocab pushes and workout reminders send inside a per-slot window after a\n * user-configured `HH:MM` time, so the cron only has D1 work to do while some\n * configured slot is inside its window. The union of every account's active\n * slots is mirrored to KV (tiny, one read per tick) and checked before any D1\n * query; the cron tick itself never reads D1 to decide whether to skip.\n */",
    "// Best effort: a missing hint only costs one D1 seed on the next tick.",
    "// Fall through to seeding from D1.",
  ]],
  ["src/worker/lib/vocab-schedule.ts", [
    "/** Default send times, `HH:MM` in KST (the user is on KST). */",
    "/** A slot counts as due for this long after its configured time. */",
    "/** Master toggle for word + quiz pushes. Default off (CKCZ-27 convention). */",
    "/** Three word-push times, `HH:MM` KST. */",
    "/** Quiz-push time, `HH:MM` KST. */",
    "/** Sanitizes stored user input; garbage falls back to defaults per field. */",
  ]],
  ["src/worker/lib/vocab-push.test.ts", [
    "// Day 1 slot 1 starts at offset (15 + 5) % 20 = 0.",
    "// Day 1 slot 0 starts at 15, wrapping past the end.",
    "// Offsets advance 15/day with no overlap for 42 days (630 words), then",
    "// day 42 wraps and covers the remaining 12 — well before the exam.",
    "// 2026-10-11 22:30 UTC == 2026-10-12 07:30 KST.",
    "// 2026-10-12 00:00 UTC == 2026-10-12 09:00 KST.",
    "// The 12:30 slot is served by the :45 cron tick.",
    "// Any pool edit changes the checksum and forces a reload.",
    "// One bad entry invalidates the whole cache (protects the rotation).",
  ]],
  ["src/worker/lib/vocab-push.ts", [
    "/**\n * CKCZ-28: daily English word + quiz push notifications.\n *\n * The content pool lives in the user's wiki (not in the repo): folder\n * `10 English` with the `IELTS 기출 단어` (310 words) and `TOEFL 기출 단어`\n * (332 words) notes as Markdown tables (word | meaning-Korean |\n * example-English). The selector reads those notes at runtime, per user.\n *\n * Word pushes go out 3x/day (morning/noon/evening), 5 words each, with a\n * deterministic date rotation (no LLM). The quiz push goes out 1x/day in the\n * morning and costs exactly 1 LLM call/day, gated by the per-user AI budget\n * (CKCZ-24 pattern: try-consume, warn-and-skip).\n *\n * Coverage math: 642 nominal pool words, 15 words/day starting 2026-10-12.\n * Offsets advance by 15/day with no overlap for the first 42 days (630\n * words); day 42 wraps and covers the remaining 12, so the full pool is\n * covered by 2026-11-23 — before the early-December 2026 exam. A unit test\n * simulates this rotation to keep the math provable.\n */",
    "/** Wiki folder (matched case-insensitively) holding the vocab pool notes. */",
    "/** Pool notes in deterministic order: IELTS first, then TOEFL. */",
    "/** Nominal 기출 pool size (310 IELTS + 332 TOEFL); the rotation math is sized for this. */",
    "/** First rotation day (UTC/KST calendar day `YYYY-MM-DD`). */",
    "/** Exam target: the rotation provably covers the pool before this day. */",
    "/** Optional columns understood by the parser (CKCZ-87). */",
    "/** Optional CKCZ-87 columns; absent for older 3-column tables. */",
    "/**\n * Parses one vocab pool note body. Accepts Markdown table rows shaped\n * `| word | meaning-Korean | example-English |`, plus the optional CKCZ-87\n * columns (pos, ipa, synonyms, collocation, example_ko). Column order is read\n * from the header when present; notes without a header fall back to the\n * original 3-column order. Skips header/separator/blank rows and never throws.\n */",
    "/** Whole days from VOCAB_START_DAY to `day` (`YYYY-MM-DD`); clamps at 0. */",
    "/**\n * Deterministic rotation: day `dayIndex`, slot `slotIndex` (0-2) takes 5\n * consecutive words starting at `(dayIndex * 15 + slotIndex * 5) % N`,\n * wrapping around the pool end.\n */",
    "/** All words scheduled for one day (the 3 slots concatenated, in order). */",
    "/** Meta key caching one user's parsed vocab pool so cron ticks don't re-scan the giant notes. */",
    "/**\n * Lightweight checksum over pool-note identity + freshness + size. Content\n * is never read: the checksum query selects `length(content)`, so an\n * unchanged pool is detected without pulling the giant table bodies.\n */",
    "/**\n * Parses a cached pool; null on any garbage so callers fall through to a\n * fresh load. Strict on purpose: a partial word list would shift the\n * deterministic rotation, so one bad entry invalidates the whole cache.\n */",
    "/** Reads the 기출 pool for one user: IELTS note first, then TOEFL. */",
    "/**\n * CKCZ-31: cached pool read. The pool notes are giant (~3,600-word tables)\n * and the cron ticks 3x/hour, so every tick re-scanning them adds up. The\n * checksum query reads only id/updated_at/length — no bodies — and a cache\n * hit skips the full-content read entirely. One key per user (no per-day\n * fan-out); a pool edit changes the checksum and reloads on the next tick.\n * Best-effort throughout: cache failures fall through to a fresh load.\n */",
    "// Fall through to a fresh load.",
    "// A failed cache write must never fail the push.",
    "/** Builds one 5-word push; deep-links to the note contributing most words. */",
    "/** Prompt for the single daily quiz-generation LLM call. */",
    "/**\n * Cron entry: word pushes 3x/day + quiz push 1x/day per subscribed user.\n * Best-effort throughout — one user's failure never breaks other users or\n * the cron (mirrors how distill handles push errors). Never throws.\n */",
    "// No send when unsubscribed — and skip the pool/LLM work entirely.",
    "// CKCZ-31: one lazy pool load per tick, shared by the word slots and the",
    "// quiz slot. The old code re-read the giant pool notes per slot (up to 4",
    "// full-content reads/user/day); now a tick with N due slots reads once.",
    "// Mark unless the model transiently failed, so an over-budget or",
    "// unconfigured account still caps at one quiz attempt per day while a",
    "// flaky model gets retried on the next cron tick inside the window.",
    "// One LLM call/day: reserve from this user's daily budget first; an",
    "// over-budget member skips with a warning instead of starving others.",
  ]],
  ["src/worker/lib/web-push.test.ts", [
    "// Independent receiver side: ECDH with the client private key.",
  ]],
  ["src/worker/lib/web-push.ts", [
    "/**\n * Minimal Web Push sender (RFC 8291 aes128gcm + RFC 8292 VAPID) built only on\n * WebCrypto, so it runs under workerd. The Node-only `web-push` npm package\n * is intentionally NOT used (it needs Node crypto).\n *\n * VAPID key provisioning (owner, one time):\n *   1. Generate a P-256 pair, e.g. `npx --yes web-push generate-vapid-keys --json`\n *      (any tool that emits base64url keys works; see generateVapidKeyPair below\n *      for the exact key shapes: 65-byte uncompressed public starting with 0x04,\n *      32-byte private).\n *   2. `npx wrangler secret put VAPID_PUBLIC_KEY`  (base64url public key)\n *      `npx wrangler secret put VAPID_PRIVATE_KEY` (base64url private key)\n *      `npx wrangler secret put VAPID_SUBJECT`     (e.g. mailto:owner@example.com)\n */",
    "/** Raw 65-byte uncompressed P-256 public key. */",
    "/** Raw 32-byte P-256 private key. */",
    "/** Base64url-encoded public key, as shared with clients. */",
    "/** Returns null when the deployment has no VAPID keys configured. */",
    "/** Generates a fresh P-256 VAPID pair (handy for tests and local tooling). */",
    "/** Validates untrusted subscribe input; throws on anything malformed. */",
    "/**\n * Encrypts a payload per RFC 8291 (aes128gcm). Returns the exact HTTP body to\n * POST to the push endpoint.\n */",
    "/** Builds the `Authorization` header value for a push request (RFC 8292). */",
    "/** True when the subscription is gone upstream (404/410) and must be deleted. */",
    "/** Sends one encrypted push message. Never throws on HTTP errors. */",
  ]],
  ["src/worker/lib/wiki-index.ts", [
    "/**\n * Root-index generator for the LLM wiki (issue #32): one ~500-token (~2000\n * chars) markdown snapshot an agent reads before anything else, in the\n * Progressive Disclosure spirit — structure and entry points first, details\n * on demand. SQL + the shared head parser only, no LLM calls.\n */",
    "// Hard character budget for the rendered index (~500 tokens of headroom for",
    "// CJK); everything past it is cut at the last full line.",
    "// Markers live in the note head (see wiki-markers.ts), so a short head slice",
    "// is all the scan ever reads — giant notes are never pulled in full.",
    "// Lint reports are derived snapshots, not knowledge; the index skips them the",
    "// same way the lint trust scan does.",
    "// Daily lint reports pile up in this folder, so its count is noise for a map",
    "// of knowledge; it renders compressed as `98 Logs N (lint)`.",
    "// Raw captures that were distilled carry this marker in their head; matching",
    "// it raw mirrors the SQL `instr` prefilter lint uses for the same purpose.",
    "/**\n * Builds the ~500-token root index: total note count, trust split, per-folder\n * counts (empty folders listed separately, the logs folder compressed), hub\n * notes ranked by link degree, and the most recently distilled / verified\n * notes as entry points. Everything is derived from counts, a bounded head\n * scan, and link aggregates — never from note bodies or model calls.\n */",
    "// Cuts whole lines only: an index that stops mid-line would end on a broken",
    "// wikilink, so the budget trims back to the last newline that fits.",
    "// CKCZ-49: a title containing `|` or a newline cannot survive the wikilink",
    "// parser, so linking it would create an unresolved link and a broken index",
    "// line. Only titles that round-trip become links; the rest are flattened.",
  ]],
  ["src/worker/lib/wiki-markers.ts", [
    "/**\n * Lightweight parsers for the wiki trust/freshness/deprecation/edge markers\n * defined in `docs/llm-wiki-schema.md` (`> trust:` / `> verified_at:` /\n * `> status: deprecated` / `> superseded_by:` / `> edge: TYPE [[대상]]`).\n * Pure string logic shared by distill (writes the default marker) and lint\n * (aggregates grades), so the two never drift apart. No LLM, no DB.\n */",
    "/** Marker written by distill; notes without any trust marker read as unverified. */",
    "/** The five epistemic relations a note may declare toward another note (issue #32). */",
    "/** One declared relation: `> edge: <TYPE> [[대상 노트]]` (or derived from `superseded_by`). */",
    "/** Target note title as written (alias and section anchors stripped). */",
    "/** Raw `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SSZ` value; null when absent/malformed. */",
    "/** True when the head carries `> status: deprecated` (issue #31). */",
    "/**\n   * Replacement target title from `> superseded_by: [[대상]]` — the note title\n   * the wikilink points at (alias and section anchors stripped). Null when the\n   * marker is absent or carries no parseable wikilink.\n   */",
    "/**\n   * Epistemic edges declared in the head (issue #32), document order, deduped\n   * by (type, normalized target). `superseded_by` maps to a SUPERSEDES edge\n   * unless an explicit one already covers the same target.\n   */",
    "// Markers live in the note head (the `## Wiki` block or the first few lines),",
    "// so anything below this window is not a marker by definition.",
    "// Line-anchored on purpose: table rows like `| `> trust: unverified` |` or",
    "// nested quotes (`> > trust: ...`) start with other characters and never match.",
    "// One edge per line, `> edge: TYPE [[target]]`; the type is case-insensitive",
    "// (`extends` normalizes to EXTENDS) and unknown types never become edges.",
    "// Same wikilink shape `@shared/markdown-utils` uses for note links: the target",
    "// before the `|` alias, no nested brackets, no newlines. Only the FIRST match",
    "// in a `superseded_by` (or `edge`) value is honoured — a replacement or a",
    "// relation points at one note.",
    "/**\n * Parses `> trust:` / `> verified_at:` / `> status: deprecated` /\n * `> superseded_by:` / `> edge:` from the top of a note body. Only the first\n * 15 lines are considered, and lines inside fenced code blocks are skipped, so\n * notes that merely document or quote the marker format are never misread as\n * carrying markers. Unknown trust values are ignored, falling back to\n * `unverified` — a marker the parser does not fully understand must never\n * overstate trust.\n *\n * `deprecated` is additive on purpose: a note may keep `> status: distilled`\n * alongside it, so every status line is checked instead of first-wins.\n * `superseded_by` resolves through the first `[[wikilink]]` in its value\n * (alias after `|` and `#section` anchors stripped) and is null when nothing\n * link-shaped is there — prose without brackets must not become a title.\n *\n * Edges (issue #32) come from `> edge: TYPE [[대상]]` lines, one per line, in\n * document order, deduped by type + normalized target. The type is\n * case-insensitive and unknown types are dropped like unknown trust values.\n * A `superseded_by` line additionally yields a SUPERSEDES edge at its own\n * position in document order, so an explicit SUPERSEDES edge toward the same\n * target on a later line reads as a duplicate and is dropped.\n */",
    "// First valid marker wins: the line next to `> status:` is the authoritative one.",
    "/**\n * Extracts the note title a `superseded_by` value points at, mirroring the\n * `[[wikilink]]` interpretation rules (`wikiNoteTarget` + alias handling):\n * first wikilink wins, target sits before the `|` alias, `#section`/`^block`\n * anchors are stripped, and pure anchors are not note references.\n */",
    "/** `extends` → EXTENDS; anything outside the five types is not an edge. */",
    "// Same normalization `normalizeLinkKey` applies to wikilink targets, so a",
    "// repeated edge (`[[A]]` then `[[ a ]]`) counts once. Local on purpose: this",
    "// module stays dependency-free and the key is only used for its own dedup.",
    "/**\n * Freshness rule from `docs/llm-wiki-schema.md`: a verification is stale when\n * `verified_at` falls strictly before the note's last-edit day. Comparison is\n * date-only (UTC calendar days). An edit made on the same day as the\n * verification is NOT stale, on purpose: `verified_at` carries at most day\n * precision, so same-day edits cannot be ordered against it and flagging them\n * would over-report staleness. Missing, malformed, or unparseable input never\n * counts as stale either — only a clearly older verification day is flagged.\n */",
  ]],
  ["src/worker/lib/youtube-clean.ts", [
    "/**\n * Helpers for YouTube captures.\n *\n * Raw YouTube page dumps are ~90% boilerplate: nav chrome, sidebar\n * recommendation cards, comments, shopping shelves and transcript sidebars.\n * Feeding all of that to distill wastes neurons and leaks unrelated video\n * titles/products into the summary. These pure helpers keep the header +\n * description (+ a real transcript when present) and drop the rest.\n */",
    "/** Markers where the useful body ends and sidebar/chrome begins. */",
    "/**\n * Pull a real transcript out of the dump when one exists.\n * Placeholder dumps (\"NaN / NaN\") and stubs under 200 chars are ignored.\n */",
    "/**\n * Keep the capture header + description, drop sidebar/comments/shopping\n * cards and image-only thumbnail lines. Appends a salvaged transcript when\n * the dump actually contains one.\n */",
    "// Never cut inside the transcript here — it is salvaged separately.",
    "// Drop nav chrome / bare links only before the description starts.",
    "/**\n * Compact replacement for the raw capture after a successful distill.\n * Keeps title + source URL so the note stays attributable and re-capturable,\n * and removes the multi-KB page dump.\n */",
  ]],
  ["src/worker/mcp/retrieval.ts", [
    "// Deprecated notes (issue #31): surface the replacement so agents do not",
    "// cite superseded knowledge as current. Absent entirely for live notes,",
    "// so existing consumers see no shape change.",
    "// Deprecated notes (issue #31): point at the replacement so agents do",
    "// not treat superseded knowledge as current. Absent for live notes.",
    "// Issue #32: an outgoing link whose target matches a declared edge",
    "// target carries that relation; unmatched links stay unchanged.",
    "/**\n * Deprecated-note hint fields for MCP responses (issue #31): empty for live\n * notes (the keys are absent, not false/null) and `{ deprecated: true,\n * superseded_by: <title | null> }` once the head carries\n * `> status: deprecated`. Takes the shared head-window parser output, so\n * fenced marker examples in prose never trigger the hint.\n */",
    "/**\n * Epistemic-edge field for MCP context responses (issue #32): the declared\n * `> edge:` relations, present only when the head declares at least one so\n * consumers that never saw the field are unaffected by live notes without\n * edges.\n */",
    "// First-wins relation per normalized target: when several edges point at the",
    "// same note, the first declared one is the primary relation a link carries.",
  ]],
  ["src/worker/mcp/api-keys.ts", [
    "/**\n * Static API keys for MCP access.\n *\n * Small or generic MCP clients (scripts, SDKs, unnamed agents) cannot run the\n * OAuth 2.1 dance, so they authenticate with a plain `Authorization: Bearer\n * <key>` header — the universal HTTP standard. The OAuth provider resolves\n * these tokens through its official `resolveExternalToken` hook; the key is\n * never stored or returned again, only its SHA-256 hash.\n */",
    "// 32 random bytes encoded as unpadded base64url is exactly 43 characters.",
    "/**\n * Resolves a bearer token to an account. Returns null for unknown, revoked,\n * or malformed keys so the OAuth provider can answer with 401 invalid_token.\n */",
  ]],
  ["src/worker/mcp/library.ts", [
    "// Head slice scanned for graph relations (issue #32): markers live in the",
    "// note head, so 700 chars covers the marker window without dragging full",
    "// note bodies through the traversal.",
    "// target_title rides along only to match relations (issue #32) and is",
    "// stripped from the response below.",
    "// Normalized target title → edge type, per visited source note, first-wins.",
    "// Relation (issue #32) when the source note declared an edge toward",
    "// the linked target; links without a matching declaration stay",
    "// unchanged, and each entry is annotated at most once.",
  ]],
  ["src/worker/mcp/oauth.ts", [
    "// Static API keys let small or generic MCP clients authenticate with a",
    "// plain `Authorization: Bearer ink_...` header instead of running the",
    "// full OAuth 2.1 dance. Keys are hashed and revocable.",
    "// This path runs before the API handler, so ensure the schema exists",
    "// (cheap after the first request thanks to the initialization cache).",
    "// The OAuth provider only turns ExternalTokenError into a structured",
    "// response; anything else it rethrows and workerd surfaces as a raw",
    "// \"Error 1101\" page. Map unexpected failures (e.g. a cold-start",
    "// database error) onto the provider's structured server_error.",
  ]],
  ["src/worker/mcp/error-response.ts", [
    "/**\n * Last-resort handler for errors that escape the MCP request path outside the\n * per-tool try/catch (database initialization on a cold isolate, token lookups,\n * transport setup). Rethrowing surfaces to clients as a raw Cloudflare\n * \"Error 1101\" HTML page, so return a parseable 500 instead and keep the\n * details in the logs for `wrangler tail`.\n */",
  ]],
  ["src/worker/mcp/operations.ts", [
    "// The mutation itself failed before committing; remove the pending row",
    "// so the client can retry the same operation_id cleanly.",
    "// The mutation already committed. Keep the pending row so a retry goes",
    "// through the recovery path instead of re-executing and colliding",
    "// (e.g. create_note with the same id).",
  ]],
  ["src/worker/middleware/auth.ts", [
    "// Shortcut-friendly capture/distill/query/lint endpoints authenticate via Bearer ink_ token",
  ]],
  ["src/worker/routes/auth.ts", [
    "// Account-wide cap so a distributed botnet cannot retry one account",
    "// from many IPs forever; cleared on every successful sign-in, so a",
    "// normal user only ever notices it after 30 failed attempts per hour.",
    "// A successful sign-in proves this identity and IP are legitimate:",
    "// clear every throttling key (identity, IP, and account level) so a",
    "// shared IP / NAT is never locked out by a full window of attempts.",
  ]],
  ["src/worker/routes/capture.ts", [
    "// Dedicated shortcut-friendly endpoint: no X-Inkstone-Client header required,",
    "// accepts either session cookie (via loadSession) or Bearer ink_ token.",
    "// Reuse MCP write gate: user must have enabled writes",
    "// If token scopes are present, verify write scope separately in resolveCaptureUserId",
    "// Handle multipart audio upload (e.g., podcast file shared from iPhone)",
    "// base64",
    "// Normalize inputs: Shortcut sends {title, content, url, audio}",
    "// Skip a second capture for a URL that is already saved (CKCZ-17). The",
    "// lookup mirrors the Inbox cron: compare normalized URL keys rather than",
    "// hashing the raw URL, since notes store the URL inside their body.",
    "// Handle base64 audio in JSON (e.g., {\"audio\":\"<base64>\", \"title\":\"...\"})",
    "// PDF handling: arXiv PDFs -> try HTML version via jina, other PDFs try jina with longer timeout",
    "// Audio handling: if url is an audio file, transcribe via Workers AI Whisper",
    "// Server-side fetch via r.jina.ai so shortcut only needs to send URL (for articles/show notes)",
    "// Derive title from first line or url (after jina fetch, first line is often the title)",
    "// Wrap url into content if not already present (template friendly)",
    "// At minimum need write scope to create notes",
    "// verifyMcpApiKey returns scopes granted at key creation time",
  ]],
  ["src/worker/lib/capture-enrich.ts", [
    "/**\n * Shared URL/PDF/audio enrichment used by both the capture route and the\n * Inbox cron backfill (CKCZ-17). Keeping the jina + arXiv fallback rules in\n * one place means a capture made by hand and a capture repaired by the cron\n * end up with the same content.\n */",
    "/** True when a real body was fetched; false when the URL fallback was used. */",
    "// arXiv links usually omit the `.pdf` suffix (`arxiv.org/pdf/2608.25720`),",
    "// so match that path shape as well or the HTML rewrite never runs.",
    "/** r.jina.ai Reader URL for any http(s) URL. */",
    "// Optional jina API key avoids 429 rate limits on Worker egress IPs.",
    "// arXiv's JS-only HTML reader renders as a \"Report GitHub Issue\" panel",
    "// (Content selection saved...) when the article fails to hydrate.",
    "/** Fetch a URL through r.jina.ai. Returns null on any failure. */",
    "/** Fetch an article, retrying broken arXiv HTML through ar5iv. */",
    "/**\n * Enrich a normal article URL. A body shorter than JINA_MIN_BODY_CHARS is\n * treated as a failed capture so callers store the URL rather than a stub.\n */",
    "/**\n * Enrich a PDF URL. arXiv PDFs are rewritten to their HTML version first,\n * then ar5iv, and only then the original PDF is attempted through jina.\n */",
    "// Fallback: try jina on the original PDF URL (may be slow).",
    "/** Transcribe a remote audio URL with Workers AI Whisper. */",
    "// Keep the pre-existing capture behaviour: an unreadable audio URL falls",
    "// through to the normal jina article branch instead of storing a stub.",
    "/** Append the standard source footer unless the body already carries the URL. */",
    "/** Title derivation shared by capture and the Inbox cron. */",
    "/**\n * True when a note body is still just the shared URL (optionally with the\n * source/collection footer capture adds). These are the notes the Inbox cron\n * backfills; an enriched body has many more meaningful lines.\n */",
    "/**\n * URL a captured note points at. Enriched notes carry `> 출처: <url>`; bare\n * URL-only notes are the URL itself. Returns null for ordinary notes that\n * merely mention a link in their prose.\n */",
    "/** Stable key for duplicate detection (ignores hash and trailing slash). */",
  ]],
  ["src/worker/lib/inbox-enrich.ts", [
    "/**\n * CKCZ-17: backfill URL-only captures that landed in `00 Inbox` before the\n * capture route enriched server-side. The cron is deliberately tiny: one\n * small daily batch, a hard daily cap, and no audio fetches (Whisper is left\n * to the manual capture path). Deduplication runs first and costs only D1\n * reads, so a pile of duplicate links is cleaned up without extra jina calls.\n */",
    "/** Notes whose body was replaced with a real jina body. */",
    "/** Duplicate notes moved to the trash. */",
    "/** Candidates whose fetch or write failed. */",
    "/** True when the daily run already happened. */",
    "/**\n * Cron entry. Runs once per UTC day, enriching at most `max` (capped by the\n * daily limit) URL-only notes per account. The manual capture route is not\n * affected by this cap.\n */",
    "// Set the marker even when nothing matched, so a quiet day costs one D1",
    "// read per scheduler tick instead of rescanning every Inbox.",
    "// Group URL-only notes by normalized URL. Inside the Inbox we keep the",
    "// oldest copy and trash the rest before spending any jina calls.",
    "// A richer copy of the same URL already lives elsewhere (usually a note",
    "// moved to 02 Papers / 05 Resources): keep that one, trash this inbox stub.",
    "// Any copy that is no longer a bare URL carries a body (or at least a",
    "// deliberate annotation), so it wins over the Inbox stub.",
    "// Old URL-only captures derived the title from the first 80 URL chars.",
  ]],
  ["src/worker/routes/distill.ts", [
    "// Manual shortcut-friendly endpoint: resolves the same way as /api/capture",
    "// (session cookie or Bearer ink_ token) so the Shortcut can trigger a distill.",
    "/**\n * Cron entry: distill a small, daily-capped batch of captured notes so the\n * free-tier neuron budget isn't exhausted by expensive generation calls.\n * Only processes once per UTC day; the manual route is uncapped.\n */",
    "// Per-user daily AI budget: an over-budget member is skipped here so their",
    "// rows never starve the shared neuron pool; other users still distill.",
    "// Refresh targets already-distilled notes that have not been refreshed yet.",
    "// Returns a human-readable reason when a note must NOT be distilled, else null.",
    "// Deprecated notes preserve their replacement history (issue #31): the body",
    "// must never be rewritten by distill or refresh, so this gate runs before",
    "// the distilled/refresh checks. Parsed, not `.includes()`, so a note merely",
    "// documenting the marker inside a code fence is not mistaken for deprecated.",
    "// YouTube page dumps are ~90% sidebar/comments/shopping boilerplate.",
    "// Clean before distill so unrelated videos and products don't leak in.",
    "// Reserve one AI call from this user's daily budget before hitting the",
    "// shared Workers AI pool; over-budget users skip without failing others.",
    "// YouTube notes: swap the multi-KB page dump for a compact stub so the",
    "// note stays attributable without keeping sidebar/comments/shopping junk.",
    "// First distill only — refresh targets already carry a trimmed (or stub) body.",
    "/**\n * Returns the exact text of an existing distilled `## Wiki` block — from the\n * heading through the `---` separator that precedes the raw capture. Used with\n * the `replace` operation instead of `replace_section`, which only truncates at\n * the next same-level heading (`## 핵심 요점`) and would leave stale distill\n * bodies behind. Returns undefined when no such block exists.\n */",
    "// YouTube/Google bot-wall pages captured instead of the video.",
    "// Shadow-only folder suggestion (Phase 1): records app_meta, never moves anything.",
    "/**\n * Builds the `## Wiki` block written above the distilled markdown: the status\n * marker, then the default trust marker. Distill output is an LLM summary, so\n * it is always `unverified` — trust only rises when a human or a script edits\n * the marker later. A refresh rewrites the note body, which invalidates any\n * previous review, so the block (and its trust level) is rebuilt from scratch.\n */",
  ]],
  ["src/worker/routes/lint.test.ts", [
    "// Marker at the very start: everything after it counts.",
    "// instr() is 1-based: pos 11 skips 10 chars plus the marker.",
    "// Minimal D1 stand-in: scanTrust runs one head-slice SELECT and reads the rows.",
    "// Minimal D1 stand-in for the report scans: the title scan and the candidate",
    "// scan (recognisable by its substr/instr prefilter) are answered from two",
    "// canned row lists. Shared by the deprecated and edge scan tests.",
  ]],
  ["tests/mcp-deprecated-hint.test.ts", [
    "// The hint tests only need loadMcpNote's row (read via first()); the link",
    "// queries behind get_note_context can return empty pages.",
  ]],
  ["tests/mcp-epistemic-edges.test.ts", [
    "// get_note_context only needs loadMcpNote's row plus the two link pages; a",
    "// single stub statement serves both link queries (same minimal shape as the",
    "// deprecated-hint tests).",
    "// The links query has no ORDER BY, so edge order follows the query plan;",
    "// assertions sort by source+target to stay order-independent.",
  ]],
  ["src/worker/routes/lint.ts", [
    "// Markers live in the note head (see wiki-markers.ts), so a short head slice is",
    "// all the trust scan ever reads — giant notes are never pulled in full.",
    "/** One deprecated note whose `superseded_by` points somewhere problematic. */",
    "/** Raw `superseded_by` target title as written in the marker. */",
    "/** A replacement cycle, e.g. A → B → A; `nodes` are the titles in the loop. */",
    "/** A multi-hop replacement chain, e.g. A → B → C; the last node is current. */",
    "/** One `> edge:` relation whose target title matches no note (issue #32). */",
    "// SQL-driven health check for the wiki (no LLM calls). The manual route and",
    "// the daily cron both compute the same report; saving it as a note is opt-in.",
    "// Report notes are derived snapshots of the same gaps, so orphan and",
    "// unresolved counts skip them; including them would count yesterday's",
    "// findings again and make the backlog look like it is growing.",
    "// Upper bound on deprecated notes analysed per lint run. A curated wiki keeps",
    "// a handful; the cap just stops one pathological account from turning the",
    "// report (and the cycle walk) into an unbounded job. `total` counts only the",
    "// scanned rows, so beyond it the number reads low — same bounded-scan",
    "// compromise the trust sample makes.",
    "// Same bounded-scan compromise as the deprecated scan, for `> edge:` relations.",
    "// Broken edge targets are a sample: the count line stays honest, the list stops.",
    "/** `normalizeLinkKey` of the superseded_by target; null when none/parseable-failed. */",
    "/** Raw target title as written, for report display. */",
    "/**\n * Deprecation-chain audit for the lint report (issue #31): counts\n * `> status: deprecated` notes and checks every `> superseded_by` target with\n * plain SQL + the shared wiki-markers parser — no LLM. Finds broken targets\n * (no note carries that title), self-replacements, cycles (A → B → A) and\n * multi-hop chains (A → B → C, reported from the chain head with the final\n * note as the current-node hint). The SQL `instr` prefilter keeps the common\n * zero-deprecated wiki at one cheap title scan; the parser still confirms each\n * row so fenced marker examples never count.\n */",
    "// Every note becomes a potential chain node keyed by its normalized title;",
    "// deprecated candidates are overlaid with their superseded_by edge below.",
    "/**\n * Epistemic-edge audit for the lint report (issue #32): counts the `> edge:`\n * relations the wiki declares and lists targets no note carries. Plain SQL +\n * the shared parser — no LLM. The `instr` prefilter keeps a wiki without\n * edges at one cheap head scan; totals beyond the scan cap read low, the\n * broken list is a bounded sample, mirroring the deprecated scan.\n */",
    "/**\n * Walks the superseded_by graph of confirmed deprecated notes. Cycle walks run\n * from every node and are deduplicated by their node set; chain walks start\n * only at chain heads (nodes nobody points at) so A → B → C is reported once,\n * from A, not again as B → C. Chains are flagged from two hops up and end at\n * the first note that is either current (not deprecated) or has no further\n * target — that last node is the \"final current note\" hint.\n */",
    "/**\n * Trust/freshness aggregation for the lint report (issue #30). Reads only a\n * short head slice per note and classifies it with the shared wiki-markers\n * parser — still SQL-only, no LLM. Notes without any marker count as\n * `unverified`, and the lint report notes themselves are excluded so the\n * report never out-ranks the wiki it describes. Stale verifications\n * (`verified_at` older than the note's last edit day) are listed as a bounded\n * sample with a full count.\n */",
    "// Manual health-check endpoint: same authentication as /api/capture.",
    "/**\n * Cron entry: produce a daily lint report note per account (One account — One\n * note per UTC day). Cheap to run (SQL only), so it piggybacks on the hourly\n * scheduler but self-caps to once a day via app_meta.\n */",
    "// CKCZ-49: a title containing `|` or a newline cannot survive the wikilink",
    "// parser, so linking it would create an unresolved link and a broken list",
    "// line. Only titles that round-trip become links; the rest are flattened.",
    "// These targets are unresolved by definition, so they stay plain text.",
    "// Broken targets have no note behind them, so they stay plain text like",
    "// the unresolved-link backlog above.",
    "// Broken edge targets have no note behind them, so they stay plain text",
    "// like the unresolved-link backlog above.",
    "// Lint reports are daily snapshots, so they live in their own top-level folder",
    "// instead of piling up next to fresh captures in `00 Inbox`. Reuse the folder",
    "// when it already exists; create it on first save through the same find-or-create",
    "// path MCP folder writes use (case-insensitive name, position after siblings).",
    "/**\n * CKCZ-31: length of the raw-capture body after the `Markdown Content:`\n * marker, computed from SQL `length()`/`instr()` so lint never pulls full\n * note contents (giant table notes included) just to measure them. Off by\n * surrounding whitespace vs the old trimmed measure — display-only.\n */",
  ]],
  ["tests/lint-logs-folder.test.ts", [
    "// Positioned after the existing top-level siblings (00 Inbox 0, 02 Papers 1000).",
    "// No report landed in 00 Inbox.",
    "// Second run on the same UTC day is capped and creates no duplicate.",
  ]],
  ["src/worker/routes/mcp-settings.ts", [
    "// Kick off the first batch immediately; the rest is drained by the cron.",
  ]],
  ["src/worker/routes/push.test.ts", [
    "/** Real P-256 points — raw fill bytes are not valid curve points. */",
  ]],
  ["src/worker/routes/push.ts", [
    "/** Public key for PushManager.subscribe(); safe to expose to signed-in users. */",
    "/**\n * Sends a payload to every subscription owned by one user. Best-effort: per\n * subscription errors are counted, expired endpoints (404/410 Gone) delete\n * their row, and the whole call never throws.\n */",
    "/**\n * CKCZ-28: per-user vocab/quiz push schedule. Member-isolated (keyed by the\n * caller's user id), default off; send times are `HH:MM` in KST.\n */",
    "/** Test-send: delivers a sample notification to the caller's own devices only. */",
    "/** CKCZ-29: per-member trigger switches (distill / lint / workout). */",
    "/**\n * CKCZ-29 trigger payloads. Call best-effort only — a push must never fail the\n * work it reports on.\n *\n * Distill runs in batches per member per cron tick, so one notification covers\n * the batch and deep-links to the last note it processed.\n */",
    "/** Daily wiki lint report created — deep-links straight to the report note. */",
  ]],
  ["src/worker/routes/query.ts", [
    "// top-N per index for the RRF merge",
    "// Korean/English words that carry no retrieval signal. Both the lexical and",
    "// semantic searches AND their terms together, so a bare question word like",
    "// \"뭐고\" in \"CUPED가 뭐고 언제 쓰나\" would otherwise sink real keywords.",
    "// Strip a trailing Hangul particle/suffix from latin tokens (\"adjustment이\" -> \"adjustment\").",
    "// Manual shortcut-friendly endpoint: same authentication as /api/capture and",
    "// /api/distill (session cookie or Bearer ink_ token). Retrieves wiki notes,",
    "// then lets Workers AI synthesize an answer grounded only in those notes,",
    "// citing each one inline as [[노트 제목]] wikilinks.",
    "// Retrieve: merge lexical (FTS/LIKE) and AI semantic candidates by RRF so a",
    "// note ranking well in both indexes surfaces above single-index hits.",
    "// Load the source bodies so the model grounds itself in real note content.",
    "// Per-user daily AI budget: over-budget members get a 429 instead of",
    "// burning the shared neuron pool; retrieval above already ran without AI.",
  ]],
  ["src/worker/routes/sync.ts", [
    "// CKCZ-26 counted every poll with an app_meta UPSERT per user per day; that",
    "// per-poll D1 write is gone, so polling this endpoint now costs reads only.",
    "// A non-empty `after` key always means the caller is mid-way through a",
    "// full snapshot page chain; keep serving snapshot pages regardless of",
    "// `since`, so following the returned nextKey can never silently drop",
    "// remaining pages.",
    "// Never move the client's cursor backwards, even if it reported a",
    "// seq ahead of the server (e.g. data was trimmed).",
  ]],
  ["tests/fts-drain-burst.test.ts", [
    "// A save arrives during this drain and re-arms the window.",
  ]],
  ["tests/fts-index-skip.test.ts", [
    "/** Minimal D1 stand-in: records the statements the builder prepares. */",
    "/** Body longer than the indexed window, with the edit placed past it. */",
  ]],
  ["tests/mcp-semantic-search.test.ts", [
    "/**\n * D1 stand-in: answers each statement from the first matching route, records\n * every call, and counts the rows the code actually pulled out of it.\n */",
    "// enabled flag (1) + version probe (1) + vectors (3) + hydration (3).",
    "// The same call against the old query was enabled (1) + one joined row per",
    "// candidate (3 embeddings + 3 notes).",
    "// Second search in the same isolate: same fake database, no new vector read.",
    "// enabled flag (1) + version probe (1) + hydration (3), no vector rows.",
    "// The account indexes one more note; only that row comes back.",
  ]],
  ["tests/search-folder-lexical.test.ts", [
    "/**\n * Regression tests for MCP `search_notes` with `folder` + `mode: \"lexical\"`.\n *\n * The lexical path builds an FTS5 MATCH query whose folder qualifier becomes an\n * `EXISTS` subquery on `folders`; these tests pin the exact SQL behavior against\n * a real SQLite engine behind a D1-shaped shim so a bind/placeholder mismatch\n * or bad clause ordering cannot silently return.\n */",
    "// D1 rejects `undefined` binds; mirror the values the real path may pass.",
    "/** Folder names to create (first one gets the IELTS note). */",
    "/** Queue more notes than the FTS merge window, forcing the LIKE fallback. */",
    "/** A second user sharing a folder that shares the first folder's name. */",
    "// The folder qualifier matches by name across every folder the caller can",
    "// read (own + shared), the same set listMcpFolders exposes.",
  ]],
  ["vite.config.ts", [
    "// Keep optional preview renderers and their language modules behind dynamic-import boundaries.",
  ]],
  ["src/worker/lib/clef-folder-classifier.ts", [
    "/**\n * Workers AI Clef decision-model adapter for shadow folder routing: builds the\n * single `choice` question (`folder`) from folder labels, calls\n * `@cf/cloudflare/clef-2` or `@cf/cloudflare/clef-flash`, and maps the typed\n * answer (chosen option + per-option probabilities) back to folder labels.\n * Pure request/response helpers plus one guarded `env.AI.run` wrapper; never\n * throws, so callers can fall back to the TF-IDF classifier on any failure.\n */",
    "/** Workers AI model ID passed to `env.AI.run`. */",
    "/** Payload `model` selector required by the model's input schema. */",
    "/** Model IDs, selector strings and Workers AI rates (2026-12 pricing page). */",
    "/** Workers Free daily allocation shared with every other Workers AI call. */",
    "/** Question id used for the folder choice in every Clef request. */",
    "/** Criteria descriptions that mirror the label set used by the TF-IDF export. */",
    "/** Top-level folders used when no trained router-l1 artifact supplies labels. */",
    "/** 07 Body sub-folders used when no trained body-l2 artifact supplies labels. */",
    "/** Parses the CLEF_MODEL env switch; empty, \"off\" or unknown values return null. */",
    "/**\n * Maps folder labels to simple option ids (`f0`, `f1`, ...) for a choice\n * question; each criteria value carries the folder name plus its description.\n * Returns null when fewer than 2 or more than 255 unique labels are given.\n */",
    "/** Builds the exact payload passed to `env.AI.run` for one Clef call. */",
    "/**\n * Parses a Clef `choice` answer into the classifier's prediction shape:\n * `confidence` is the chosen option's probability (falling back to the\n * response's own `confidence` statistic when that probability is missing),\n * `top3` is the probability distribution sorted descending, and `inputTokens`\n * comes from `usage.input_tokens` when present.\n */",
    "/** Runs one Clef folder choice question; returns null on any failure or invalid answer. */",
    "/**\n * Heuristic token count for a Clef request: Hangul assumes ~1.5 chars per\n * token, ASCII/JSON ~4 chars per token. The API's `usage.input_tokens` is\n * recorded on each suggestion to replace this estimate with measured counts.\n */",
    "/**\n * Estimates one Clef classification's input tokens, neurons and notes per day\n * under the Workers Free 10,000-neuron allowance from the real request JSON\n * (truncated state plus the full folder question and criteria).\n */",
  ]],
  ["src/worker/lib/folder-classifier.ts", [
    "/**\n * Decision model Phase 1: TF-IDF + softmax logistic-regression folder routing,\n * shadow only. A suggestion is recorded per note in `app_meta`; nothing is ever\n * moved. Without a trained model artifact the module is a no-op and the AI\n * budget is untouched, unless `CLEF_MODEL` opts into the Workers AI Clef\n * decision model (`@cf/cloudflare/clef-2` or `@cf/cloudflare/clef-flash`),\n * which falls back to the TF-IDF classifier when a call fails or the quota is\n * exhausted. A deployment opts in to TF-IDF by uploading an artifact produced\n * by `scripts/decision-model-train.mjs`.\n */",
    "/** Top-level label that triggers the second-level body-folder prediction. */",
    "/**\n * Compact model artifact JSON, produced by `scripts/decision-model-train.mjs`\n * and stored under {@link classifierModelKey} in `app_meta`. Weights, idf and\n * confidence are rounded to 4 decimals to keep the artifact small.\n */",
    "/** Calibrated confidence at or above which the suggestion would auto-move. */",
    "/** One weight row per label, aligned with `vocab`. */",
    "/** Token unigrams + Korean char n-grams (2-4), identical to the training script. */",
    "/** Compress note content into the same classification state the exporter trained on. */",
    "/** Vocab lookup per parsed model, reused across notes within one isolate. */",
    "/** L2-normalized sublinear TF-IDF row over the model's vocab; unseen features dropped. */",
    "/** Softmax LogReg inference with temperature-scaled calibrated probabilities. */",
    "/** Rejects artifacts for another account or task so models never cross users. */",
    "/**\n * Shadow prediction for one note: router-l1 first, then body-l2 when the router\n * says 07 Body. With `CLEF_MODEL` set the Clef decision model answers first and\n * the TF-IDF artifact answers when Clef fails; otherwise only TF-IDF runs. The\n * suggestion goes to `app_meta` as `suggested-folder:<noteId>` and nothing else\n * happens — no folder move. Never throws: callers run this via `waitUntil` and a\n * failure must not fail the capture or distill that produced the note.\n */",
  ]],
  ["src/worker/lib/folder-classifier.test.ts", [
    "// Minimal in-memory D1Database stub: only the app_meta access used by the",
    "// classifier (getMeta model reads plus the setMeta suggestion write).",
    "// unigram + 2-gram share the key",
    "// no 1-char n-grams",
  ]],
  ["scripts/decision-model-train.mjs", [
    "// Local-only trainer for the decision model Phase 1 shadow artifacts.",
    "// Reads the per-account JSONL exported by decision-model-export.mjs and builds",
    "// the compact FolderClassifierModel artifact consumed by",
    "// src/worker/lib/folder-classifier.ts: TF-IDF (token unigrams + Korean char",
    "// n-grams 2-4) + softmax logistic regression (AdaGrad, L2) + temperature",
    "// scaling fitted on pooled out-of-fold logits from a stratified 2-fold split.",
    "//",
    "// Reports 5-fold CV accuracy, macro-F1, 10-bin ECE (raw vs calibrated),",
    "// threshold coverage/auto-accuracy, and the artifact size in KB.",
    "//",
    "// Safe by default: nothing is written (and nothing is ever uploaded) without",
    "// --out. --emit-sql additionally writes a ready-to-run local .sql for a",
    "// deliberate manual install into production D1 via wrangler.",
    "//",
    "// Usage:",
    "//   node scripts/decision-model-train.mjs --task router-l1                    # dry-run report",
    "//   node scripts/decision-model-train.mjs --task body-l2 --out /tmp/m.json    # + writes artifact",
    "//   flags: [--user-id <id>] [--input file.jsonl] [--max-features 4000]",
    "//          [--min-df 2] [--threshold 0.8] [--folds 5] [--seed 42] [--dry-run] [--emit-sql]",
    "/** Token unigrams + char n-grams (2-4) per whitespace token, matching the worker inference. */",
    "/** Vectorizer fitted on the given rows only; sublinear TF, smooth IDF, L2 rows. */",
    "/** Stratified 75/25 inner split for per-fold temperature calibration (CV only). */",
    "/** Softmax logistic regression on TF-IDF; full-batch AdaGrad, L2 regularized. */",
    "/** Grid-search T minimizing NLL of softmax(logits / T) against true labels. */",
    "/** 5-fold CV with per-fold inner temperature, mirroring decision-model-tfidf-bench.mjs. */",
    "/**\n * Final artifact: full-data vectorizer + full-data LogReg weights, with T\n * fitted on pooled out-of-fold logits from a stratified 2-fold split so the\n * stored temperature is not fitted on the weights' own training logits.\n */",
  ]],
])
const found = new Map()
const failures = []
const roots = ['src', 'scripts', 'tests']
const files = [
  ...roots.filter((root) => fs.existsSync(root)).flatMap((root) => [...walk(path.resolve(root))]),
  ...['vite.config.ts', 'vitest.config.ts', 'index.html', 'wrangler.toml'].map((file) => path.resolve(file)),
]

for (const file of files) {
  const extension = path.extname(file).toLowerCase()
  const text = fs.readFileSync(file, 'utf8')
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(extension)) scanScript(file, text)
  else if (extension === '.css') scanCss(file, text)
  else if (extension === '.html' && /<!--[\s\S]*?-->/.test(text)) failures.push(`${relative(file)} contains an HTML comment`)
  else if (extension === '.toml' && /^[ \t]*#/m.test(text)) failures.push(`${relative(file)} contains a TOML comment`)
}

let approvedCount = 0
for (const [file, comments] of allowed) {
  approvedCount += comments.length
  const seen = found.get(file)
  for (const comment of comments) {
    if (!seen?.has(comment)) {
      failures.push(`${file} no longer contains an approved comment; remove it from the allowlist: ${preview(comment)}`)
    }
  }
}

if (failures.length) {
  console.error(`comment policy check failed (${failures.length}):`)
  failures.forEach((failure) => console.error(`  ${failure}`))
  process.exit(1)
}

console.log(`comment policy check passed: ${approvedCount} approved English architecture notes across ${allowed.size} files and no other code comments`)

function scanScript(file, text) {
  const scriptKind = file.endsWith('.tsx') || file.endsWith('.jsx')
    ? ts.ScriptKind.TSX
    : file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind)
  const literalRanges = []
  collectLiterals(source)
  literalRanges.sort((left, right) => left.start - right.start)

  const comments = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g
  for (const match of text.matchAll(comments)) {
    if (!insideLiteral(match.index)) check(file, match[0])
  }

  function collectLiterals(node) {
    if (
      ts.isRegularExpressionLiteral(node) ||
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) literalRanges.push({ start: node.getStart(source), end: node.getEnd() })
    ts.forEachChild(node, collectLiterals)
  }

  function insideLiteral(index) {
    return literalRanges.some((range) => index >= range.start && index < range.end)
  }
}

function scanCss(file, text) {
  for (const match of text.matchAll(/\/\*[\s\S]*?\*\//g)) check(file, match[0])
}

function check(file, comment) {
  if (DIRECTIVE.test(comment)) return
  const name = relative(file)
  if (!allowed.get(name)?.includes(comment)) {
    failures.push(`${name} contains an unapproved code comment: ${preview(comment)}`)
    return
  }
  const seen = found.get(name) ?? new Set()
  seen.add(comment)
  found.set(name, seen)
}

function preview(comment) {
  const flat = comment.replace(/\s+/g, ' ').trim()
  return flat.length > 96 ? `${flat.slice(0, 96)}...` : flat
}

function relative(file) {
  return path.relative(process.cwd(), file).replaceAll('\\', '/')
}

function* walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) yield* walk(target)
    else yield target
  }
}
