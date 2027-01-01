#!/usr/bin/env node
// Личная память Taskless на компьютере человека: `tl memory on|off|status` и то, что
// зовёт hooks/memory.sh. Только node:*, как tl.mjs. До `on` этот файл никуда не ходит.

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_API = "https://taskless.ru/api";
// Хук человек ждёт перед каждым ответом агента: не успели — работаем без памяти.
const RECALL_TIMEOUT_MS = 3_000;
const MAX_CHARS = 9_000;
// Короче — «да давай»: о чём речь, видно только из прошлого ответа агента.
const SHORT_PROMPT = 60;

export function configDir() {
  return join(home(), ".config", "taskless");
}
export const memoryDir = () => join(configDir(), "memory");
// Этот же файл проверяет hooks/memory.sh, прежде чем запускать node.
const settingsFile = () => join(memoryDir(), "on.json");

/** Настройки или null: память на этом компьютере выключена. */
export function readSettings() {
  try {
    const s = JSON.parse(readFileSync(settingsFile(), "utf8"));
    return { since: String(s.since), exclude: Array.isArray(s.exclude) ? s.exclude.map(String) : [], model: String(s.model || "sonnet") };
  } catch {
    return null;
  }
}

export function writePrivate(file, data) {
  mkdirSync(memoryDir(), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, file);
}

// Адрес и ключ берём там же, где tl.mjs: его функции не вынести, он живёт одним файлом.
function apiBase() {
  let raw = DEFAULT_API;
  try {
    raw = readFileSync(join(configDir(), "api-url"), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0].trim() || DEFAULT_API;
  } catch { /* файла нет — обычный адрес */ }
  const url = new URL(raw);
  const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash) throw new Error("адрес API с логином или хвостом");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("адрес API только https");
  return raw.replace(/\/+$/, "");
}

function authorization() {
  const key = join(configDir(), "tl-key");
  if (existsSync(key)) {
    const token = readFileSync(key, "utf8").trim();
    if (token) return `Bearer ${token}`;
  }
  const helper = join(configDir(), "mcp-headers");
  if (!existsSync(helper)) return null;
  const res = spawnSync("sh", [helper], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const value = JSON.parse(res.stdout).Authorization;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/** POST в память. Редирект не следуем: ключ уехал бы на чужой хост. */
export async function post(path, body, timeoutMs) {
  const auth = authorization();
  if (!auth) throw new Error("нет ключа Taskless: выполните tl login");
  return fetch(`${apiBase()}/memory/personal/${path}`, {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

const home = () => process.env.HOME || process.env.USERPROFILE || homedir();

/** Имя проекта: репозиторий, а без него папка. Одинаково при записи и при вопросе. Домашняя папка — не проект. */
export function projectOf(cwd) {
  if (resolve(cwd) === resolve(home())) return "";
  const res = spawnSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"] });
  const url = res.status === 0 ? String(res.stdout).trim().replace(/\/+$/, "") : "";
  return (url ? url.split(/[/:]/).pop().replace(/\.git$/, "") : basename(cwd)).slice(0, 120);
}

export function isExcluded(cwd, exclude) {
  const here = resolve(cwd);
  return exclude.some((dir) => here === resolve(dir) || here.startsWith(resolve(dir) + sep));
}

/** Текст сообщения без служебных вставок. Пусто — это не слова человека или агента. */
export function messageText(line) {
  if (line.isSidechain || line.isMeta || line.isCompactSummary) return "";
  if (line.type !== "user" && line.type !== "assistant") return "";
  if (line.type === "user" && line.origin && line.origin.kind !== "human") return "";
  let content = line.message?.content;
  if (Array.isArray(content)) {
    if (content.some((b) => b?.type === "tool_result")) return "";
    content = content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  }
  if (typeof content !== "string") return "";
  const text = content.replace(/<(system-reminder|task-notification|command-[\w-]+|local-command[\w-]*)[^>]*>[\s\S]*?<\/\1>/g, "").trim();
  return /^(This session is being continued|\[Request interrupted|Caveat:|\[SYSTEM NOTIFICATION|Base directory for this skill)/.test(text) ? "" : text;
}

/** Конец последнего ответа агента. Читаем только хвост файла: журнал бывает в сотни мегабайт. */
function lastAnswer(transcript) {
  let fd;
  try {
    fd = openSync(transcript, "r");
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 256 * 1024));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    for (const raw of buf.toString("utf8").split("\n").reverse()) {
      if (!raw.includes('"type":"assistant"')) continue;
      let line;
      try { line = JSON.parse(raw); } catch { continue; }
      const text = line.type === "assistant" ? messageText(line) : "";
      if (text) return text.slice(-600);
    }
  } catch { /* журнала нет — спросим одними словами человека */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return "";
}

/** Хук UserPromptSubmit. Любая беда — молчим: память не повод задержать человека. */
async function hookPrompt(input) {
  const settings = readSettings();
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  // «/команда» и «!команда» — не вопрос к агенту, «<…>» — уведомление, а не человек.
  if (!settings || !prompt || /^[/!<]/.test(prompt)) return;
  const cwd = input.cwd || process.cwd();
  if (isExcluded(cwd, settings.exclude)) return;
  const before = prompt.length < SHORT_PROMPT && input.transcript_path ? lastAnswer(input.transcript_path) : "";
  const project = projectOf(cwd);
  // Разговор Less сервер знает под его собственным именем, а не под номером сессии агента.
  const sessionId = process.env.TASKLESS_LESS_TALK || (input.session_id ? String(input.session_id) : "");
  const res = await post("recall", {
    query: [prompt.slice(0, 4_000), before].filter(Boolean).join("\n"),
    ...(project ? { project } : {}),
    ...(sessionId ? { sessionId } : {}),
    maxChars: MAX_CHARS,
  }, RECALL_TIMEOUT_MS);
  const text = res.ok ? await res.text() : "";
  if (!text.startsWith("## ")) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }));
}

/** Хук Stop: отправку и разбор ведёт отдельный процесс, человек его не ждёт. */
function hookStop() {
  const script = fileURLToPath(new URL("./memory-work.mjs", import.meta.url));
  spawn(process.execPath, [script], { cwd: memoryDir(), detached: true, windowsHide: true, stdio: "ignore" }).unref();
}

async function workNow() {
  const res = await (await import("./memory-work.mjs")).runWork({ force: true });
  if (res.skipped === "off") return describe(null);
  if (res.skipped) return "Память уже разбирается, подождите пару минут.";
  if (res.error) throw new Error(res.error);
  return lastRun(res);
}

const lastRun = (last) => `Частей разговоров отправлено: ${last.sent}, записей добавлено: ${last.notes}.`;

/** Что было в прошлый раз. Сбой показываем здесь: фоновому процессу сказать о нём некому. */
function describeLast() {
  let last;
  try { last = JSON.parse(readFileSync(join(memoryDir(), "state.json"), "utf8")).last; } catch { /* ещё не запускалась */ }
  if (!last) return "Ещё ничего не отправлялось.";
  const at = new Date(last.at).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
  return `Последний раз ${at}. ${last.error ? `Не получилось: ${last.error}.` : lastRun(last)}`;
}

function turnOn(args) {
  const old = readSettings();
  const settings = { since: old?.since ?? new Date().toISOString(), exclude: old?.exclude ?? [], model: old?.model ?? "sonnet" };
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!value) throw new Error(`${args[i]} ждёт значение`);
    if (args[i] === "--since") {
      if (Number.isNaN(Date.parse(value))) throw new Error("--since ждёт дату, например 2027-01-01");
      settings.since = new Date(value).toISOString();
    } else if (args[i] === "--exclude") settings.exclude = [...new Set([...settings.exclude, resolve(value)])];
    else if (args[i] === "--model") settings.model = value;
    else throw new Error(`неизвестный флаг ${args[i]}`);
  }
  writePrivate(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`);
  return describe(settings);
}

function describe(settings) {
  if (!settings) return "Память на этом компьютере выключена. Включить: tl memory on";
  return [
    `Память на этом компьютере включена. Разговоры отправляются с ${settings.since.slice(0, 10)}.`,
    `Не отправляются из папок: ${settings.exclude.join(", ") || "таких нет"}.`,
    `Разбирает ваш агент, модель ${settings.model}.`,
  ].join("\n");
}

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const USAGE = "использование: tl memory on [--since <дата>] [--exclude <папка>] [--model <модель>] | off | status | now";

export async function main([command, ...args]) {
  if (command === "hook-prompt") {
    // Код 0 всегда: ненулевой Claude Code показал бы человеку как ошибку.
    await readInput().then(hookPrompt).catch(() => {});
    return 0;
  }
  if (command === "hook-stop") {
    try { if (readSettings()) hookStop(); } catch { /* в другой раз */ }
    return 0;
  }
  try {
    if (command === "on") console.log(turnOn(args));
    else if (command === "off") {
      if (existsSync(settingsFile())) unlinkSync(settingsFile());
      console.log(describe(null));
    } else if (command === "status") {
      const settings = readSettings();
      console.log(settings ? `${describe(settings)}\n${describeLast()}` : describe(null));
    } else if (command === "now") console.log(await workNow());
    else throw new Error(USAGE);
    return 0;
  } catch (error) {
    console.error(`tl memory: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // exit, а не exitCode: недождавшийся fetch не должен держать хук.
  process.exit(await main(process.argv.slice(2)));
}
