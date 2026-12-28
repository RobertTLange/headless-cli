# Usage Guide

This guide covers the detailed CLI behavior behind the short README examples.

## Prompt Input

Use `--prompt` for inline text, `--prompt-file` for file-backed prompts, or pipe stdin when neither is supplied.

```bash
headless codex --prompt "Fix the failing tests"
headless claude --prompt-file task.md --work-dir /path/to/project
printf "Review this diff" | headless pi --model claude-opus
```

## Agents and Defaults

| Agent | Command shape |
| --- | --- |
| `acp` | `headless acp-client [--model <id>] -- <acp-server-command>`, selected with `--acp-agent` or `--acp-command` |
| `antigravity` | `agy -p ... --dangerously-skip-permissions` |
| `claude` | `claude -p ... --output-format stream-json --verbose --dangerously-skip-permissions` |
| `codex` | `codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check ...` |
| `cursor` | `agent -p --trust --force --output-format stream-json --model gpt-5.5-medium ...` |
| `gemini` | `gemini --model gemini-3.1-pro-preview --skip-trust -p ... --output-format stream-json --approval-mode yolo` |
| `opencode` | v1: `opencode run --format json --model openai/gpt-5.4 [--variant <effort>] --dangerously-skip-permissions --title headless ...`; v2: `opencode run --standalone --format json --model openai/gpt-5.4[#<effort>] --auto [--archived] --title headless ...` (`--archived` on `>= 2.2.6`) |
| `pi` | `pi --no-session --mode json --provider openai-codex --model gpt-5.5 --tools read,bash,edit,write ...` |
| `sakana` | `sakana --model fugu-max --yolo exec --json -` (prompt via stdin) |

When no agent is specified, Headless selects the first installed agent in this order: `codex`, `claude`, `pi`, `opencode`, `gemini`, `antigravity`, `cursor`, `sakana`. ACP-compatible agents are explicit-only: use `headless acp --acp-agent ...` or `headless acp --acp-command ...`.

When both `--model` and `--profile` are omitted, Headless defaults Codex to `gpt-5.5`. With `--profile`, Codex uses the profile's model unless `--model`, `CODEX_MODEL`, or Headless configuration supplies an explicit override. Headless defaults Claude to `claude-opus-4-6`, Cursor to the `gpt-5.5` family with medium effort, Gemini to `gemini-3.1-pro-preview`, OpenCode to `openai/gpt-5.4`, Pi to `openai-codex/gpt-5.5`, and Sakana Code to `fugu-max`. Antigravity has no built-in Headless model default; pass one of the names reported by `agy models` with `--model` when you want a per-run override.

## ACP Agents

ACP support uses [Agent Client Protocol](https://agentclientprotocol.com/) to run any compatible ACP server behind the normal Headless prompt/output flow. Unlike built-in concrete agents, `acp` requires an explicit backend via `--acp-agent`, `--acp-command`, or their environment equivalents.

Resolve an agent from the public ACP registry by id or name:

```bash
headless acp --acp-agent auggie --prompt "Inspect this repository"
```

Headless fetches `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` when `--acp-agent` is used. Override the source with a URL or local registry file:

```bash
headless acp --acp-agent example-acp --acp-registry https://example.com/registry.json --prompt "Summarize this repo"
headless acp --acp-agent example-acp --acp-registry-file ./registry.json --prompt "Run the focused tests"
```

Use a custom ACP server command when the command is not in the registry or when you want full control over the launch command:

```bash
headless acp --acp-command "atlas alta agent run" --prompt "Fix the failing tests"
printf "Review this diff" | headless acp --acp-command "atlas alta agent run"
```

For example, run GitHub Copilot CLI through its [ACP server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server):

```bash
headless acp --acp-command "copilot --acp --stdio" --model claude-sonnet-5.5 --prompt "Review this repository"
```

`--model` is applied through the agent's ACP `model` [session config option](https://agentclientprotocol.com/protocol/v1/session-config-options) and takes one of the ids the agent offers. The run fails before the prompt is sent when the agent has no model option, does not offer that id, or does not switch to it. Set other session settings, such as reasoning effort, in the server command: `--acp-command "copilot --acp --stdio --reasoning-effort high"`.

Environment equivalents are also supported: `HEADLESS_ACP_AGENT`, `HEADLESS_ACP_COMMAND`, `HEADLESS_ACP_REGISTRY_URL`, `HEADLESS_ACP_REGISTRY_FILE`, and `HEADLESS_ACP_REGISTRY_JSON`.

## Permissions and Reasoning

By default, Headless uses each agent's native auto-approve/bypass mode. Pass `--allow read-only` to use each agent's read-only or planning mode where available. With `--allow read-only`, Headless limits Claude Code's built-in tools to reading and searching files, fetching web pages, and searching the web. It also passes `--permission-mode dontAsk`, so Claude Code denies every other tool, such as an MCP tool, unless one of your permission rules allows it. Your hooks still run. On Antigravity one-shot runs, `--allow read-only` runs `agy` with `--no-server --disable-slash-commands --sandbox` in an isolated temporary overlay home with root-scoped read permissions, deny rules for mutating/command/web/browser/MCP tools, and a `PreToolUse` realpath-containment guard limited to `--work-dir`, `--add-dir` paths, and ephemeral brain step outputs (preserving conversation state only for non-isolated `--session` runs; interactive `--tmux` keeps `--mode plan --sandbox`, and `--docker`/`--modal` reject Antigravity `--allow read-only`). On OpenCode v2, `--allow read-only` sets both default-deny `permissions` and matching `tool.use` `policies` in `OPENCODE_CONFIG_CONTENT` so per-agent permission overrides, subagents, saved approvals, and extra tools cannot bypass read-only; note that OpenCode v2 evaluates `OPENCODE_CONFIG_CONTENT` `policies` at the lowest policy precedence (below user, project, `OPENCODE_CONFIG`, well-known, and Console `policies`), so pair this with OS containment (`--exec-wrapper` / `bwrap` / `--docker`) or host-level policy configuration for adversarial repositories. Pass `--allow yolo` to request full tool access explicitly.

Pass repeatable `--add-dir <path>` on one-shot `antigravity`, `claude`, `codex`, and `gemini` runs to expose additional directories outside `--work-dir` (forwarded natively as `--add-dir` or Gemini `--include-directories`; rejected for `--allow none`, `--allow mcp`, `--tmux`, `--docker`, `--modal`, and `cron`). Note that `codex --add-dir` grants writable access outside the sandbox when not paired with `--allow read-only`.

Pass `--isolated` on local one-shot `antigravity`, `claude`, and `codex` runs to run with an ephemeral isolated profile (no personal rules, skills, MCP servers, or shared server contention — suited for parallel verifiers/judges): Antigravity uses a minimal allowlisted overlay home with `--no-server --disable-slash-commands`; Claude adds `--strict-mcp-config --disable-slash-commands --setting-sources "" --no-chrome --no-session-persistence`, `autoMemoryEnabled: false`, and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`; Codex runs with `--no-daemon --ephemeral --ignore-user-config --ignore-rules -c project_doc_max_bytes=0`, disabled hooks/plugins/apps/memories/skills features, and an ephemeral `CODEX_HOME` containing only copied auth files. `--isolated` rejects `--tmux`, `--docker`, `--modal`, `--session`, session-coordinated `--run`, `--profile`, and `cron`.

Pass `--allow none` when the agent should only answer the prompt, for example to rewrite or classify text that comes from somewhere you do not control. It is limited to local ephemeral one-shot Claude, Codex, and Antigravity runs and fails for every other agent, for `--tmux`, `--docker`, `--modal`, `--session`, `--show-config`, `send`, `--role`/`--run` and `run` commands, for Codex `--profile`, and as a role default in the config file. Besides switching the tools off, it skips whatever could add them back and disables session persistence: Claude (requires Claude Code `>= 2.1.299`) runs with `--tools ""`, `--no-session-persistence`, no MCP servers, no skills or slash commands, no Chrome integration, no auto-memory (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `autoMemoryEnabled: false`) and no user, project or local settings (so no hooks, plugins or `CLAUDE.md`); its prompt always goes in on stdin, so it cannot be read as a Claude option, and `@path` file mentions in the prompt are not expanded (`CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`). Run with an empty `--work-dir` if local directory/git metadata in Claude's default system prompt must not be visible. Codex runs with `--no-daemon`, `--ephemeral`, in the read-only sandbox without web search, ignores `config.toml`, rules and project `AGENTS.md` files, and disables its shell, plugin, remote-plugin, app, browser, computer-use, memory, image-generation, image-viewing, multi-agent, goal, sleep, skill-search and code-mode-host features. Antigravity runs with `--no-server --disable-slash-commands --sandbox` in an isolated temporary overlay home (only auth/runtime state linked; empty `mcp_config.json`, no personal `AGENTS.md`/skills/history) with both deny-all `permissions.deny` and a `PreToolUse` hook that allows only `finish`. Claude is left with no tools at all. Codex has no switch for two built-ins: `apply_patch` (refused by the read-only sandbox) and its script sandbox (no filesystem, process or network access). Codex also still loads the global `$CODEX_HOME/AGENTS.md` and host/repo skill roots (`~/.agents/skills`, `$CODEX_HOME/skills`, `<cwd>/.agents/skills`, `.codex/skills`); point `CODEX_HOME` and `--work-dir` at clean directories if those instructions must not apply.

Pass `--allow mcp --mcp-config <path>` for locked-down local one-shot runs on Claude, Codex, and Antigravity where built-in host tools, user rules, hooks, skills, and personal MCP servers are disabled and only the stdio MCP servers declared in `<path>` are exposed. Each server entry accepts `command`, `args`, optional `env`, `allowedTools`, `deniedTools`, `toolTimeoutSec`, and `startupTimeoutSec`. Claude uses `--tools "" --strict-mcp-config`, Codex runs in an isolated temporary `CODEX_HOME` with read-only sandbox and disabled host features, and Antigravity runs with `--no-server --sandbox --disable-slash-commands` in an isolated overlay home with both `permissions.deny` and a strict `PreToolUse` allowlist hook.

Pass `--output-schema <path>` to have the final message follow a JSON Schema file (regular file up to 100 KiB containing a JSON object). Claude receives the schema inline through `--json-schema`, Codex receives the file through `--output-schema`, Antigravity receives the file through `--json-schema`, and the printed final message is the JSON document. It works for local one-shot Claude, Codex, and Antigravity runs only: not with other agents, `--tmux`, `--docker`, `--modal`, `--show-config`, `--role`/`--run` or `cron add`. The Python SDK exposes `allow="none"`, `allow="mcp"`, `mcp_config=...`, `system_prompt_file=...`, `max_turns=...`, `output_schema=...`, `add_dirs=...`, and `isolated=...` on `Headless.run()` and `AsyncHeadless.run()`.

```bash
headless claude --allow none --output-schema schema.json --model claude-haiku-5-5 --prompt-file task.md
```

Pass `--reasoning-effort none|minimal|low|medium|high|xhigh|max|ultra` or `--effort none|minimal|low|medium|high|xhigh|max|ultra` to request a normalized reasoning effort for agents with native support. Antigravity receives `--effort`, Claude receives `--effort`, Codex receives `model_reasoning_effort`, Cursor preserves explicit legacy variant names or embedded `[...,effort=...]` parameters, combines legacy `gpt-5.1..5.5` model families with `low`/`medium`/`high`/`xhigh` into Cursor variant strings (leaving other unbracketed models unchanged for those four levels), and encodes `none`, `minimal`, `max`, `ultra`, or parameterized models without `effort=` using `[effort=<level>]`, OpenCode receives `--variant` (v1) or `<model>#<effort>` (v2), Pi receives `--thinking` (mapping `none` to `off`), and Sakana Code receives `--effort` (Fugu models accept `high` or `xhigh`). Docker and Modal inherit the same one-shot command. In tmux mode, Antigravity, Claude, Codex, Cursor, OpenCode v2 (and OpenCode v1 with `--wait`), Pi, and Sakana Code receive their interactive effort settings. ACP, Gemini, and non-wait OpenCode v1 tmux accept the option, leave the command unchanged, and print a warning.

Effort availability remains model- and backend-specific. Headless forwards the selected value and lets the native backend report unsupported combinations rather than silently downgrading them.

Fast mode is off by default and is controlled per invocation, not through `~/.headless/config.toml`. Pass `--fast` to opt into the provider's native Fast mode for Codex or Claude; other agents reject the flag. Headless explicitly sends Codex `service_tier="default"` or `service_tier="fast"`, and Claude `fastMode: false` or `true`, so an inherited provider config cannot silently enable Fast mode. The same option works for Docker, Modal, tmux, and `cron add` runs.

Pass `--profile <name>` to select a Codex configuration profile for one-shot, tmux, session, coordinated-run, Docker, Modal, or `cron add` invocations. Named sessions and coordinated run nodes remember the profile for later turns. Profiles are CLI-only: Headless does not define a profile default in `~/.headless/config.toml`, and non-Codex agents reject the option.

## Output Modes

Raw mode is the default: Headless prints the extracted final assistant message.

```bash
headless codex --prompt "Fix the failing tests"
```

`--json` streams the native agent JSON trace for scripting. It cannot be combined with `--tmux`. Combine it with `--usage` to keep the native trace unchanged and append one normalized usage object after the native process exits.

```bash
headless pi --prompt "Summarize this repo" --json
headless codex --prompt "Summarize this repo" --json --usage
```

When combined with `--print-command`, `--json` prints a single structured object for wrappers that need the selected agent identity without parsing shell text (including `opencodeVersion` for `opencode`).

```bash
headless --prompt "identity" --print-command --json
```

`--debug` streams the native JSON trace and appends the extracted final assistant message. It cannot be combined with `--json` or `--tmux`.

```bash
headless codex --prompt "Fix the failing tests" --debug
```

`--usage` appends normalized token usage and cost JSON for one-shot runs, including Docker and Modal runs. In the default output mode it follows the extracted final message. With `--json`, it follows the streamed native trace and does not require Headless to extract a final assistant message.

Usage reports input, cache read, cache write, output, reasoning output, total tokens, provider/model metadata, pricing status, and cost when available. `usageStatus` is `reported` only when Headless recognizes a native usage record; otherwise it is `missing`, with cost left null. `costBasis` distinguishes `native-reported` values from `api-list-price-estimate` values calculated from token counts and `https://models.dev/api.json`. The latter is an API-equivalent list-price estimate, not actual subscription spend. If usage or model pricing is unavailable, available token counts are still returned with `cost: null` and `costBasis: null`.

Headless limits the models.dev lookup to five seconds and an 8 MiB response. It caches pricing for 24 hours under `$XDG_CACHE_HOME/headless` or `~/.headless/cache`, then falls back to stale pricing during a temporary outage. Set `HEADLESS_MODELS_DEV_CACHE` to override the cache file, or to an empty value to disable caching.

```bash
headless codex --prompt "Summarize this repo" --model gpt-5 --usage
headless codex --prompt "Summarize this repo" --model gpt-5 --json --usage
```

For local Antigravity one-shot runs on macOS and Linux, Headless collects Antigravity's [documented `context_window.current_usage` status payload](https://antigravity.google/docs/cli-statusline) because `agy -p` does not print token counts. It gives `agy` a temporary overlay home that preserves the real home and Antigravity data through symlinks while replacing only the child process's status-line command. The real `~/.gemini/antigravity-cli/settings.json` is not changed, existing custom status-line output is preserved, and the temporary payload excludes account fields such as email and plan tier. Antigravity usage capture is not yet available on Windows, Docker, or Modal.

## Cron Jobs

Use `headless cron add` to schedule the same detached one-shot invocation at fixed intervals or with a five-field cron expression. `--every` accepts positive `s`, `m`, `h`, and `d` durations. `--schedule` accepts `minute hour day-of-month month day-of-week` expressions evaluated in the local system timezone.

```bash
headless cron add codex --name inbox-triage --every 1h --prompt "Triage inbox"
headless cron add claude --schedule "0 */6 * * *" --prompt-file ./triage.md --work-dir /path/to/project
```

Jobs are stored under `~/.headless/cron` with private file permissions. Set `HEADLESS_CRON_DIR` to use another cron root. `cron add` starts the per-user daemon when it is not running; `cron start` and `cron stop` manage the daemon without deleting jobs.

```bash
headless cron list
headless cron view inbox-triage
headless cron start
headless cron stop
```

`cron list` shows active jobs, status, next run, last run, and last exit code. `cron view <job>` shows the stored command, daemon state, active execution, pending flag, prompt-file warnings, recent execution records, log paths, and extracted final messages when available.

Lifecycle commands modify persisted job state without editing OS scheduler state:

```bash
headless cron pause inbox-triage
headless cron resume inbox-triage
headless cron kill inbox-triage
headless cron rm inbox-triage
headless cron rm inbox-triage --force
```

Paused jobs do not schedule new executions. `kill` terminates the active execution if present, clears pending work, and disables the job. `rm` refuses to delete a job with an active execution unless `--force` is set.

Cron jobs accept detached-safe one-shot options: `--model`, Codex-only `--profile`, `--fast` (Codex and Claude only), `--reasoning-effort`, `--allow` (`none` is limited to local Claude and Codex jobs without `--profile`, `--docker`, or `--modal`), `--work-dir`, `--exec-wrapper`, Docker and Modal options, `--timeout`, `--json`, `--debug`, and `--usage`. Interactive options such as `--tmux`, `--wait`, `--delete`, `--session`, `--output-schema`, and run-management flags are rejected for scheduled jobs.

If a job's next tick arrives while that job is still running, Headless records one pending execution. Further ticks keep the pending flag true instead of creating an unbounded backlog. When the active execution exits, the daemon immediately starts the single pending execution.

## Sessions and tmux

Pass `--session <name>` to start or resume a named native session. Headless stores per-agent aliases in `~/.headless/sessions.json` and maps each alias to the selected backend's native session id or session file. A missing alias starts a new session and records it after the run succeeds; an existing alias resumes that native session.

```bash
headless codex --prompt "Continue the fix" --session bughunt
```

For Antigravity, Headless stores the native conversation id from `~/.gemini/antigravity-cli/brain/<conversation-id>/transcript.jsonl` after the first successful run and resumes with `agy --conversation <conversation-id>`.

For Sakana Code, `sakana exec` does not yet support session resume, so one-shot `--session` (and `session` coordination in multi-agent runs) is rejected up front. Use `--tmux --session <name>` (or `--coordination tmux` / `oneshot`) instead; Headless reuses the active `headless-sakana-<name>` tmux session when running, starts a fresh interactive `sakana` session otherwise, and claims the workspace transcript at `<work-dir>/.sakana/sessions/<id>.jsonl` under a launch lock for `--wait`.

Pass `--tmux` to create a detached interactive session named `headless-<agent>-<pid>`, start the selected agent with the prompt as its initial message, print an attach command, and exit. Pass `--wait` with `--tmux` to wait until the agent's native transcript reports completion, then print the final assistant message. `--wait` identifies this run's transcript without altering the executed prompt, using each harness's native mechanism: Claude and Gemini pin a caller-assigned `--session-id`, Cursor mints and resumes a session id, OpenCode tags the session with a unique title, Pi isolates the run in its own `--session-dir`, and Antigravity/Codex/Sakana claim the brand-new native transcript under a short per-(agent, working-directory) launch lock so concurrent runs in the same directory never pick up each other's transcript. Set `HEADLESS_TMUX_WAIT_FORCE_MARKER=1` to fall back to the legacy behavior of appending a single-line marker comment to the prompt for supported transcript-backed agents. Add `--delete` to kill the tmux session after that final message is captured. Pass `--name <name>` for a stable managed session name. Pass `--session <name>` for start-or-send behavior: if `headless-<agent>-<name>` is active, Headless sends the prompt there; otherwise it starts that named session.

```bash
headless claude --prompt-file task.md --work-dir /path/to/project --tmux
env -u TMUX tmux attach-session -t headless-claude-12345
headless codex --prompt "Fix the tests" --tmux --wait --delete
headless codex --prompt "Fix the tests" --tmux --name work
headless codex --prompt "Run focused tests" --tmux --session work
```

Use `headless --list` to list active tmux sessions created by Headless. Sessions are marked `waiting` after 15 seconds without tmux window activity; override this with `HEADLESS_LIST_WAITING_AFTER_MS`. Use `headless send <session-name> --prompt "..."` for follow-up messages and `headless rename <session-name> <new-name>` to rename managed sessions.

```bash
headless --list
headless attach headless-codex-work
headless attach --all
headless rename headless-codex-12345 work
headless send headless-codex-work --prompt "Run the focused tests now"
```

Use `headless attach` without a session name to attach to the most recently active Headless tmux session. Use `headless attach --all` to create a temporary tiled tmux view across all active Headless sessions.

## Docker

Docker mode wraps headless execution in `docker run --rm`. By default it is one-shot: the target workdir is mounted at the same absolute path inside the container, existing agent config/auth seed paths are mounted read-only, curated credential environment variables are passed through, and the container home is a temporary filesystem. It runs the selected agent from `ghcr.io/roberttlange/headless:latest` by default. For Antigravity, Docker mounts only the credential files needed for authentication and settings; it does not copy the conversation and brain history stored alongside them into the container home.

```bash
headless codex --prompt "Fix the failing tests" --docker
headless claude --prompt-file task.md --work-dir /path/to/project --docker
headless pi --prompt "Summarize this repo" --docker --docker-image custom/headless:dev
```

Use `--docker-env NAME` to pass one host environment variable, `--docker-env NAME=value` to set an inline value, and repeat `--docker-arg <arg>` for additional `docker run` arguments.

```bash
headless codex --prompt "Use the private provider" --docker --docker-env OPENROUTER_API_KEY
headless gemini --prompt "Inspect this repo" --docker --docker-arg --network=host
```

Add `--session <name>` to make Docker execution durable across turns. Headless stores the container home under `~/.headless/docker-sessions/<agent>/<name-prefix>-<hash>` and keeps the native agent's session files there while continuing to remove each container after the turn. The readable prefix may be truncated; the exact-name hash keeps aliases distinct on case-insensitive filesystems.

```bash
headless codex --docker --session bughunt --prompt "Start investigating the failing tests"
headless codex --docker --session bughunt --prompt "Continue the investigation and fix the root cause"
```

The workdir is always persisted through its normal host bind mount. A durable Docker session additionally persists the agent home; seed files are copied only when they do not already exist, so later turns cannot overwrite native conversation state. Delete the corresponding directory to reset the Docker session. Set `HEADLESS_DOCKER_SESSION_ROOT` to use a different absolute root directory.

Durable Docker sessions currently require POSIX filesystem permissions and are rejected on Windows hosts. An existing custom root must be owned by the current user, must not be group- or world-writable, must not overlap the workdir, and must not grant access through a permissive macOS ACL; Headless preserves its existing mode. Its parent chain must also be owned by the current user or root and must not be writable by other users unless the directory has the sticky bit, as with `/tmp`.
In all Docker modes, the workdir must remain separate from the reserved `/headless-home` container path.

Docker mode cannot be combined with `--tmux`, `send`, `rename`, or `--list`.

For local development or when the default image has not been published yet, build the packaged Dockerfile explicitly.

```bash
headless docker doctor
headless docker build
headless codex --prompt "Fix the failing tests" --docker --docker-image headless-local:dev
```

## Modal

Modal mode runs one-shot headless execution in a CPU Modal Sandbox. It uploads the target workdir, runs the selected agent from an immutable verified Headless image digest by default, downloads the remote workspace afterward, and applies changed files back locally when the local copy has not changed since upload. Use `--modal-image` to select a different runtime image.

```bash
headless codex --prompt "Fix the failing tests" --modal
headless claude --prompt-file task.md --work-dir /path/to/project --modal --modal-secret anthropic
headless pi --prompt "Summarize this repo" --modal --modal-cpu 4 --modal-memory 8192
```

Use `--modal-env NAME` to pass one host environment variable, `--modal-env NAME=value` to set an inline value, and repeat `--modal-secret <name>` to inject named Modal Secrets. Modal authentication uses the standard Modal SDK configuration, either `MODAL_TOKEN_ID`/`MODAL_TOKEN_SECRET` or `~/.modal.toml`.

Modal mode requires a git workdir. By default, it uploads tracked and untracked non-ignored git files, without `.git`. Pass `--modal-include-git` when the remote agent needs repository metadata. Ignored files remain excluded. If a local file changes while the sandbox is running, Headless skips that path during sync-back and reports the conflict instead of overwriting local edits.

Modal mode is only for one-shot headless execution. It cannot be combined with `--docker`, `--exec-wrapper`, `--tmux`, `send`, `rename`, or `--list`.

## Local Execution Wrappers (Bubblewrap, Firejail, Custom Shims)

Use `--exec-wrapper <command>` or `HEADLESS_EXEC_WRAPPER` to wrap local agent execution in a sandbox or helper such as `bwrap`, `firejail`, or a custom wrapper script. Headless splits the wrapper string into arguments and prefixes the resolved agent command (`<wrapper...> <agent-bin> <agent-args...>`), preserving working directory, stdin (`--prompt-file`), stdout/stderr streaming, and command environment variables.

```bash
# Wrap a single run inline with bubblewrap
headless opencode --work-dir /path/to/repo --prompt-file task.md \
  --exec-wrapper "bwrap --ro-bind / / --dev /dev --proc /proc --bind /path/to/repo /path/to/repo --"

# Or reuse one wrapper script across all agents in an eval loop
HEADLESS_EXEC_WRAPPER=/path/to/bwrap-wrapper headless opencode --prompt-file task.md
HEADLESS_EXEC_WRAPPER=/path/to/bwrap-wrapper headless codex --prompt-file task.md
```

Example `/path/to/bwrap-wrapper` (executable):

```sh
#!/bin/sh
set -eu
exec bwrap \
  --unshare-pid --die-with-parent \
  --ro-bind / / \
  --dev /dev --proc /proc --tmpfs /tmp \
  --bind "$PWD" "$PWD" \
  --chdir "$PWD" \
  -- "$@"
```

Notes:
- `--exec-wrapper` overrides `HEADLESS_EXEC_WRAPPER`. Set `HEADLESS_EXEC_WRAPPER=""` to disable an exported wrapper for one run.
- `--exec-wrapper` and `HEADLESS_EXEC_WRAPPER` cannot be combined with `--docker` or `--modal`.
- Non-execution commands such as `--check`, `--list`, and `docker doctor` ignore `HEADLESS_EXEC_WRAPPER`.
- If your wrapper isolates `$HOME` or bind-mounts a restricted filesystem, ensure the wrapper exposes any agent credentials, runtime toolchains, `--output-schema` file, or session directories required by the run.
- For per-agent binary overrides (such as pointing a single harness at a custom binary or shim), set `CODEX_CLI_BIN` / `CODEX_BIN`, `CLAUDE_CODE_BIN` / `CLAUDE_BIN`, `GEMINI_CLI_BIN` / `GEMINI_BIN`, `OPENCODE_CLI_BIN` / `OPENCODE_BIN`, `ANTIGRAVITY_CLI_BIN` / `AGY_CLI_BIN`, `CURSOR_CLI_BIN`, `PI_CODING_AGENT_BIN`, or `SAKANA_CLI_BIN` / `SAKANA_BIN`.

## User Defaults

Headless reads optional general, agent, and role defaults from `~/.headless/config.toml`. If the file is missing or unreadable, it silently falls back to built-in defaults.

```bash
mkdir -p ~/.headless
cp config.toml.example ~/.headless/config.toml
```

Supported general keys under `[general]` are `timeout_seconds`, `default_agent`, `coordination`, `run_status_interval_ms`, and `list_waiting_after_ms`. Supported agent sections are `[agents.acp]`, `[agents.antigravity]`, `[agents.claude]`, `[agents.codex]`, `[agents.cursor]`, `[agents.gemini]`, `[agents.opencode]`, `[agents.pi]`, and `[agents.sakana]`; supported agent keys are `model` and `reasoning_effort`. Antigravity passes `model` through to `agy --model` and `reasoning_effort` through to `agy --effort`. For ACP, `[agents.acp]` supports `model` (applied through the ACP `model` session config option in one-shot runs), while backend selection is controlled by `--acp-agent`, `--acp-command`, and the ACP environment variables.

Precedence:

1. CLI flags, such as `--model`, `--reasoning-effort`, and `--timeout`.
2. Existing provider environment model overrides for Codex, Pi, and Sakana Code, such as `CODEX_MODEL`, `PI_CODING_AGENT_MODEL`, and `SAKANA_MODEL`.
3. `~/.headless/config.toml`.
4. Built-in defaults.

Example:

```toml
[general]
timeout_seconds = 14400
default_agent = "codex"
coordination = "session"
run_status_interval_ms = 5000
list_waiting_after_ms = 15000

[agents.opencode]
model = "openai/gpt-5.5"
reasoning_effort = "high"

[agents.cursor]
model = "gpt-5.5"
reasoning_effort = "xhigh"

[agents.pi]
model = "openai-codex/gpt-5.5"
reasoning_effort = "xhigh"
```

The full template is tracked as `config.toml.example`.

## CLI Reference

```bash
headless [agent] (--prompt <text> | --prompt-file <path> | --check | --list | --show-config) [options]
headless docker doctor [options]
headless docker build [options]
headless attach [session-name] [--all]
headless send <session-name> (--prompt <text> | --prompt-file <path>) [options]
headless rename <session-name> <new-name> [options]
headless run <list|view|mark|message|wait> [args] [options]
headless cron <add|list|view|pause|resume|kill|rm|start|stop> [args] [options]
```

Options:

- `--prompt`, `-p`: prompt text.
- `--prompt-file`: read prompt from a file.
- `--model`, `--agent-model`: model override passed to the agent CLI.
- `--profile`: Codex configuration profile for this invocation; persisted by named sessions and coordinated run nodes.
- `--fast`: opt into Fast mode for Codex or Claude; off by default and not config-driven.
- `--reasoning-effort`, `--effort`: normalized reasoning effort, one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`.
- `--allow`: permission mode, one of `none` (no tools; local ephemeral one-shot Claude and Codex runs), `mcp` (strict MCP only with `--mcp-config`; local one-shot Claude, Codex, and Antigravity runs), `read-only`, or `yolo`.
- `--mcp-config`: JSON file declaring stdio MCP servers (and optional `allowedTools`, `deniedTools`, `toolTimeoutSec`, `startupTimeoutSec`) for `--allow mcp`.
- `--system-prompt-file`: file containing system instructions (native `--system-prompt` on Claude, prepended on other harnesses).
- `--max-turns`: positive integer turn cap (forwarded to Claude `--max-turns`).
- `--output-schema`: JSON Schema file the final message must follow (local one-shot Claude, Codex, and Antigravity runs).
- `--acp-agent`: with `acp`, resolve an ACP server from the registry by id or name.
- `--acp-command`: with `acp`, run a custom ACP server command such as `atlas alta agent run`.
- `--acp-registry`: with `--acp-agent`, use a custom ACP registry URL.
- `--acp-registry-file`: with `--acp-agent`, read registry JSON from a local file.
- `--work-dir`, `-C`: run the agent from a specific working directory.
- `--add-dir <path>`: additional accessible directory (repeatable; one-shot `antigravity`, `claude`, `codex`, and `gemini`; `codex --add-dir` is writable unless paired with `--allow read-only`).
- `--isolated`: run local one-shot `antigravity`, `claude`, or `codex` with an ephemeral isolated profile (no personal rules, skills, MCPs, or shared server).
- `--exec-wrapper <cmd>`: wrap local agent execution (for example `bwrap ... --` or a wrapper script); overrides `HEADLESS_EXEC_WRAPPER`.
- `--docker`: run the agent inside Docker; add `--session` for a durable multi-turn container home.
- `--modal`: run the agent in a Modal CPU sandbox for one-shot headless execution.
- `--timeout <s>`: stop one-shot local, Docker, Modal, or `--tmux --wait` execution after the given number of seconds. For Antigravity one-shot runs, Headless also forwards this budget to `agy --print-timeout`.
- `--json`: stream the raw agent JSON trace instead of extracting the final message.
- `--debug`: stream the raw agent JSON trace and append the extracted final message.
- `--usage`: append normalized token usage and cost JSON after the final message or streamed `--json` trace.
- `--tmux`: launch an interactive agent in a detached tmux session with the prompt as its initial message.
- `--wait`: with `--tmux`, wait for native transcript completion and print the final message.
- `--delete`: with `--tmux --wait`, kill the tmux session after completion.
- `--name`: use a stable managed session name with `--tmux`.
- `--name`: with `cron add`, use a stable cron job id.
- `--session`: start or resume a named Headless session. Uses `~/.headless/sessions.json`; in tmux mode starts or sends to `headless-<agent>-<name>`.
- `headless attach`: attach to the most recently active Headless tmux session; add `--all` to tile all active sessions.
- `headless cron add <agent>`: schedule a detached one-shot invocation with `--every <duration>` or `--schedule <expr>`.
- `headless cron list|view|pause|resume|kill|rm|start|stop`: inspect and manage scheduled jobs and the cron daemon.
- `--check`: check supported agent binaries, versions, Docker status, and local API/OAuth credential signals.
- `--list`: list active tmux sessions created by Headless, including state and timestamps.
- `--print-command`: print the shell command without executing it. Combine with `--json` for selected-agent metadata.
- `--show-config`: print the selected agent's effective model, reasoning effort, config paths, and auth seed paths.
- `--help`: show usage.

See [orchestration.md](orchestration.md) for `--role`, `--run`, `--node`, `--team`, and `headless run`.

## Environment

- `ANTIGRAVITY_CLI_BIN`, `AGY_CLI_BIN`: Antigravity CLI binary override. Defaults to `agy`.
- `CLAUDE_CODE_BIN`, `CLAUDE_BIN`: Claude Code CLI binary override. Defaults to `~/.local/bin/claude` when present or `claude`.
- `CODEX_CLI_BIN`, `CODEX_BIN`: Codex CLI binary override. Defaults to `codex`.
- `CODEX_MODEL`: Codex model override when `--model` is omitted.
- `CURSOR_CLI_BIN`: Cursor CLI binary override. Defaults to `agent`.
- `CURSOR_API_KEY`: passed to Cursor as `--api-key`.
- `GEMINI_CLI_BIN`, `GEMINI_BIN`: Gemini CLI binary override. Defaults to `gemini`.
- `OPENCODE_CLI_BIN`, `OPENCODE_BIN`: OpenCode CLI binary override. Defaults to `opencode`.
- `HEADLESS_OPENCODE_VERSION`: force OpenCode CLI compatibility mode (`1`, `2`, or a specific semver such as `2.2.5`). By default Headless auto-detects from `opencode --version` for local runs (failing closed if an installed binary fails, times out, or emits unparseable version output) and defaults to `1` for Docker, Modal, or `--exec-wrapper` setups where `opencode` is absent from the host `PATH` unless set. One-shot runs pass `--archived` only on OpenCode `>= 2.2.6` (or bare `HEADLESS_OPENCODE_VERSION=2`).
- `OPENCODE_DATA_HOME`, `XDG_DATA_HOME`, `OPENCODE_DB`: override where Headless reads `opencode.db` (supports both v1 `session`/`message`/`part` and v2 `session_v2`/`session_message`/`session_part` tables).
- `PI_CODING_AGENT_BIN`: Pi CLI binary override. Defaults to `pi`.
- `PI_CODING_AGENT_PROVIDER`: Pi provider override used when the Pi model value does not include `provider/model`.
- `PI_CODING_AGENT_MODEL`: Pi model override when `--model` is omitted. Accepts `provider/model` or a bare model paired with `PI_CODING_AGENT_PROVIDER`.
- `PI_CODING_AGENT_MODELS`: passed to Pi as `--models`.
- `SAKANA_CLI_BIN`, `SAKANA_BIN`: Sakana Code CLI binary override. Defaults to `sakana`.
- `SAKANA_MODEL`: Sakana Code model override when `--model` is omitted. Defaults to `fugu-max`.
- `SAKANA_BASE_URL`: Sakana Code API base URL override (forwarded to Docker and Modal when set).
- `SAKANA_REASONING_EFFORT`: Sakana Code default reasoning effort (forwarded to Docker and Modal when set).
- `SAKANA_HOME`: Sakana Code config and credential directory override. Defaults to `~/.sakana`.
- `HEADLESS_EXEC_WRAPPER`: local execution wrapper command prefix (for example `bwrap ... --` or `/path/to/wrapper`), overridden by `--exec-wrapper`. Set to an empty string to disable.
- `HEADLESS_ACP_AGENT`: ACP registry id or name to resolve when running `headless acp`.
- `HEADLESS_ACP_COMMAND`: custom ACP server command, for example `atlas alta agent run`.
- `HEADLESS_ACP_REGISTRY_URL`: ACP registry URL override.
- `HEADLESS_ACP_REGISTRY_FILE`: local ACP registry JSON file.
- `HEADLESS_ACP_REGISTRY_JSON`: inline ACP registry JSON, mainly useful for tests or wrappers.
- `HEADLESS_CRON_DIR`: cron state root. Defaults to `~/.headless/cron`.
- `HEADLESS_DOCKER_SESSION_ROOT`: root for durable Docker session homes. Defaults to `~/.headless/docker-sessions`.
- `HEADLESS_CLI_BIN`: binary path the cron daemon uses to start scheduled Headless invocations.
- `HEADLESS_BIN`: fallback binary path for detached Headless child invocations.
- `HEADLESS_RUN_DIR`: concrete directory for the active run store, mainly used by Docker run coordination.

Docker and Modal modes also pass common agent/provider credential variables when present, including `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_API_KEY`, `SAKANA_API_KEY`, Cursor/Pi credential variables, common AWS variables, and OpenAI-compatible endpoint variables. Use `--docker-env` or `--modal-env` for anything else. Modal mode additionally supports named Modal Secrets with `--modal-secret`.
