#!/usr/bin/env node
// Фоновая половина личной памяти: отправляет в аккаунт новые разговоры Claude Code и
// разбирает накопившееся агентом человека, на его подписке. Запускает Stop-хук отдельным
// процессом (tl/memory.mjs hook-stop) или человек командой `tl memory now`.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { cpus, homedir, loadavg } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isExcluded, memoryDir, messageText, post, projectOf, readSettings, writePrivate } from "./memory.mjs";

const PART_CHARS = 14_000;
const PART_MIN_CHARS = 700;
const BATCH = 10;
const PORTIONS = 5;
const EVERY_MS = 5 * 60_000;
const PAUSE_MS = 60 * 60_000;
const LOCK_STALE_MS = 60 * 60_000;
const POST_TIMEOUT_MS = 30_000;
// Порция выдаётся на 15 минут: не уложились — её всё равно отдадут другому.
const CLAUDE_TIMEOUT_MS = Number(process.env.TASKLESS_MEMORY_CLAUDE_TIMEOUT_MS) || 5 * 60_000;

const stateFile = () => join(memoryDir(), "state.json");
const lockFile = () => join(memoryDir(), "work.lock");

/** files: где в журнале начинается последняя, ещё растущая часть, и сколько прочли. */
export function readState() {
  try {
    const s = JSON.parse(readFileSync(stateFile(), "utf8"));
    return s && typeof s.files === "object" ? s : { files: {} };
  } catch {
    return { files: {} };
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** Один разбор на компьютер: два открытых терминала не должны платить за одно и то же. */
function takeLock() {
  mkdirSync(memoryDir(), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockFile(), String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    try {
      const age = Date.now() - statSync(lockFile()).mtimeMs;
      const pid = Number(readFileSync(lockFile(), "utf8"));
      // Пустой файл — замок берут прямо сейчас: pid ещё не записан.
      if (age < LOCK_STALE_MS && (!pid || alive(pid))) return false;
      unlinkSync(lockFile());
    } catch { /* замок сняли, пока смотрели, — пробуем ещё раз */ }
  }
  return false;
}

/** Строки журнала с их местом в файле. Недописанную последнюю не отдаём. */
function* linesFrom(file, offset) {
  const fd = openSync(file, "r");
  try {
    const chunk = Buffer.alloc(4 * 1024 * 1024);
    let rest = Buffer.alloc(0);
    let at = offset;
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, at + rest.length);
      if (n === 0) return;
      const buf = Buffer.concat([rest, chunk.subarray(0, n)]);
      let from = 0;
      for (let end; (end = buf.indexOf(10, from)) >= 0; from = end + 1) {
        yield { start: at + from, end: at + end + 1, raw: buf.subarray(from, end) };
      }
      rest = Buffer.from(buf.subarray(from));
      at += from;
    }
  } finally {
    closeSync(fd);
  }
}

const clip = (text, head, tail) => (text.length <= head + tail ? text : `${text.slice(0, head)}\n…\n${text.slice(-tail)}`);

/**
 * Новое в журнале → части для отправки и место, с которого читать в следующий раз.
 * Последняя часть ещё растёт: шлём её тоже, а потом дочитываем с её начала под тем же номером.
 */
export function readParts(file, mark, settings) {
  const externalId = basename(file, ".jsonl");
  const since = Date.parse(settings.since);
  const sources = [];
  let { start = 0, part = 0, title = null } = mark ?? {};
  let end = start;
  let open = null;
  const close = () => {
    if (open?.human && open.text.length >= PART_MIN_CHARS) {
      const { text, startedAt, endedAt, project } = open;
      sources.push({ kind: "agent", externalId, part, project, title, startedAt, endedAt, text });
    }
  };
  for (const line of linesFrom(file, start)) {
    end = line.end;
    if (line.raw.includes('"type":"ai-title"')) {
      try { title = String(JSON.parse(line.raw).aiTitle || "").slice(0, 200) || title; } catch { /* строка битая */ }
      continue;
    }
    // Вывод команд — почти весь объём журнала, его даже не разбираем.
    if (!line.raw.includes('"type":"user"') && !line.raw.includes('"type":"assistant"')) continue;
    if (line.raw.includes('"type":"tool_result"')) continue;
    let entry;
    try { entry = JSON.parse(line.raw); } catch { continue; }
    // sdk-* — запуски из скриптов и дроны: человека там нет.
    if (String(entry.entrypoint ?? "").startsWith("sdk")) continue;
    if (!(Date.parse(entry.timestamp) >= since)) continue;
    if (entry.cwd && isExcluded(entry.cwd, settings.exclude)) continue;
    const text = messageText(entry);
    if (!text) continue;
    const human = entry.type === "user";
    const said = human ? `Человек: ${clip(text, 4_000, 2_000)}` : `Агент: ${clip(text, 700, 900)}`;
    if (open && open.text.length + said.length > PART_CHARS) {
      close();
      part += 1;
      open = null;
    }
    if (!open) {
      start = line.start;
      open = { text: said, startedAt: entry.timestamp, endedAt: entry.timestamp, human, project: projectName(entry.cwd) };
    } else {
      open.text += `\n\n${said}`;
      open.endedAt = entry.timestamp;
      open.human ||= human;
    }
  }
  close();
  // Ничего не открыто — читать заново нечего.
  return { sources, mark: { start: open ? start : end, part, title, end } };
}

const projects = new Map();
function projectName(cwd) {
  if (!cwd) return null;
  if (!projects.has(cwd)) projects.set(cwd, projectOf(cwd) || null);
  return projects.get(cwd);
}

function journals() {
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || process.env.USERPROFILE || homedir(), ".claude"), "projects");
  if (!existsSync(root)) return [];
  const files = [];
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    for (const name of readdirSync(join(root, dir.name))) {
      if (name.endsWith(".jsonl")) files.push(join(root, dir.name, name));
    }
  }
  return files;
}

async function refusal(res) {
  const body = await res.json().catch(() => ({}));
  return new Error(body.message || `Taskless ответил ${res.status}`);
}

/** Разговор, который сервер не принял сам по себе, пропускаем: иначе он запер бы остальные. */
async function send(sources) {
  let sent = 0;
  for (let i = 0; i < sources.length; i += BATCH) {
    const batch = sources.slice(i, i + BATCH);
    const res = await post("sources", { sources: batch }, POST_TIMEOUT_MS);
    if (res.ok) sent += batch.length;
    else if (res.status !== 400) throw await refusal(res);
    else if (batch.length > 1) for (const one of batch) sent += await send([one]);
  }
  return sent;
}

async function sync(settings, state) {
  // Дату включения сдвинули назад: пройденное надо перечитать, повторы сервер узнает сам.
  if (state.since !== settings.since) Object.assign(state, { since: settings.since, files: {} });
  const since = Date.parse(settings.since);
  let sent = 0;
  for (const file of journals()) {
    let stat;
    try { stat = statSync(file); } catch { continue; }
    let mark = state.files[file];
    if (stat.mtimeMs < since || (mark && mark.size === stat.size)) continue;
    // Файл стал короче — это уже другой журнал.
    if (mark && stat.size < mark.end) mark = undefined;
    const next = readParts(file, mark, settings);
    sent += await send(next.sources);
    state.files[file] = { ...next.mark, size: stat.size };
    writePrivate(stateFile(), JSON.stringify(state));
  }
  for (const file of Object.keys(state.files)) if (!existsSync(file)) delete state.files[file];
  return sent;
}

/** Ответ модели или null. Инструментов, плагинов и настроек у неё нет: только текст. */
function askClaude(model, prompt, text) {
  const env = { ...process.env, TASKLESS_MEMORY_WORK: "1" };
  // Следы сессии, из которой нас запустили: с ними claude считает себя вложенным.
  for (const key of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_SESSION_ID"]) delete env[key];
  return new Promise((done) => {
    const child = spawn("claude", [
      "-p", "--model", model, "--output-format", "json", "--tools", "", "--strict-mcp-config",
      "--setting-sources", "", "--no-session-persistence", "--system-prompt", prompt,
    ], { cwd: memoryDir(), env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), CLAUDE_TIMEOUT_MS);
    const finish = (code) => {
      clearTimeout(timer);
      try {
        const res = JSON.parse(out);
        done(code === 0 && !res.is_error && typeof res.result === "string" ? res.result : null);
      } catch { done(null); }
    };
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.stdin.on("error", () => {});
    child.on("error", () => finish(1));
    child.on("close", finish);
    child.stdin.end(text);
  });
}

async function work(settings, state) {
  let notes = 0;
  for (let i = 0; i < PORTIONS; i++) {
    // Компьютер занят — разберём в другой раз. В Windows loadavg всегда 0.
    if (loadavg()[0] > cpus().length || !readSettings()) break;
    const res = await post("portion", {}, POST_TIMEOUT_MS);
    if (res.status === 204) break;
    if (!res.ok) throw await refusal(res);
    const portion = await res.json();
    const answer = await askClaude(settings.model, portion.prompt, portion.text);
    const path = `portion/${encodeURIComponent(portion.token)}`;
    if (answer === null) {
      // Лимит, нет входа или нет сети: порцию вернуть целой, подписку час не трогать.
      state.pauseUntil = Date.now() + PAUSE_MS;
      await post(path, { release: true }, POST_TIMEOUT_MS);
      throw new Error("claude не ответил: лимит подписки или нет входа. Попробуем через час");
    }
    const saved = await post(path, { answer }, POST_TIMEOUT_MS);
    // 404 — разговор за это время обновился, его разберут заново.
    if (!saved.ok && saved.status !== 404) throw await refusal(saved);
    if (saved.ok) notes += (await saved.json()).notes ?? 0;
  }
  return notes;
}

/** force — человек позвал сам: не ждём пяти минут и паузы после сбоя. */
export async function runWork({ force = false } = {}) {
  const settings = readSettings();
  if (!settings) return { skipped: "off" };
  if (!takeLock()) return { skipped: "busy" };
  const last = { at: new Date().toISOString(), sent: 0, notes: 0, error: null };
  try {
    // Состояние читаем под замком: прежний процесс мог его только что записать.
    const state = readState();
    if (!force && Date.now() - Date.parse(state.last?.at ?? 0) < EVERY_MS) return { skipped: "recent" };
    try {
      last.sent = await sync(settings, state);
      if (force || !(state.pauseUntil > Date.now())) {
        delete state.pauseUntil;
        last.notes = await work(settings, state);
      }
    } catch (error) {
      last.error = error.name === "TimeoutError" || error.message === "fetch failed" ? "Taskless не отвечает" : error.message;
    }
    state.last = last;
    writePrivate(stateFile(), JSON.stringify(state));
    return last;
  } finally {
    try { unlinkSync(lockFile()); } catch { /* уже снят */ }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await runWork().catch(() => {});
  process.exit(0);
}
