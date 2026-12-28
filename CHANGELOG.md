# Changelog

## TBD

- Added repeatable `--add-dir <path>` (forwarded natively to `antigravity`, `claude`, `codex`, and `gemini`; `add_dirs` in Python SDK), `--isolated` ephemeral isolated profiles for `antigravity`, `claude`, and `codex` (`isolated` in Python SDK), hardened Antigravity one-shot `--allow read-only` with a minimal allowlisted overlay home, root-scoped read permissions, and a `PreToolUse` realpath-containment guard, and bumped `Dockerfile` `AGY_VERSION` to `1.6.4` (#45).
- Fixed Claude Code runs with `--allow read-only`, including the default `reviewer` and `explorer` roles, being able to write files and run shell commands when the user's settings allow it, for example with `permissions.defaultMode` set to `auto` (#44).
- Fixed `--tmux --allow read-only` runs with Claude Code stopping at the start because Claude Code read the prompt as a tool name (#44).
- Expanded normalized `--reasoning-effort` / `--effort` levels across the CLI, config, and Python SDK from `low|medium|high|xhigh` to `none|minimal|low|medium|high|xhigh|max|ultra`: forwards natively to Antigravity, Claude, Codex, OpenCode (v1 `--variant` and v2 `#variant`), and Sakana Code without silent downgrades; maps `none` to `--thinking off` for Pi; encodes parameterized Cursor models with `[effort=<level>]` while preserving legacy variant mappings, `-max`/`-ultra` model names, and explicit inline `[...,effort=...]` parameters; prefers exact model pricing over stripped fallbacks during usage lookups; warns when `acp` ignores reasoning effort; and updates stale Antigravity/OpenCode v2 reasoning-effort docs (#42, supersedes #27).
- Fixed OpenCode usage and `--print-command --json` identity reporting to derive `provider` and `model` from the configured `provider/model[#variant]` spec instead of hardcoding `openai`, preserving nested model IDs such as `openrouter/anthropic/...` (#37, #41).
- Hardened OpenCode version detection to fail closed with an actionable `HEADLESS_OPENCODE_VERSION=1|2` error when an installed binary fails, times out (5s), or prints unparseable `--version` output, and exposed `opencodeVersion` in `--print-command --json` (#37, #41).
- Updated ephemeral one-shot OpenCode runs to pass `--archived` (on OpenCode `>= 2.2.6`, keeping one-shot runs out of the session list) and `--title headless` (skipping the extra title-generation LLM call) while leaving named and resumed `--session` runs unchanged (#37, #41).
- Hardened OpenCode v2 `--allow read-only` to set matching `tool.use` `policies` alongside default-deny `permissions` in `OPENCODE_CONFIG_CONTENT`, blocking per-agent permission overrides, subagents, saved approvals, and unlisted tools (#37, #41).
- Fixed `headless acp --model` being ignored while usage still reported the requested model: the model is now set through the agent's ACP `model` session config option, failing closed before the prompt when the agent cannot switch to it, and warning when ignored in `--tmux` mode; documented running GitHub Copilot CLI through `--acp-command "copilot --acp --stdio"` (#43).
- Thanks to @anantgar for proposing `max` reasoning effort and parameterized Cursor effort support (#27).
- Thanks to @ohpauleez for testing v0.8.0 and reporting these OpenCode v2 edge cases (#37).
- Thanks to @weiwenlan for fixing ACP `--model` selection via session config options (#43).
- Thanks to @ukirose for hardening Claude Code `--allow read-only` and fixing interactive tmux prompt parsing (#44).

## 0.8.0 - 2026-12-15

- Added Sakana Code (`sakana`) harness support: runs one-shot tasks via `sakana --model fugu-max [--effort <level>] [--yolo | --permission-mode read-only --deny-network] exec --json -` (prompt via stdin), parses its Codex-aligned JSONL output/errors/session IDs/usage under provider `sakana`, strips Sakana pragmas outside Markdown code fences, supports `SAKANA_CLI_BIN`/`SAKANA_BIN`/`SAKANA_MODEL`/`SAKANA_BASE_URL`/`SAKANA_REASONING_EFFORT`/`SAKANA_HOME`, tracks workspace transcripts under `<work-dir>/.sakana/sessions/<id>.jsonl` (excluding `.events.jsonl` sidecars) with tool-call and `terminal_failed` activity detection for `--tmux --wait`, forwards missing `SAKANA_*` env vars into pre-existing tmux servers via a private ephemeral loader, rejects one-shot `--session` until `sakana exec` supports resume, installs pinned `sakana` 0.2.1 in the Docker image, and adds `"sakana"` to the Python SDK `Agent` literal (#40).
- Added OpenCode v2 support alongside OpenCode v1: auto-detects the installed `opencode` major version (including Windows `.cmd`/`.bat` shims, overrideable via `HEADLESS_OPENCODE_VERSION=1|2`), maps reasoning effort to `provider/model#variant`, runs with `--standalone` (preventing sandboxed runs from attaching to a host daemon) and `--auto` or default-deny read-only `permissions` rules, keeps `--tmux --wait` interactive via root TUI pinned `ses_` sessions, ignores non-fatal v2 `retry` events while formatting typed v2 errors, strips `#variant` during usage pricing lookups, and reads both v2 (`session_v2`, `session_message`, `session_part`) and legacy v1 SQLite tables across `OPENCODE_DB`, `OPENCODE_DATA_HOME`, and `XDG_DATA_HOME` including normalized Windows paths (#37, #39).
- Added `--exec-wrapper <cmd>` and `HEADLESS_EXEC_WRAPPER` to wrap local agent execution in containment tools such as `bwrap`, `firejail`, or custom scripts across one-shot runs, `--tmux`, `run message`, `cron add`, and the Python SDK (`exec_wrapper`), failing closed when combined with `--docker` or `--modal` (#37, #38).
- Unified agent binary resolution and added missing per-agent overrides for Codex (`CODEX_CLI_BIN`/`CODEX_BIN`), Gemini (`GEMINI_CLI_BIN`/`GEMINI_BIN`), and OpenCode (`OPENCODE_CLI_BIN`/`OPENCODE_BIN`) (#37, #38).
- Updated Antigravity (`agy`) harness to emit `--output-format stream-json` in one-shot mode, parse `stream-json` output/session IDs/Gemini 4 usage, forward `--effort` directly, enforce plan mode alongside sandbox for `--allow read-only`, and detect Antigravity OAuth token files in `--check`.
- Fixed `tmux set-buffer` calls in `--tmux` and `send` to terminate options with `--` so prompts starting with `-` are not parsed as tmux flags (#40).
- Fixed first-attempt `--timeout` accounting so millisecond ticks during setup cannot shorten the initial attempt's reported timeout (#39).
- Fixed Claude OAuth detection in `--check` to require `oauthAccount` in `.claude.json` before reporting OAuth auth.
- Fixed Windows node-lock owner identity probing to use `[System.Diagnostics.Process]::GetProcessById` instead of cold-starting WMI/CIM, avoiding slow runner timeouts (#38).
- Thanks to @ohpauleez for proposing and validating local execution-wrapper and OpenCode v2 support (#37).

## 0.7.0 - 2026-12-09

- Added a subscription-first billing policy for noninteractive Claude and Codex runs with `--billing auto|subscription|api`, `HEADLESS_BILLING`, and `billing` under `[agents.claude]`/`[agents.codex]`. The default `auto` uses an available subscription and switches once to paid authentication (OpenAI API for Codex, Amazon Bedrock for Claude) after a native subscription limit; `subscription` never switches and rejects Claude settings that select a paid backend or an `apiKeyHelper`. The fallback resumes the native session with its workspace, permissions, and deadline in local, Docker, and Modal runs, and exits with status 78 when it cannot resume safely or has no backup credentials (#31).
- Added per-attempt billing to `--usage` as `billing.attempts`, with each attempt's route, transition reason, and usage and cost provenance, including Bedrock usage and pricing (#31).
- Added `--allow none` for local ephemeral one-shot Claude (`>= 2.1.299`) and Codex runs: the agent only answers the prompt, with tools off, session persistence off, auto-memory off, and user config, MCP servers, hooks, skills and plugins skipped. Claude prompts go in on stdin with `@path` file mentions off, so prompt text cannot become an option or pull in files. Other agents, `--tmux`, `--docker`, `--modal`, `--session`, `--show-config`, `send`, `--role`/`--run`, `run` commands and Codex `--profile` are rejected instead of running with tools. The Python SDK `AllowMode` accepts `"none"` (#35).
- Added `--output-schema <path>` for local one-shot Claude and Codex runs (and Python SDK `output_schema`), so the final message is JSON that follows the given JSON Schema file of up to 100 KiB (for Claude, its validated structured output, failing closed on structured-output retry errors) (#35).
- Added automatic bounded retries for native Codex model-capacity failures in local, Docker, and Modal runs, preserving sessions, billing policy, cancellation, deadlines, and per-attempt usage. Set `HEADLESS_CAPACITY_RETRIES=0` to disable (#33, #34).
- Added `--no-fast` to turn off a Fast mode that the Codex or Claude configuration enables.
- Changed the Fast-mode default for Codex and Claude: without `--fast` or `--no-fast`, Headless now leaves the backend's own or profile setting alone instead of forcing standard mode. Stored run nodes that recorded the old implicit standard mode are treated the same way.
- Changed pricing lookups to a five-second, 8 MiB models.dev fetch that is cached for 24 hours and falls back to stale pricing during an outage. Set `HEADLESS_MODELS_DEV_CACHE` to move or disable the cache.
- Fixed run coordination to recover stale run and node locks after owner crashes, retain async ownership for the full detached process tree, and handle Windows process probing and state replacement safely (#28).
- Fixed Pi runs to accept successful empty completions, keep the final answer after threshold compaction, and return a small final answer when the terminal history exceeds the capture limit (#32).
- Fixed usage accounting to sum OpenCode usage across completed steps (#30) and Pi usage and native cost across assistant turns.
- Fixed Cursor API keys being passed in child process arguments, where other local processes could read them.
- Fixed `--tmux --delete` to kill the session after a claim timeout, a partial launch, a stuck tmux server, or `SIGTERM`.

## 0.6.1 - 2026-08-12

- Fixed Modal runs to use the immutable, verified v0.6.0 runtime image digest instead of a stale cached `latest` tag.

## 0.6.0 - 2026-08-12

- Added Codex profile selection with `--profile`, including local, cron, tmux, named-session, Docker, and Modal execution while preserving explicit Headless model overrides.
- Added remote Codex profile and model-catalog seeding plus automatic `SAKANA_API_KEY` forwarding for Fugu runs in Docker and Modal.
- Hardened durable Docker profile refreshes with private host-owned profile directories, bounded regular-file reads, symlink-safe atomic replacement, and stale provider-config cleanup.
- Added an explicit Fast-mode opt-in for Codex and Claude: `--fast` in the CLI and `fast=False` sync/async Python SDK arguments. Standard mode is explicitly enforced by default, including scheduled, Docker, Modal, and newly launched tmux runs; existing tmux sessions reject Fast changes they cannot apply.
- Fixed Antigravity one-shot runs to forward Headless's effective local, Docker, or Modal command timeout to `agy --print-timeout`, so long reasoning runs are not cut off by Agy's independent five-minute default.
- Updated the bundled Docker image to Antigravity CLI 1.1.8, using the official release assets and published SHA-256 digests for Linux AMD64 and ARM64.
- Thanks to Anant Garg (@anantgar) for contributing Antigravity timeout forwarding and the Docker image update.

## 0.5.0 - 2026-07-27

- Added multi-architecture GHCR image publishing for Linux AMD64 and ARM64 releases, with guarded manual recovery, immutable release and commit tags, serialized `latest` promotion, provenance, and SBOM attestations (#23).
- Thanks to Anant Garg (@anantgar) for contributing multi-architecture Docker image publishing.
- Added a typed Python SDK with synchronous and asynchronous clients, structured streaming, CLI namespace coverage, subprocess cancellation and process-tree cleanup, and a raw invocation escape hatch (#22).
- Added a versioned JSON/NDJSON SDK protocol for stable machine-readable CLI results, errors, traces, capability discovery, and structured session, run, cron, config, and diagnostic output (#22).
- Added Python 3.10 and 3.14 CI coverage plus guarded PyPI trusted publishing for the `headless-cli` package (#22).
- Fixed structured SDK errors to preserve actionable public messages without exposing forwarded environment values, filesystem paths, malformed configuration contents, or external command stderr (#22).
- Fixed SDK NDJSON streaming to honor output backpressure across local and Modal execution, including bounded Modal chunks, cancellable drain waits, timeout termination, and Antigravity descendant cleanup (#22).
- Fixed Python SDK protocol validation to reject boolean and floating-point versions in envelopes and sync/async capability negotiation (#22).
- Updated the transitive `protobufjs` dependency to its patched 7.6.5 release (#22).
- Added durable Docker sessions with `--docker --session <name>`, persisting each native agent home under `~/.headless/docker-sessions` for multi-turn conversations while keeping the default Docker mode ephemeral (#21).
- Thanks to Anant Garg (@anantgar) for contributing durable Docker sessions.
- Changed Docker auth seeding for Antigravity to mount only credential and settings files instead of copying its conversation and brain history into each container (#20).
- Thanks to Anant Garg (@anantgar) for contributing safer Antigravity Docker credential seeding.
- Added combined `--json --usage` output for one-shot runs: Headless streams the native trace unchanged, appends normalized usage after the native process exits, and does not require an extractable final assistant message (#18).
- Clarified accounting provenance with `usageStatus` and `costBasis`: missing usage stays unknown instead of becoming a priced zero, and native-reported costs are distinguished from API list-price estimates calculated from token counts and `models.dev` pricing (#18).
- Fixed local Antigravity `--usage` output to collect input, cache-read, cache-write, and output tokens from the documented status-line payload and price known models with API-equivalent models.dev rates, without modifying the user's Antigravity settings (#19).
- Thanks to Anant Garg (@anantgar) for contributing combined JSON traces with usage accounting.

## 0.4.0 - 2026-06-18

- Added Antigravity CLI (`agy`) harness support for one-shot prompts, model selection, read-only sandbox mode, native session aliases, tmux launches, `--tmux --wait`, transcript final-message extraction, setup checks, Docker packaging, and README/config documentation.
- Added README documentation for using `--tmux --wait --delete` as a native TUI completion path, including prompts that use TUI commands such as `\goal`.
- Changed Claude model overrides to normalize versioned `opus`, `sonnet`, and `haiku` shorthand such as `opus-4.8` or `sonnet-4.5` to Claude Code model IDs before execution.
- Changed Claude model normalization to also cover `fable` shorthand, mapping `fable-5` to `claude-fable-5`, including major-only versions without a minor component.
- Changed `--tmux --wait` to identify each run's native transcript without injecting a marker into the executed prompt, using a per-harness strategy: Claude and Gemini pin `--session-id`, Cursor mints and resumes a session id, OpenCode tags the session with a unique title, Pi isolates the run in its own `--session-dir`, and Codex claims the brand-new transcript under a per-(agent, working-directory) launch lock. This keeps transcript identification correct even when multiple headless runs execute concurrently, including in the same working directory. Set `HEADLESS_TMUX_WAIT_FORCE_MARKER=1` to restore the legacy prompt-marker behavior.
- Fixed Antigravity final-message extraction so JSON-shaped plain text answers are preserved instead of being mistaken for structured trace output.

## 0.3.2 - 2026-05-15

- Added `headless cron` for scheduled detached agent invocations, including interval and five-field cron schedules, per-user daemon control, private job/execution state, list/view observability, pause/resume/kill/remove lifecycle commands, collapsed pending ticks for long-running jobs, and README/usage documentation.
- Added `--tmux --wait` to wait for native transcript completion and print the final assistant message, plus `--delete` to kill the tmux session after capture; OpenCode wait mode now uses prompt-bearing interactive runs so sessions persist unless `--delete` is set.
- Added native transcript activity detection for Codex, Claude, Cursor, Gemini, OpenCode, and Pi, including running, waiting-for-input, and idle/completed signals.
- Changed tmux session listing to prefer native transcript state over tmux inactivity when available, so completed sessions can show `idle` and prompt-blocked sessions can show `waiting`.
- Changed coordinated tmux runs so `headless run view` and `headless run wait` reconcile node status from native transcript activity, and `headless run message` marks tmux nodes busy after sending input.
- Added a `waiting` run-node status for tmux nodes that are waiting on user input.

## 0.3.1 - 2026-05-12

- Added `[general]` settings in `~/.headless/config.toml` for default timeout, default agent, coordination mode, run status interval, and tmux waiting threshold.
- Added `--timeout <s>` for one-shot local, Docker, and Modal runs, with `--modal-timeout` still taking precedence for Modal.
- Added the bundled `headless-swarm` Codex skill for coordinating visible macOS Ghostty/tmux Headless agent swarms.
- Changed npm package contents to include bundled skills.
- Changed Headless tmux session listing to mark sessions waiting after 15 seconds of inactivity by default.
- Added README instructions for installing the bundled Codex skill with `npx`.
- Added `--print-command --json` for npx callers that need structured selected-agent, model, and reasoning-effort metadata.
- Fixed Claude runs to prefer existing Claude Code OAuth login over an inherited `ANTHROPIC_API_KEY`, while allowing explicit API-key auth with `HEADLESS_CLAUDE_AUTH=api`.
- Fixed Claude `--allow read-only` to keep normal answer mode instead of forcing Claude Code plan mode.

- Added ACP (`agentclientprotocol`) harness support via `@agentclientprotocol/sdk`, including registry-backed `--acp-agent` resolution, custom `--acp-command` launches such as `atlas alta agent run`, ACP registry overrides, setup checks, and README/usage examples.
- Thanks to Andy MacDonald (@andymac4182) for contributing the ACP harness.

## 0.3.0 - 2026-05-01

- Added API/OAuth credential signal reporting to `headless --check` for supported agent backends.
- Added named native session aliases for headless and tmux modes, stored per agent in `~/.headless/sessions.json`.
- Added role-aware coordinated runs with `--role orchestrator|explorer|worker|reviewer`, `--run`, `--node`, `--depends-on`, `--team`, and `--coordination session|tmux|oneshot`.
- Added `headless run list|view|mark|message|wait` for local run observability, run graph rendering, node status updates, message routing, async child launches, and wait handling.
- Added `headless attach` for attaching to the most recently active Headless tmux session, plus `headless attach --all` for tiled attachment to all active Headless tmux sessions.
- Added local run state under `~/.headless/runs`, including per-node logs, message/status events, usage metrics, private file permissions, and run-status stderr summaries for orchestrators.
- Added configurable role defaults in `~/.headless/config.toml`, including role-specific model, reasoning effort, allow mode, and base instruction prompts.
- Added `--effort` as a shorter alias for `--reasoning-effort`.
- Added `headless --version` and `headless -v` to print the packaged CLI version.
- Added an interactive wait spinner that shows the active agent, model, and reasoning effort while captured runs are in progress.
- Added a multi-agent role and run coordination spec in `docs/spec.md`.
- Added a local integration suite plus a tracked pre-push hook that builds the local CLI before running integration coverage.
- Added expanded Docker and Modal integration coverage for Codex `--json`, `--debug`, and `--usage` modes.
- Changed the pre-push hook to run Claude integration by default; set `HEADLESS_HOOK_ALL_AGENTS=1` to run all agents.
- Changed read-only agent modes to preserve search/read capabilities where supported while still denying edits and shell execution.
- Changed `headless --check`, `headless docker doctor`, and run views to use bordered, color-aware tables when appropriate.
- Changed `headless --check` to show configured model and reasoning effort defaults while using a compact `S` status column.
- Changed `headless --show-config` to render a bordered table with the selected agent's effective model, reasoning effort, config paths, and seed paths.
- Changed Docker run coordination to mount the host run directory into containers with `HEADLESS_RUN_DIR`.
- Changed orchestrator pre-push coverage so `HEADLESS_HOOK_ALL_AGENTS=1` enables the full multi-agent integration sweep.
- Fixed run and node ID validation to reject dot segments.
- Fixed run nodes to be marked failed when setup or execution errors occur after registration.
- Fixed `run message` so locked session/oneshot nodes do not record undelivered messages.
- Fixed async `run message` wrappers to preserve child stderr in node logs and clean up node locks via shell traps.
- Fixed the pre-push hook to run against the freshly built local CLI.
- Fixed Cursor headless runs to pass `--trust` so staged workspaces do not block on workspace trust prompts.
- Fixed Gemini session alias persistence to select the newest native session.

## 0.2.1 - 2026-04-27

- Added `~/.headless/config.toml` support for per-agent default `model` and `reasoning_effort` values, plus a packaged `config.toml.example` template and README setup docs.
- Added provider-specific default models for Cursor, Gemini, OpenCode, and Pi, including Gemini `gemini-3.1-pro-preview` and Pi `openai-codex/gpt-5.5`.
- Changed Pi model overrides to accept `provider/model` specs such as `openai-codex/gpt-5.4`, splitting them into native Pi provider and model flags.
- Changed Cursor model handling so base GPT model families and `--reasoning-effort` combine into Cursor model variants, while usage pricing falls back to the base model.
- Fixed Gemini headless runs to skip workspace trust prompts automatically.
- Fixed OpenCode final-message extraction for text-part output events.
- Fixed successful and failed runs to surface structured agent JSON errors before generic final-message extraction failures.
- Fixed `--usage` token accounting and pricing edge cases, including Cursor effort variants and provider defaults.
- Hardened CLI timing tests around slower local agent startup.

## 0.2.0 - 2026-04-26

- Added normalized `--reasoning-effort low|medium|high|xhigh` support across Claude, Codex, OpenCode one-shot, and Pi, with warnings for unsupported agent modes.
- Added `--usage` accounting for one-shot runs, with normalized token counts and native or models.dev-backed cost summaries across all six agents.
- Added Headless default models for omitted `--model` values: Codex uses `gpt-5.5`, and Claude uses `claude-opus-4-6`.
- Added managed named tmux sessions, tmux session state reporting, and `headless send` for sending follow-up prompts to existing sessions.
- Added Docker execution mode, Docker setup checks, local image builds, and packaged Docker image support.
- Added Modal CPU sandbox execution with workspace upload, sync-back, resource flags, env forwarding, and named Modal Secret support.
- Changed Codex command building to use the Headless default model when `--model` and `CODEX_MODEL` are unset.
- Fixed Docker credential mounting, Docker image metadata, Modal credential seeding, Modal workspace upload scope, Modal sync-back conflict handling, and Modal archive extraction hardening.
- Fixed default agent permission behavior so backend adapters default consistently to yolo/auto-approve mode.

## 0.1.1 - 2026-04-24

- Added `--debug` mode to stream the raw agent trace and append the extracted final assistant message.
- Changed `--json` mode to stream raw agent trace output in real time instead of printing one final buffered dump.

## 0.1.0 - 2026-04-24

- Initial npm release of Headless CLI as `@roberttlange/headless`.
- Added one CLI entrypoint for running Codex, Claude Code, Cursor, Gemini, OpenCode, and Pi in headless mode.
- Normalized prompts, prompt files, stdin prompts, model overrides, working directories, dry-run command printing, JSON output, and adapter config inspection across supported agents.
- Added tmux launch mode with detached interactive sessions, session listing, and agent-specific trust/prompt-submission handling.
- Added permission modes for read-only review and explicit yolo/auto-approve execution where supported by each agent.
- Added `headless --check` for local setup validation and agent version reporting.
- Added npm package metadata, release workflow, packaging checks, README usage docs, and TypeScript test coverage for CLI parsing, adapter command building, allow modes, output extraction, and setup checks.
