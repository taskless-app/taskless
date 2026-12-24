import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkSkills, PROJECT_RULES_FIRST, readJson, SKILL_MAX_CHARS } from "./kit.js";

const root = path.resolve(import.meta.dirname, "..");

interface PluginManifest {
  name?: string;
  version?: string;
  description?: string;
  author?: { name?: string };
  license?: string;
}

interface Marketplace {
  name?: string;
  owner?: { name?: string };
  plugins?: { name?: string; source?: unknown; description?: string }[];
}

interface McpConfig {
  mcpServers?: Record<string, { type?: string; url?: string; headers?: Record<string, string>; headersHelper?: string }>;
}

const plugin = readJson(path.join(root, ".claude-plugin/plugin.json")) as PluginManifest;
const marketplace = readJson(path.join(root, ".claude-plugin/marketplace.json")) as Marketplace;
const mcp = readJson(path.join(root, ".mcp.json")) as McpConfig;

describe("манифесты", () => {
  it("plugin.json: обязательные поля на месте", () => {
    expect(plugin.name).toBe("taskless");
    expect(plugin.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(plugin.description).toBeTruthy();
    expect(plugin.author?.name).toBeTruthy();
    expect(plugin.license).toBe("MIT");
  });

  it("marketplace.json: обязательные поля, запись плагина из корня", () => {
    expect(marketplace.name).toBe("taskless-app");
    expect(marketplace.owner?.name).toBeTruthy();
    expect(marketplace.plugins).toHaveLength(1);
    const entry = marketplace.plugins![0]!;
    expect(entry.source).toBe("./");
    expect(entry.description).toBeTruthy();
  });

  it("имя записи маркетплейса равно имени плагина — иначе install по имени падает", () => {
    expect(marketplace.plugins![0]!.name).toBe(plugin.name);
  });

  it(".mcp.json: сервер taskless по http, заголовки — через headersHelper", () => {
    const server = mcp.mcpServers?.taskless;
    expect(server?.type).toBe("http");
    expect(server?.url).toBe("https://taskless.ru/api/mcp");
    expect(server?.headersHelper).toBe('node "${CLAUDE_PLUGIN_ROOT}/connect/plugin-headers.mjs"');
  });

  // MCP-135: Claude Code хранит OAuth-вход MCP под ключом
  // `имя|sha256(JSON.stringify({type, url, headers: headers || {}}))[:16]`.
  // headersHelper в ключ не входит. Версия плагина в статических headers меняла
  // ключ с каждым обновлением, и вход в Taskless слетал.
  it(".mcp.json: ключ, под которым Claude Code хранит вход, не зависит от версии плагина", () => {
    const server = mcp.mcpServers?.taskless;
    const kitHeaders = Object.keys(server?.headers ?? {}).filter((h) => h.toLowerCase() === "x-taskless-kit");
    expect(kitHeaders).toEqual([]);
    const tokenKey = (text: string) => {
      const s = (JSON.parse(text) as McpConfig).mcpServers!.taskless!;
      const payload = JSON.stringify({ type: s.type, url: s.url, headers: s.headers || {} });
      return createHash("sha256").update(payload).digest("hex").substring(0, 16);
    };
    const text = readFileSync(path.join(root, ".mcp.json"), "utf8");
    expect(tokenKey(text.replaceAll(plugin.version!, "99.99.99"))).toBe(tokenKey(text));
  });

  describe("plugin-headers.mjs", () => {
    const script = path.join(root, "connect", "plugin-headers.mjs");
    const kit = { "X-Taskless-Kit": plugin.version };
    let home = "";
    afterEach(() => {
      if (home) rmSync(home, { recursive: true, force: true });
      home = "";
    });

    function run(opts: { helper?: string; env?: NodeJS.ProcessEnv; scriptPath?: string } = {}) {
      home ||= mkdtempSync(path.join(tmpdir(), "plugin-headers-"));
      if (opts.helper !== undefined) {
        const helper = path.join(home, ".config", "taskless", "mcp-headers");
        mkdirSync(path.dirname(helper), { recursive: true });
        writeFileSync(helper, `#!/bin/sh\n${opts.helper}\n`);
        chmodSync(helper, 0o700);
      }
      const out = spawnSync(process.execPath, [opts.scriptPath ?? script], {
        env: { ...process.env, HOME: home, ...opts.env },
        encoding: "utf8",
      });
      expect(out.status, out.stderr).toBe(0);
      return { headers: JSON.parse(out.stdout) as Record<string, string>, stderr: out.stderr };
    }

    it("Windows-ветка зовёт mcp-headers.ps1 через powershell -File", () => {
      expect(readFileSync(script, "utf8")).toContain('["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper]');
    });

    it("постоянного helper нет — только версия плагина, вход остаётся за OAuth", () => {
      expect(run().headers).toEqual(kit);
    });

    it("helper есть — его заголовки вместе с версией плагина", () => {
      const { headers } = run({ helper: `printf '{"Authorization":"Bearer tldev_test"}\\n'` });
      expect(headers).toEqual({ Authorization: "Bearer tldev_test", ...kit });
    });

    it("shell не запустился — версия плагина, без шума в stderr", () => {
      const out = run({ helper: "exit 0", env: { PATH: path.join(tmpdir(), "missing-bin") } });
      expect(out.stderr).toBe("");
      expect(out.headers).toEqual(kit);
    });

    it("helper упал или напечатал не объект строк — версия плагина всё равно уходит", () => {
      expect(run({ helper: "echo 'нет ключа' >&2; exit 1" }).headers).toEqual(kit);
      expect(run({ helper: "echo not-json" }).headers).toEqual(kit);
      expect(run({ helper: `printf '{"Authorization":1}'` }).headers).toEqual(kit);
      expect(run({ helper: `printf '["Authorization"]'` }).headers).toEqual(kit);
    });

    it("свой X-Taskless-Kit у helper не дублирует и не подменяет версию плагина", () => {
      const { headers } = run({ helper: `printf '{"x-taskless-kit":"0.0.1","X-Other":"1"}'` });
      expect(headers).toEqual({ "X-Other": "1", ...kit });
    });

    it("версия — из .claude-plugin/plugin.json рядом со скриптом, без него — из корневого plugin.json", () => {
      const copy = mkdtempSync(path.join(tmpdir(), "plugin-copy-"));
      try {
        mkdirSync(path.join(copy, "connect"));
        mkdirSync(path.join(copy, ".claude-plugin"));
        const copied = path.join(copy, "connect", "plugin-headers.mjs");
        writeFileSync(copied, readFileSync(script));
        writeFileSync(path.join(copy, "plugin.json"), JSON.stringify({ version: "8.8.8" }));
        writeFileSync(path.join(copy, ".claude-plugin", "plugin.json"), JSON.stringify({ version: "9.9.9" }));
        expect(run({ scriptPath: copied }).headers).toEqual({ "X-Taskless-Kit": "9.9.9" });
        rmSync(path.join(copy, ".claude-plugin"), { recursive: true });
        expect(run({ scriptPath: copied }).headers).toEqual({ "X-Taskless-Kit": "8.8.8" });
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    });
  });
});

describe("skills набора", () => {
  it("все skills проходят проверки (пустой skills/ — тоже)", () => {
    expect(checkSkills(path.join(root, "skills"))).toEqual([]);
  });

  it("taskless-watch: истёкший монитор перевзводится тем же адресом", () => {
    const text = readFileSync(path.join(root, "skills", "taskless-watch", "SKILL.md"), "utf8");
    expect(text).toContain("тем же адресом");
    expect(text).toContain("новый `swarm_watch`");
    expect(text).toContain("Позови `swarm_watch` и взведи Monitor на `wsUrl`");
    // TASWM-728: правила моделей живут в гайде, скилл только отсылает.
    expect(text).toContain("get_swarm_guide");
    expect(text).toContain('section: "models"');
    expect(text).not.toContain("deepseek-v4.1-flash");
  });

  it("taskless-build: карта состояний одной строкой, перед красным тестом", () => {
    const text = readFileSync(path.join(root, "skills", "taskless-build", "SKILL.md"), "utf8");
    const mapAt = text.indexOf("Карта состояний");
    const redAt = text.indexOf("увидеть красным");
    expect(mapAt).toBeGreaterThan(-1);
    expect(redAt).toBeGreaterThan(mapAt);
    const line = text.split("\n").find((l) => l.includes("Карта состояний") || l.includes("состояния к нему относятся"));
    expect(line).toBeTruthy();
    for (const state of [
      "ошибка или исключение зависимости",
      "отмена или таймаут",
      "рестарт процесса посреди операции",
      "повторный или параллельный вызов",
      "пусто или частично",
      "чужие данные и права",
      "старые данные и совместимость",
      "вход, пришедший из свободного текста",
    ]) {
      expect(line).toContain(state);
    }
  });

  // TASWM-684: оценка подзадачи — время роя, а не человека. Без этого агенты
  // ставят часы разработчика: медиана оценки 4 ч против медианы факта 1,1 ч.
  it("taskless-shape: оценка — время роя, 3 ч и больше — дробить", () => {
    const text = readFileSync(path.join(root, "skills", "taskless-shape", "SKILL.md"), "utf8");
    expect(text).toContain("время роя");
    expect(text).toContain("включая ревью и CI");
    expect(text).toContain("а не время человека");
    expect(text).toContain("3 ч и больше — дробить");
  });

  it("README содержит фразу, которой начинается каждый skill", () => {
    expect(readFileSync(path.join(root, "README.md"), "utf8")).toContain(PROJECT_RULES_FIRST);
  });

  // TAS-1192: макеты и отчёты — артефактом, ссылка в отчёте. Рядом со скринами,
  // старый абзац про телефон и десктоп не переписывается.
  it("taskless-check: макет и отчёт публикуют, ссылку кладут в отчёт", () => {
    const skill = readFileSync(path.join(root, "skills", "taskless-check", "SKILL.md"), "utf8");
    expect(skill).toContain("сними скрины на телефоне и на десктопе");
    const start = skill.indexOf("## 4. Интерфейс — скрины");
    const end = skill.indexOf("## 5. Отчёт по каждому критерию");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = skill.slice(start, end);
    expect(block).toContain("если в списке тулов есть `publish_artifact`");
    // MCP-165: отложенный тул (в списке только имя) считается, «открой макет» — это ссылка.
    expect(block).toContain("Отложенный тул");
    expect(block).toContain("«открой»");
    expect(block).toContain("в отчёт");
    expect(block).toContain("Макеты и отчёты в репозиторий не коммить — публикуй артефактом");
    expect(block).toContain("file://");
    expect(block).toContain("files: [{ path, content }]");
    expect(block).toContain("upload: { fileName, sizeBytes }");
    expect(block).toContain("finalize_artifact({ draftId })");
    expect(block).toContain("`localStorage` внутри артефакта не работает");
    expect(block).toContain("preview: { uploadId }");
    expect(block).toContain("`get_artifact`");
    expect(block).toContain("`note`");
    expect(block).toContain("разделе `artifacts` гайда");
    expect(block).not.toContain("packages/");
  });
});

// MCP-131: свод для модели по-английски (дешевле в токенах), но людям агент пишет на их языке.
describe("CONTEXT.md", () => {
  const text = readFileSync(path.join(root, "CONTEXT.md"), "utf8");

  it("людям — на языке пользователя, русский — по taskless-writing", () => {
    const rule = text.split("\n").find((l) => l.includes("in the user's language"));
    expect(rule).toBeTruthy();
    expect(rule).toContain("taskless-writing");
  });

  it("каждый skill набора назван в своде", () => {
    for (const name of ["start", "shape", "build", "check", "review", "debug", "ship", "writing"]) {
      expect(text).toContain(`- taskless-${name} — `);
    }
  });

  // TAS-1192: свод грузится каждой сессией. Одна строка, по-английски, как остальной файл.
  it("одна строка: publish_artifact в списке тулов — опубликовать и дать ссылку", () => {
    const lines = text.split("\n").filter((l) => l.includes("publish_artifact"));
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toContain("in your tool list");
    // MCP-165: отложенный тул считается, просьба открыть макет — тоже ссылка.
    expect(line).toContain("deferred");
    expect(line).toContain("asked to open");
    expect(line).toContain("never commit it");
    expect(line).toContain("file://");
    expect(line).not.toMatch(/[А-Яа-яЁё]/);
  });

  // MCP-159: тот же свод. Не больше четырёх строк. Цепочка, веер и отчёт — один
  // Bash-скрипт с tl; одиночный вызов остаётся на MCP. Скилл под это не заводим.
  it("tl: порог, один скрипт, schema, login, одиночный вызов — MCP", () => {
    const lines = text.split("\n").filter((l) => /\btl\b/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(4);
    const rule = lines.join(" ");
    expect(rule).toContain("Three or more");
    expect(rule).toContain("in a row");
    expect(rule).toContain("id from the previous");
    expect(rule).toContain("fan-out over a task list");
    expect(rule).toContain("report across many tasks");
    expect(rule).toContain("one Bash script");
    expect(rule).toContain("tl call <tool> '<json>'");
    expect(rule).toContain("jq");
    expect(rule).toContain("gh");
    expect(rule).toContain("git");
    expect(rule).toContain("print only the result");
    expect(rule).toContain("tl schema <tool>");
    expect(rule).toContain("tl --help");
    expect(rule).toContain("tl login");
    expect(rule).toContain("A single call stays on MCP");
    expect(rule).not.toMatch(/[А-Яа-яЁё]/);
  });
});

// Проверки на заведомо сломанных skills: пока skills/ пуст, только они и
// показывают, что проверка вообще что-то ловит.
describe("checkSkills ловит нарушения", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  function skill(name: string, text: string, extra: Record<string, string> = {}): string {
    dir ||= mkdtempSync(path.join(tmpdir(), "agent-kit-"));
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, name, "SKILL.md"), text);
    for (const [f, c] of Object.entries(extra)) writeFileSync(path.join(dir, name, f), c);
    return dir;
  }
  const good = (name: string, body = "Текст.") =>
    `---\nname: ${name}\ndescription: Когда звать\n---\n\n${PROJECT_RULES_FIRST}\n\n${body}\n`;

  it("корректный skill проходит", () => {
    expect(checkSkills(skill("taskless-start", good("taskless-start")))).toEqual([]);
  });

  it("без frontmatter", () => {
    expect(checkSkills(skill("taskless-start", `${PROJECT_RULES_FIRST}\n`))).toEqual([
      "skills/taskless-start/SKILL.md: нет frontmatter (--- name/description ---)",
    ]);
  });

  it("name не совпадает с каталогом и без префикса", () => {
    const errs = checkSkills(skill("taskless-start", good("start")));
    expect(errs).toContain("skills/taskless-start/SKILL.md: name «start» не совпадает с каталогом «taskless-start»");
    expect(errs).toContain("skills/taskless-start/SKILL.md: name «start» не начинается с «taskless-»");
  });

  it("без description", () => {
    const text = `---\nname: taskless-start\n---\n\n${PROJECT_RULES_FIRST}\n`;
    expect(checkSkills(skill("taskless-start", text))).toEqual([
      "skills/taskless-start/SKILL.md: во frontmatter нет description",
    ]);
  });

  it("первая строка тела — не фраза о правилах проекта", () => {
    const text = "---\nname: taskless-start\ndescription: x\n---\n\n# Заголовок\n";
    expect(checkSkills(skill("taskless-start", text))).toHaveLength(1);
  });

  it("каталог без SKILL.md", () => {
    dir = mkdtempSync(path.join(tmpdir(), "agent-kit-"));
    mkdirSync(path.join(dir, "taskless-start"));
    expect(checkSkills(dir)).toEqual(["skills/taskless-start: нет SKILL.md"]);
  });

  it("SKILL.md длиннее предела и сумма больше общего предела", () => {
    const long = "а".repeat(SKILL_MAX_CHARS);
    for (const n of ["one", "two", "three", "four", "five", "six", "seven"]) {
      skill(`taskless-${n}`, good(`taskless-${n}`, long));
    }
    const errs = checkSkills(dir);
    expect(errs.filter((e) => e.includes("предел 6000"))).toHaveLength(7);
    expect(errs.some((e) => e.startsWith("skills: суммарно"))).toBe(true);
  });

  it("пути монорепо Taskless — и в SKILL.md, и в справочных файлах", () => {
    const errs = checkSkills(
      skill("taskless-start", good("taskless-start", "см. packages/api"), { "ref.md": "z-index: var(--z-popover)" }),
    );
    expect(errs.sort()).toEqual([
      "taskless-start/SKILL.md: путь монорепо Taskless «packages/» — набор для чужих проектов",
      "taskless-start/ref.md: путь монорепо Taskless «--z-» — набор для чужих проектов",
    ]);
  });
});
