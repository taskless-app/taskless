// headersHelper плагинного MCP-сервера в Claude Code. Печатает JSON заголовков:
// X-Taskless-Kit с версией плагина и всё, что отдал постоянный helper
// ~/.config/taskless/mcp-headers[.ps1] (device key от установщика).
//
// MCP-135: версия живёт здесь, а не в статических headers .mcp.json. Claude Code
// хранит OAuth-вход MCP под ключом `имя|sha256({type, url, headers})[:16]`:
// статический заголовок с версией менял ключ при каждом обновлении плагина, и
// вход слетал. Ни команда headersHelper, ни её вывод в ключ не входят, а вывод
// Claude Code кладёт поверх статических headers и шлёт на каждом запросе.
//
// Всегда выходим с кодом 0 и печатаем хотя бы версию: при ненулевом коде или
// невалидном выводе Claude Code выбрасывает весь вывод helper'а целиком.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KIT = "X-Taskless-Kit";
const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// Claude Code берёт версию из .claude-plugin/plugin.json; корневой plugin.json —
// манифест Agent Plugins с той же версией (их равенство сторожат тесты набора).
function pluginVersion() {
  for (const rel of [".claude-plugin/plugin.json", "plugin.json"]) {
    try {
      const version = JSON.parse(readFileSync(join(pluginRoot, rel), "utf8")).version;
      if (typeof version === "string" && version.trim()) return version.trim();
    } catch {
      // нет файла или битый JSON — пробуем следующий
    }
  }
  return undefined;
}

function userHeaders() {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const windows = process.platform === "win32";
  const helper = join(home, ".config", "taskless", windows ? "mcp-headers.ps1" : "mcp-headers");
  if (!existsSync(helper)) return {};
  // Claude Code ждёт headersHelper 10 секунд и потом убивает. Свой предел меньше,
  // чтобы на зависшем helper'е версия всё равно успела уйти.
  const opts = { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", timeout: 8000, windowsHide: true };
  const result = windows
    ? spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper], opts)
    : spawnSync("sh", [helper], opts);
  if (result.error || result.status !== 0) return {};
  try {
    const parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim());
    const ok = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && Object.values(parsed).every((v) => typeof v === "string");
    return ok ? parsed : {};
  } catch {
    return {};
  }
}

// Имена заголовков без учёта регистра: чужой x-taskless-kit не должен уйти вторым значением.
const headers = Object.fromEntries(
  Object.entries(userHeaders()).filter(([name]) => name.toLowerCase() !== KIT.toLowerCase()),
);
const version = pluginVersion();
if (version) headers[KIT] = version;
process.stdout.write(`${JSON.stringify(headers)}\n`);
