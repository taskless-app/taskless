#!/usr/bin/env node
// tl — консольный клиент Taskless MCP. Один файл, только node:*:
// connect.sh скачает его людям без плагина, рядом не будет node_modules.
// Подкоманды — таблица commands внизу. login — задача MCP-157.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir, hostname, release } from "node:os";
import { dirname, join } from "node:path";

// Версия зашита: файла плагина рядом может не быть. Тест сверяет её с
// .claude-plugin/plugin.json.
const VERSION = "0.5.0";
const DEFAULT_API = "https://taskless.ru/api";
const USAGE = "использование: tl tools | tl schema <тул> | tl call <тул> <json|-> [--text] | tl login [--url <база>] [--force] | tl --help";
// Справка короче 30 строк: агент читает её в контекст.
const HELP = `tl — Taskless из скрипта, рядом с jq, gh и git

  tl tools                         имена тулов, по одному в строке
  tl schema <тул>                  аргументы одного тула
  tl call <тул> <json|-> [--text]  вызов; без --text — JSON без ключа display
  tl login [--url <база>] [--force]  ключ устройства, если его ещё нет
  tl memory on|off|status|now      личная память на этом компьютере

цикл по слагам:
  tl call list_tasks '{"workspaceId":"w"}' | jq -r '.tasks[].slug' | while read -r slug; do
    tl call get_task "{\\"id\\":\\"$slug\\"}"
  done

задача и PR в одном скрипте:
  slug=$(tl call create_task '{"title":"…","workspaceId":"w"}' | jq -r .task.slug)
  git checkout -b "$slug"
  gh pr create --title "$slug" --body "$slug"`;
const NO_KEY = "нет ключа Taskless: выполните tl login";
const SANDBOX = "если агент запущен в песочнице без сети, разрешите команде выход в сеть";

function finish(code, stdout, stderr) {
  if (stderr) writeSync(2, stderr.endsWith("\n") ? stderr : `${stderr}\n`);
  if (stdout) writeSync(1, stdout.endsWith("\n") ? stdout : `${stdout}\n`);
  process.exit(code);
}

function fail(code, message) {
  finish(code, "", message);
}

function configDir() {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  return join(home, ".config", "taskless");
}

// Первая строка ~/.config/taskless/api-url — та же база, что у хука
// hooks/session-start.sh: без файла https://taskless.ru/api, запрос <база>/mcp.
// В файле /api уже есть (white-label и дефолт хука). Клеить ещё /api/mcp
// даёт /api/api/mcp: Caddy срезает один /api, сервер слушает /mcp, ответ 404.
// Пустая строка — тот же дефолт. Хвост / срезаем, чтобы не вышло //mcp.
// http только на петле, без логина в адресе (PRJ2-111).
function checkApiBase(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(2, "tl: адрес API не разобран");
  }
  if (url.username || url.password) fail(2, "tl: в адресе API не должно быть логина");
  // ? и # нельзя клеить с /oauth: хвост уходит в query, а пустые search/hash
  // у URL пропадают, хотя знак в строке остаётся. Режем до записи файла.
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    fail(2, "tl: в адресе API не должно быть ? и #");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    fail(2, `tl: адрес API только https, кроме петли (http://127.0.0.1, http://localhost): ${url.host}`);
  }
  return raw.replace(/\/+$/, "");
}

function readApiBase() {
  const file = join(configDir(), "api-url");
  let raw = DEFAULT_API;
  if (existsSync(file)) {
    const line = readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0].trim();
    if (line) raw = line;
  }
  return checkApiBase(raw);
}

// Запуск и разбор helper — как в connect/plugin-headers.mjs. Там пустой объект и
// код 0, чтобы Claude Code не терял OAuth. Свой файл ключа эта функция не
// читает: его выбирает authHeaders. Отказ — null, код 3 ставит rpc. Иначе
// второй запуск helper внутри подсказки неизвестного тула подменит код 1.
function userHeaders() {
  const windows = process.platform === "win32";
  const helper = join(configDir(), windows ? "mcp-headers.ps1" : "mcp-headers");
  if (!existsSync(helper)) return null;
  const opts = { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 8000, windowsHide: true };
  const result = windows
    ? spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], opts)
    : spawnSync("sh", [helper], opts);
  if (result.error || result.status !== 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout).replace(/^\uFEFF/, "").trim());
  } catch {
    return null;
  }
  const ok = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    && Object.values(parsed).every((value) => typeof value === "string");
  if (!ok) return null;
  return parsed;
}

function readTlKey() {
  const file = join(configDir(), "tl-key");
  if (!existsSync(file)) return "";
  return readFileSync(file, "utf8").replace(/[\r\n]/g, "");
}

// Свой файл важнее helper: старый mcp-headers не перекрывает ключ этого входа.
function authHeaders() {
  const token = readTlKey();
  if (token) return { Authorization: `Bearer ${token}` };
  return userHeaders();
}

const OWN_HEADERS = new Set(["content-type", "accept", "x-taskless-data", "user-agent"]);

function requestHeaders(fromHelper) {
  const headers = {};
  for (const [name, value] of Object.entries(fromHelper)) {
    if (OWN_HEADERS.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  headers["Content-Type"] = "application/json";
  headers.Accept = "application/json, text/event-stream";
  headers["X-Taskless-Data"] = "full";
  headers["User-Agent"] = `taskless-tl/${VERSION}`;
  return headers;
}

function parseArguments(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    fail(2, "tl: аргументы — не JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(2, "tl: аргументы — JSON-объект");
  return value;
}

function textFromContent(content) {
  if (!Array.isArray(content)) return "";
  const lines = [];
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") lines.push(part.text);
  }
  return lines.join("\n");
}

// Скрипту — данные, не текст для модели. Ключ data (старая форма и не-объект,
// в том числе null) печатаем как есть. Нет ключа — живой сервер разложил объект
// рядом с display (toolResultToCallResult). Ключ display в строку не кладём.
// Нет объекта — текст content.
function selectOutput(result, textMode) {
  if (textMode) return textFromContent(result.content);
  const structured = result.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    if (Object.prototype.hasOwnProperty.call(structured, "data")) return JSON.stringify(structured.data);
    const data = {};
    for (const key of Object.keys(structured)) {
      if (key !== "display") data[key] = structured[key];
    }
    return JSON.stringify(data);
  }
  return textFromContent(result.content);
}

function parseSse(text) {
  const messages = [];
  let data = [];
  const flush = () => {
    if (data.length === 0) return;
    const raw = data.join("\n").trim();
    data = [];
    if (!raw) return;
    try {
      messages.push(JSON.parse(raw));
    } catch {
      // не JSON — не кадр RPC (комментарий : keepalive сюда не попадает)
    }
  };
  for (const line of text.split(/\r?\n/)) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      data.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  flush();
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message && typeof message === "object" && ("result" in message || "error" in message)) return message;
  }
  if (messages.length === 0) throw new Error("пусто");
  return messages[messages.length - 1];
}

function parseResponse(contentType, text) {
  if (contentType.toLowerCase().includes("text/event-stream")) return parseSse(text);
  const trimmed = text.trim();
  if (!trimmed) throw new Error("пусто");
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(trimmed);
  return parseSse(text);
}

// fetch пишет «fetch failed», причина — в cause (ECONNREFUSED, протухший сертификат).
function errorText(error) {
  const cause = error && typeof error === "object" ? error.cause : undefined;
  if (cause && typeof cause === "object" && typeof cause.message === "string" && cause.message) return cause.message;
  if (error && typeof error === "object" && typeof error.message === "string") return error.message;
  return "";
}

function networkMessage(url, error) {
  const reason = errorText(error);
  const detail = reason ? ` (${reason})` : "";
  return `${url}: нет соединения${detail}\n${SANDBOX}`;
}

// Не выходит сам: подсказка имён при неизвестном туле не должна превращать
// код 1 в код 2 или 3, если второй запрос (tools/list или ключ) не удался.
// Таймаута на POST нет: swarm_wait_event ждёт минутами. Редирект не следуем —
// Bearer уехал бы на чужой хост.
async function rpc(method, params) {
  const url = `${readApiBase()}/mcp?role=full`;
  const fromHelper = authHeaders();
  if (!fromHelper) return { url, fail: { code: 3, message: NO_KEY } };
  const headers = requestHeaders(fromHelper);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  let response;
  try {
    response = await fetch(url, { method: "POST", headers, body, redirect: "manual" });
  } catch (error) {
    return { url, fail: { code: 2, message: networkMessage(url, error) } };
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    return { url, fail: { code: 2, message: networkMessage(url, error) } };
  }
  if (!response.ok) return { url, fail: { code: 2, message: `${url}: HTTP ${response.status}` } };
  let parsed;
  try {
    parsed = parseResponse(response.headers.get("content-type") ?? "", text);
  } catch {
    return { url, fail: { code: 2, message: `${url}: не разобрал ответ` } };
  }
  if (!parsed || typeof parsed !== "object") return { url, fail: { code: 2, message: `${url}: не разобрал ответ` } };
  if (parsed.error) {
    const message = parsed.error && typeof parsed.error.message === "string" && parsed.error.message
      ? parsed.error.message
      : "ошибка MCP";
    return { url, fail: { code: 2, message: `${url}: ${message}` } };
  }
  if (!("result" in parsed) || !parsed.result || typeof parsed.result !== "object") {
    return { url, fail: { code: 2, message: `${url}: не разобрал ответ` } };
  }
  return { url, result: parsed.result };
}

function unwrap(outcome) {
  if (outcome.fail) fail(outcome.fail.code, outcome.fail.message);
  return outcome.result;
}

// Имя приходит из argv как есть. Перевод строки в stderr выглядел бы как
// ещё одно «похожее» имя, поэтому такое имя отвергаем до запроса.
function assertToolName(name) {
  if (typeof name !== "string" || !name || /[\r\n]/.test(name)) fail(2, "tl: имя тула — одна строка");
}

function toolNames(result) {
  if (!result || !Array.isArray(result.tools)) return [];
  const names = [];
  for (const tool of result.tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name || /[\r\n]/.test(tool.name)) continue;
    names.push(tool.name);
  }
  return names;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  if (n > 80 || m > 80) return 81;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j += 1) prev[j] = j;
  for (let i = 1; i <= n; i += 1) {
    const next = new Array(m + 1);
    next[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      next[j] = Math.min(next[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = next;
  }
  return prev[m];
}

// Префикс имени или кусок между «_» ближе инфикса («get» внутри «forget»).
function nameBoundary(needle, hay) {
  if (hay.startsWith(needle) || needle.startsWith(hay)) return true;
  const parts = hay.split("_");
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].startsWith(needle)) return true;
  }
  return false;
}

// До трёх близких имён. Дальние не печатаем: три случайных тула агент
// примет за подсказку и позовёт не то. Порог — max(2, треть длины запроса).
// Подстрока только пускает в порог, и только если короткая сторона не короче 3.
// Сортировка — сырое расстояние, не схлопнутая в 1 подстрока.
function similarNames(want, names) {
  const needle = want.toLowerCase();
  const limit = Math.max(2, Math.floor(needle.length / 3));
  const scored = [];
  const seen = new Set();
  for (const name of names) {
    if (name === want || seen.has(name)) continue;
    seen.add(name);
    const hay = name.toLowerCase();
    const distance = levenshtein(needle, hay);
    const shorter = Math.min(needle.length, hay.length);
    const substring = shorter >= 3 && (hay.includes(needle) || needle.includes(hay));
    if (distance > limit && !substring) continue;
    const place = nameBoundary(needle, hay) ? 0 : 1;
    scored.push({ name, distance, place });
  }
  scored.sort((a, b) => a.place - b.place || a.distance - b.distance || a.name.localeCompare(b.name));
  return scored.slice(0, 3).map((item) => item.name);
}

async function similarToolNames(want) {
  const outcome = await rpc("tools/list", {});
  if (outcome.fail || outcome.result.isError === true) return [];
  return similarNames(want, toolNames(outcome.result));
}

// «т.е.», «т.ч.», «т.п.» — точка аббревиатуры, не конец фразы.
function isRuAbbrevDot(flat, index) {
  if (index < 3 || flat[index - 2] !== ".") return false;
  const mark = flat[index - 3].toLowerCase();
  const letter = flat[index - 1].toLowerCase();
  if (mark !== "т") return false;
  return (letter >= "а" && letter <= "я") || letter === "ё";
}

// Описание поля в schema длиннее 160 знаков агент не дочитывает: режем
// первое предложение (или всю строку, если точки нет) и ставим «…».
const SENTENCE_MAX = 160;

function clipSentence(text) {
  const chars = Array.from(text);
  if (chars.length <= SENTENCE_MAX) return text;
  return `${chars.slice(0, SENTENCE_MAX - 1).join("")}…`;
}

function firstSentence(text) {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  // Конец — .!? перед пробелом или концом строки, даже если дальше строчная,
  // цифра или high+. Точка аббревиатуры фразу не кончает и перед заглавной.
  for (let i = 0; i < flat.length; i += 1) {
    const ch = flat[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    const next = flat[i + 1];
    if (next !== undefined && next !== " ") continue;
    if (ch === "." && isRuAbbrevDot(flat, i)) continue;
    return clipSentence(flat.slice(0, i + 1).trim());
  }
  return clipSentence(flat);
}

// Вложенный object — одно слово: внутренние поля в строку не попадают.
// anyOf/oneOf склеиваем типы веток; пустая ветка ({}) типом не считается.
function typeName(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return "any";
  if (Array.isArray(schema.type)) {
    const parts = schema.type.filter((item) => typeof item === "string" && item);
    if (parts.length) return parts.join("|");
  }
  if (schema.type === "object" || (schema.type === undefined && schema.properties && typeof schema.properties === "object")) {
    return "object";
  }
  if (typeof schema.type === "string" && schema.type) return schema.type;
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null;
  if (branches) {
    const parts = [];
    for (const branch of branches) {
      const name = typeName(branch);
      if (name !== "any" && !parts.includes(name)) parts.push(name);
    }
    if (parts.length) return parts.join("|");
  }
  if (Array.isArray(schema.enum)) return "string";
  return "any";
}

function enumText(schema) {
  const values = Array.isArray(schema.enum)
    ? schema.enum
    : schema.type === "array" && schema.items && typeof schema.items === "object" && !Array.isArray(schema.items) && Array.isArray(schema.items.enum)
      ? schema.items.enum
      : null;
  if (!values || values.length === 0) return "";
  return values.map((value) => (value === null || value === undefined ? "null" : String(value))).join("|");
}

function fieldLine(name, schema, required) {
  const parts = [name, typeName(schema), required ? "обязательно" : "необязательно"];
  const values = enumText(schema);
  if (values) parts.push(values);
  const sentence = typeof schema.description === "string" ? firstSentence(schema.description) : "";
  if (sentence) parts.push(sentence);
  return parts.join(" ");
}

function formatTool(tool) {
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return "";
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return "";
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((item) => typeof item === "string") : []);
  const lines = [];
  for (const [name, field] of Object.entries(properties)) {
    if (/[\r\n]/.test(name)) continue;
    const body = field && typeof field === "object" && !Array.isArray(field) ? field : {};
    lines.push(fieldLine(name, body, required.has(name)));
  }
  return lines.join("\n");
}

async function callTool(args, textMode) {
  if (args.length !== 2) fail(2, USAGE);
  const [tool, raw] = args;
  assertToolName(tool);
  const jsonText = raw === "-" ? readFileSync(0, "utf8") : raw;
  const argumentsValue = parseArguments(jsonText);
  const result = unwrap(await rpc("tools/call", { name: tool, arguments: argumentsValue }));
  if (result.isError === true) {
    const message = textFromContent(result.content) || "ошибка";
    // Живой сервер отвечает так на незарегистрированное имя. Список берём
    // вторым запросом, чтобы обычный call не платил лишний круг.
    if (message.startsWith("Unknown tool:")) {
      const similar = await similarToolNames(tool);
      finish(1, "", similar.length ? `${message}\n${similar.join("\n")}` : message);
    }
    finish(1, "", message);
  }
  // Печатаем только целый ответ: обрыв тела сюда не доходит.
  finish(0, selectOutput(result, textMode), "");
}

async function toolsCommand(args) {
  if (args.length !== 0) fail(2, USAGE);
  const outcome = await rpc("tools/list", {});
  const result = unwrap(outcome);
  if (result.isError === true) finish(1, "", textFromContent(result.content) || "ошибка");
  if (!Array.isArray(result.tools)) fail(2, `${outcome.url}: не разобрал ответ`);
  finish(0, toolNames(result).join("\n"), "");
}

async function schemaCommand(args) {
  if (args.length !== 1) fail(2, USAGE);
  assertToolName(args[0]);
  const name = args[0];
  const outcome = await rpc("tools/list", {});
  const result = unwrap(outcome);
  if (result.isError === true) finish(1, "", textFromContent(result.content) || "ошибка");
  if (!Array.isArray(result.tools)) fail(2, `${outcome.url}: не разобрал ответ`);
  const tool = result.tools.find((item) => item && item.name === name);
  if (!tool) {
    const similar = similarNames(name, toolNames(result));
    finish(1, "", [`неизвестный тул ${name}`, ...similar].join("\n"));
  }
  finish(0, formatTool(tool), "");
}

const commands = {
  call: callTool,
  tools: toolsCommand,
  schema: schemaCommand,
};

const OS_RE = /^[0-9A-Za-z .()_-]{1,32}$/;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

// Временный файл в том же каталоге и rename: обрыв не оставляет обрезок.
// Пишем сам путь. Связку и симлинк не ведём: ключ только в tl-key.
function writeAtomic(file, data, mode) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, "w", mode);
  try {
    const buf = Buffer.from(data, "utf8");
    let offset = 0;
    while (offset < buf.length) offset += writeSync(fd, buf, offset, buf.length - offset);
    fchmodSync(fd, mode);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* временный файл уже не нужен */ }
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* rename забрал файл */ }
    throw error;
  }
  chmodSync(file, mode);
}

function ensureConfigDir() {
  const dir = configDir();
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  return dir;
}

// --url меняет только первую строку: хвост (комментарий, вторая база) остаётся.
function writeApiUrl(base) {
  ensureConfigDir();
  const file = join(configDir(), "api-url");
  let tail = "\n";
  if (existsSync(file)) {
    const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const nl = text.search(/\r?\n/);
    tail = nl >= 0 ? text.slice(nl) : "\n";
  }
  writeAtomic(file, base + tail, 0o644);
}

function writeTlKey(token) {
  ensureConfigDir();
  writeAtomic(join(configDir(), "tl-key"), `${token}\n`, 0o600);
}

function alreadyLoggedIn() {
  if (readTlKey()) return true;
  return Boolean(userHeaders());
}

// tldev_ + base64url.
function isSafeToken(token) {
  return typeof token === "string" && /^[A-Za-z0-9_-]{1,4096}$/.test(token);
}

function cleanName(raw) {
  const text = String(raw || "")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cut = Array.from(text).slice(0, 64).join("");
  return cut || "computer";
}

function detectDeviceName() {
  if (process.env.TASKLESS_DEVICE_NAME) return cleanName(process.env.TASKLESS_DEVICE_NAME);
  const short = spawnSync("hostname", ["-s"], { encoding: "utf8", timeout: 2000, windowsHide: true });
  if (short.status === 0 && String(short.stdout || "").trim()) return cleanName(short.stdout);
  const full = spawnSync("hostname", [], { encoding: "utf8", timeout: 2000, windowsHide: true });
  if (full.status === 0 && String(full.stdout || "").trim()) return cleanName(full.stdout);
  return cleanName(hostname() || "computer");
}

function detectOsVersion() {
  let ver = process.env.TASKLESS_OS_VERSION || "";
  if (!ver) {
    if (process.platform === "darwin") {
      const got = spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 2000, windowsHide: true });
      if (got.status === 0) ver = String(got.stdout || "").trim();
    } else {
      ver = release();
    }
  }
  return OS_RE.test(ver) ? ver : "";
}

function devicePayload() {
  const payload = {
    client_id: "taskless-device",
    device_name: detectDeviceName(),
    agents: [],
    client_version: VERSION,
  };
  const plat = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : process.platform === "win32" ? "windows" : "";
  if (plat) payload.platform = plat;
  const osVersion = detectOsVersion();
  if (osVersion) payload.os_version = osVersion;
  return payload;
}

function digits(value) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).replace(/[^0-9]/g, "");
  if (!text) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

function oneLine(value) {
  if (value === undefined || value === null) return "";
  return String(value).replace(/[\r\n]/g, "").trim();
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function postJson(url, payload) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    });
  } catch (error) {
    return { fail: { code: 2, message: networkMessage(url, error) } };
  }
  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    return { fail: { code: 2, message: networkMessage(url, error) } };
  }
  let body = {};
  const trimmed = text.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
      else if (response.ok) return { fail: { code: 2, message: `${url}: не разобрал ответ` } };
    } catch {
      if (response.ok) return { fail: { code: 2, message: `${url}: не разобрал ответ` } };
    }
  }
  const retry = response.headers.get("retry-after") || "";
  return { status: response.status, retry, body };
}

async function deviceLogin(base) {
  const startUrl = `${base}/oauth/device_authorization`;
  const started = await postJson(startUrl, devicePayload());
  if (started.fail) fail(started.fail.code, started.fail.message);
  if (started.status !== 200) fail(2, `${startUrl}: HTTP ${started.status}`);
  const deviceCode = oneLine(started.body.device_code);
  const userCode = oneLine(started.body.user_code);
  if (!deviceCode || !userCode) fail(2, `Не получил код подключения (HTTP ${started.status}).`);
  const uri = oneLine(started.body.verification_uri_complete) || `https://taskless.ru/connect?code=${userCode}`;
  // Адрес — до опроса: человек подтверждает, пока процесс ещё ждёт.
  writeSync(1, `Код подключения: ${userCode}\n${uri}\n`);
  const intervalGiven = Object.prototype.hasOwnProperty.call(started.body, "interval") ? digits(started.body.interval) : null;
  let interval = intervalGiven === null ? 5 : intervalGiven;
  const expiresGiven = Object.prototype.hasOwnProperty.call(started.body, "expires_in") ? digits(started.body.expires_in) : null;
  const expires = expiresGiven === null ? 600 : expiresGiven;
  const deadline = Date.now() + expires * 1000;
  const tokenUrl = `${base}/oauth/token`;
  while (true) {
    if (Date.now() >= deadline) fail(1, "Код устарел. Запустите tl login ещё раз.");
    if (interval > 0) await sleep(interval * 1000);
    const polled = await postJson(tokenUrl, {
      grant_type: DEVICE_GRANT,
      device_code: deviceCode,
      client_id: "taskless-device",
    });
    if (polled.fail) fail(polled.fail.code, polled.fail.message);
    if (polled.status === 200) {
      const token = polled.body.access_token;
      if (!isSafeToken(token)) fail(2, "Сервер не отдал ключ.");
      return token;
    }
    const error = oneLine(polled.body.error);
    if (polled.status === 400) {
      if (error === "authorization_pending") continue;
      if (error === "slow_down") {
        interval = Math.min(interval + 5, 60);
        continue;
      }
      if (error === "access_denied") fail(1, "Вход отклонён. Ключ не сохранён.");
      if (error === "expired_token") fail(1, "Код устарел. Запустите tl login ещё раз.");
      if (error === "invalid_grant") fail(1, "Код не принят. Запустите tl login ещё раз.");
      fail(1, `Не получилось войти: ${error || "неизвестная ошибка"}`);
    }
    if (polled.status === 429) {
      const wait = digits(polled.retry);
      const sec = wait === null ? 5 : wait;
      if (sec > 0) await sleep(sec * 1000);
      continue;
    }
    fail(2, `Не получилось войти (HTTP ${polled.status}).`);
  }
}

async function loginCommand(args, opts) {
  if (args.length !== 0) fail(2, USAGE);
  let base = "";
  // Кривой адрес отвергаем до сети и до файлов. Сам api-url — только после ключа.
  if (opts.url) base = checkApiBase(opts.url);
  if (!opts.force && alreadyLoggedIn()) finish(0, "Вход уже выполнен.", "");
  if (!base) base = readApiBase();
  const token = await deviceLogin(base);
  writeTlKey(token);
  if (opts.url) writeApiUrl(base);
  finish(0, "Вход подтверждён, ключ сохранён в файле ~/.config/taskless/tl-key.", "");
}

function parseCommandLine(argv) {
  const flags = [];
  const positional = [];
  let url = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--url" || arg.startsWith("--url=")) {
      const value = arg === "--url" ? argv[i + 1] : arg.slice("--url=".length);
      if (arg === "--url") i += 1;
      if (value === undefined || value === "" || value.startsWith("--")) fail(2, "tl: --url ждёт адрес API");
      if (url !== null) fail(2, "tl: --url указан дважды");
      url = value;
      flags.push("--url");
      continue;
    }
    if (arg.startsWith("--")) {
      flags.push(arg);
      continue;
    }
    positional.push(arg);
  }
  return { flags, positional, url };
}

async function main() {
  const argv = process.argv.slice(2);
  // Память живёт в соседнем файле: она нужна только с плагином, где есть хуки.
  if (argv[0] === "memory") {
    const file = new URL("./memory.mjs", import.meta.url);
    if (!existsSync(file)) fail(2, "tl: память работает с плагином Taskless, поставьте его");
    process.exit(await (await import(file.href)).main(argv.slice(1)));
  }
  if (argv.length === 0 || argv.includes("--help")) finish(0, HELP, "");
  const { flags, positional, url } = parseCommandLine(argv);
  const name = positional[0];
  if (!name) fail(2, USAGE);
  if (name === "login") {
    for (const flag of flags) {
      if (flag === "--force" || flag === "--url") continue;
      if (flag === "--text") fail(2, USAGE);
      fail(2, `tl: неизвестный флаг ${flag}`);
    }
    await loginCommand(positional.slice(1), { force: flags.includes("--force"), url });
    return;
  }
  const command = commands[name];
  if (!command) fail(2, USAGE);
  for (const flag of flags) {
    if (flag === "--text") continue;
    fail(2, `tl: неизвестный флаг ${flag}`);
  }
  if (flags.includes("--text") && name !== "call") fail(2, USAGE);
  await command(positional.slice(1), flags.includes("--text"));
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  fail(2, `tl: ${message}`);
});
