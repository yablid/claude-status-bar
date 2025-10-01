# Claude Meter

Accurate live context meter for Claude Code

## What it is

A tiny command that adds a status line under Claude Code's terminal showing how much of the session context window is currently used. Format: `used_k / cap_k (percent)` with color bands.

## How Claude Code runs this

Claude Code can run a "statusLine" command on each conversation update. It streams a small JSON payload to the command via stdin (includes model info and the path to the current transcript file). This tool reads that JSON, opens the transcript JSONL, and prints one line to stdout.

## Where the number comes from

Claude Code writes Anthropic's ground-truth usage back into each assistant message:
- `message.usage.input_tokens`
- `message.usage.cache_creation_input_tokens`
- `message.usage.cache_read_input_tokens`

We sum those three fields from the latest assistant message. That total is the actual input context consumed for the last API call, including prompt-cache effects. **No extra API calls.** If usage isn't present, we fall back to a rough chars/4 estimate over the reconstructed message history.

Results are cached per transcript (keyed by file size + mtime) in a `.ctxcache.json` file alongside the transcript.

## Color bands

- **0–50k** gray (`#8a8a8a`)
- **50–80k** green (`#829c5e`)
- **80–100k** yellow (`#F1D302`)
- **100–120k** orange (`#F39237`)
- **120–140k** orange+ (`#EC4E20`)
- **140k+** red (`#E3170A`)

## Install

1. Place the script somewhere on disk and make it executable:
   ```bash
   chmod +x /ABS/PATH/TO/statusline.mjs
   ```

2. Edit your Claude `settings.json` (user or project). Add:
   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "/ABS/PATH/TO/statusline.mjs",
       "padding": 0
     },
     "env": {
       "CLAUDE_CONTEXT_TOKENS": "200000",
       "CLAUDE_METER_THROTTLE_MS": "2000"
     }
   }
   ```

**Notes:**
- Use an absolute path in `"command"`.
- Project-level `.claude/settings.json` overrides user settings.
- WSL/Linux/macOS are fine. Windows terminals vary in 24-bit color support; set `NO_COLOR` to disable colors.

## Environment variables (supported)

### `CLAUDE_CONTEXT_TOKENS`
**Default:** `200000`

Context cap to display for the current model. Keep this as an explicit knob; models vary.

### `CLAUDE_METER_THROTTLE_MS`
**Default:** `2000`

Minimum ms between recomputes for the same transcript state (size+mtime). Low values increase disk reads.

### `CLAUDE_METER_MAX_MB`
**Default:** none (unlimited)

If set and the transcript file is larger than this many megabytes, the script skips reading it and reuses the cached value instead (or prints 0 if no cache yet).

### `NO_COLOR`
If set (to any value), disables ANSI color in the status line.

## Accuracy and behavior

- **Accuracy:** Ground-truth from Anthropic's response as persisted by Claude Code in `message.usage`. Includes prompt-cache accounting.
- **Fallback:** If usage is missing, we estimate as chars/4 over the reconstructed history.
- **Performance:** We scan only the last ~100 lines first; if not found, we fall back to a full pass. Results are cached per transcript (keyed by size+mtime) and throttled.
- **What it shows:** Session input context used for the last model call, not the per-turn delta.

## Troubleshooting

- **No status line:** verify the command path and that the script is executable.
- **No color:** set or unset `NO_COLOR` depending on terminal support.
- **Always zero:** check that you're pointing at the correct `settings.json` and that the `transcript_path` in stdin is valid (Claude provides it).
- **Very large transcripts:** set `CLAUDE_METER_MAX_MB` to avoid heavy reads; you'll get reused cached numbers when the limit is hit.
