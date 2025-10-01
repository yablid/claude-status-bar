#!/usr/bin/env node
// Claude Code context meter (ground-truth via transcript usage)
// - Reads the latest assistant message's message.usage from the transcript JSONL
// - Sums input_tokens + cache_creation_input_tokens + cache_read_input_tokens
// - No Anthropic API calls required
// - Tail-first scan with full-file fallback
// - Throttled via size+mtime cache
//
// Env:
//   CLAUDE_CONTEXT_TOKENS    default 200000
//   CLAUDE_METER_THROTTLE_MS default 2000
//   CLAUDE_METER_MAX_MB      optional; if set and transcript exceeds this, reuse cached value
//   NO_COLOR                 if set, print plain text (no ANSI color)

import fs from "node:fs";

// ---------- helpers ----------
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

async function readJsonFromStdin() {
  return await new Promise((resolve) => {
    let buf = "";
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => { try { resolve(JSON.parse(buf || "{}")); } catch { resolve({}); } });
  });
}

function readCache(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

// Normalize Claude-style content blocks into [{type:'text', text: string}, ...]
function normalizeBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) {
    const out = [];
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string") out.push({ type: "text", text: b.text });
      if (b.type === "tool_result") {
        if (typeof b.content === "string") out.push({ type: "text", text: b.content });
        else if (Array.isArray(b.content)) {
          for (const c of b.content) {
            if (c && typeof c.text === "string") out.push({ type: "text", text: c.text });
          }
        }
      }
    }
    return out;
  }
  if (content && typeof content.text === "string") return [{ type: "text", text: content.text }];
  return [];
}

function rough(messages) {
  // Simple chars->tokens heuristic fallback
  const chars = messages.reduce((n, m) => {
    const blocks = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content || "") }];
    return n + blocks.reduce((k, b) => k + (b?.text?.length || 0), 0);
  }, 0);
  return Math.ceil(chars / 4); // closer average; fallback path only
}

// Band palette (your request)
const BAND_COLORS = [
  { min: 0,     max:  50000,  color: "#8a8a8a", label: "low" },     
  { min: 50000, max:  80000,  color: "#829c5e", label: "green" },   
  { min: 80000, max: 100000,  color: "#F1D302", label: "yellow" },  
  { min:100000, max: 120000,  color: "#F39237", label: "orange" },
  { min:120000, max: 140000,  color: "#EC4E20", label: "orange+" },
  { min:140000, max: Infinity,color: "#E3170A", label: "red" }
];

// Color helpers (24-bit ANSI). If NO_COLOR is set, we print plain.
function color(rgbHex, s) {
  if (process.env.NO_COLOR) return s;
  const { r, g, b } = hexToRgb(rgbHex);
  return `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m`;
}
function hexToRgb(hex) {
  const h = hex.replace("#", "");
  return { r: parseInt(h.slice(0,2),16), g: parseInt(h.slice(2,4),16), b: parseInt(h.slice(4,6),16) };
}

function bandFor(tokens) {
  return BAND_COLORS.find(b => tokens >= b.min && tokens < b.max) || BAND_COLORS[BAND_COLORS.length - 1];
}

function printLine(model, usedTokens, cap) {
  const safeCap = cap > 0 ? cap : 200000;
  const pct = Math.min(100, Math.max(0, Math.round((usedTokens / safeCap) * 100)));
  const band = bandFor(usedTokens);
  const usedK = (usedTokens/1000).toFixed(1).replace(/\.0$/, "");
  const capK  = (safeCap/1000).toFixed(0);
  const label = `${usedK}k/${capK}k (${pct}%)`;
  const colored = color(band.color, label);
  console.log(`[${model}] ctxt - ${colored}`);
}

// ---------- config via env ----------
const CAP = num(process.env.CLAUDE_CONTEXT_TOKENS, 200000);
const THROTTLE_MS = num(process.env.CLAUDE_METER_THROTTLE_MS, 2000);
const MAX_MB = process.env.CLAUDE_METER_MAX_MB ? num(process.env.CLAUDE_METER_MAX_MB, 0) : 0;

// ---------- read single JSON object from stdin (Claude Code passes context here) ----------
const input = await readJsonFromStdin();
const modelId = input?.model?.id || "claude-3-7-sonnet-20250219";
const modelName = input?.model?.display_name || input?.model?.displayName || modelId;
const transcriptPath = input?.transcript_path;

// guard: if transcript missing, print placeholder
if (!transcriptPath || !fs.existsSync(transcriptPath)) {
  printLine(modelName, 0, CAP);
  process.exit(0);
}

// load stat + cache (per-transcript)
const statInfo = fs.statSync(transcriptPath);
const cachePath = transcriptPath + ".ctxcache.json";
let cache = readCache(cachePath);

// throttle: if file unchanged and counted recently, reuse
const now = Date.now();
if (
  cache &&
  cache.size === statInfo.size &&
  cache.mtimeMs === statInfo.mtimeMs &&
  (now - (cache.ts || 0)) < THROTTLE_MS
) {
  printLine(modelName, cache.tokens || 0, CAP);
  process.exit(0);
}

// optional size guard
if (MAX_MB > 0 && statInfo.size > MAX_MB * 1024 * 1024) {
  // reuse cached tokens if available; otherwise print zero
  const tokens = cache?.tokens || 0;
  // refresh cache timestamp so we don't spam reads
  try {
    fs.writeFileSync(cachePath, JSON.stringify({ size: statInfo.size, mtimeMs: statInfo.mtimeMs, tokens, ts: now }));
  } catch {}
  printLine(modelName, tokens, CAP);
  process.exit(0);
}

// Read transcript file
let content = "";
try {
  content = fs.readFileSync(transcriptPath, "utf8");
} catch {
  printLine(modelName, cache?.tokens || 0, CAP);
  process.exit(0);
}
const lines = content.split("\n").filter(Boolean);

// Find most recent assistant message with usage data (parse from end, tail-first)
let used = 0;
const MAX_TAIL_LINES = 100;
const startIdx = Math.max(0, lines.length - MAX_TAIL_LINES);

// tail window
for (let i = lines.length - 1; i >= startIdx; i--) {
  let obj;
  try { obj = JSON.parse(lines[i]); } catch { continue; }
  if (obj?.type === "assistant" && obj?.message?.usage) {
    const u = obj.message.usage || {};
    used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    if (used > 0) break;
  }
}

// full-file fallback if tail didn't find anything
if (used === 0) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    if (obj?.type === "assistant" && obj?.message?.usage) {
      const u = obj.message.usage || {};
      used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      if (used > 0) break;
    }
  }
}

// Fallback: if no usage data found anywhere, estimate from all messages
if (used === 0) {
  const snapshot = [];
  for (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj?.message?.role && obj?.message?.content != null) {
      const blocks = normalizeBlocks(obj.message.content);
      if (blocks.length) snapshot.push({ role: obj.message.role, content: blocks });
    }
  }
  used = rough(snapshot);
}

// write cache and print
cache = { size: statInfo.size, mtimeMs: statInfo.mtimeMs, tokens: used, ts: now };
try { fs.writeFileSync(cachePath, JSON.stringify(cache)); } catch {}
printLine(modelName, used, CAP);
