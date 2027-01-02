// Личная память на компьютере (TAS-1510): хук на каждое сообщение гоняется как есть, через
// sh, а вместо Taskless отвечает местный сервер. Главное здесь — чего хук НЕ делает: не
// ходит в сеть без согласия человека и не задерживает его, когда сервер молчит.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const kitDir = fileURLToPath(new URL("..", import.meta.url));
const ANSWER = '## Память Taskless\n- «ёлки» и "двойные" \\ 🐝\nвторая строка';

const homes: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** answer: строка — ответить ею, null — принять запрос и молчать. */
async function memoryServer(answer: string | null, status = 200) {
  const hits: { url: string | undefined; auth: string | undefined; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      hits.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) as Record<string, unknown> });
      if (answer === null) return;
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      res.end(answer);
    });
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test server port");
  return { url: `http://127.0.0.1:${address.port}/api`, hits };
}

function makeHome(url: string): string {
  const home = mkdtempSync(path.join(tmpdir(), "kit-memory-"));
  homes.push(home);
  const dir = path.join(home, ".config", "taskless");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "tl-key"), "tldev_test\n");
  writeFileSync(path.join(dir, "api-url"), `${url}\n`);
  return home;
}

function run(cmd: string, args: string[], home: string, stdin = "", env: Record<string, string> = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string; ms: number }>((resolve, reject) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      env: {
        ...process.env,
        TASKLESS_PLUGIN_HOOKS: "", TASKLESS_SWARM_DRONE: "", SWARM_TASK_SLUG: "", TASKLESS_MEMORY_WORK: "",
        HOME: home, ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.on("error", () => {}); // хук вышел, не читая ввод, — так и задумано
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

const tl = (home: string, ...args: string[]) => run(process.execPath, [path.join(kitDir, "tl", "tl.mjs"), "memory", ...args], home);
const ask = (home: string, input: Record<string, unknown>, env?: Record<string, string>) =>
  run("sh", [path.join(kitDir, "hooks", "memory.sh"), "hook-prompt"], home, JSON.stringify({ cwd: home, ...input }), env);

describe("память на каждое сообщение", () => {
  it("объявлена хуком UserPromptSubmit", () => {
    const decl = JSON.parse(readFileSync(path.join(kitDir, "hooks", "claude.json"), "utf8")) as {
      hooks: { UserPromptSubmit: { hooks: { command: string; timeout: number }[] }[] };
    };
    const entry = decl.hooks.UserPromptSubmit[0]?.hooks[0];
    expect(entry?.command).toBe('sh "${CLAUDE_PLUGIN_ROOT}/hooks/memory.sh" hook-prompt');
    expect(entry?.timeout).toBe(5);
  });

  it("пока человек не включил, запросов нет; после off — снова нет", async () => {
    const server = await memoryServer(ANSWER);
    const home = makeHome(server.url);
    expect(await ask(home, { prompt: "что решили про релиз" })).toMatchObject({ status: 0, stdout: "" });
    expect((await tl(home, "on")).status).toBe(0);
    await tl(home, "off");
    expect(await ask(home, { prompt: "что решили про релиз" })).toMatchObject({ status: 0, stdout: "" });
    expect(server.hits).toHaveLength(0);
  });

  it("разговор Less называет себя по-своему: память не пересказывает его самому себе", async () => {
    const server = await memoryServer(ANSWER);
    const home = makeHome(server.url);
    await tl(home, "on");
    await ask(home, { prompt: "что решили про релиз", session_id: "s1", cwd: home }, { TASKLESS_LESS_TALK: "less:t1" });
    expect(server.hits[0]?.body.sessionId).toBe("less:t1");
  });

  it("новый Less сам приносит память: с TASKLESS_LESS_RECALL хук молчит, без неё работает как раньше", async () => {
    const server = await memoryServer(ANSWER);
    const home = makeHome(server.url);
    await tl(home, "on");
    const quiet = await ask(home, { prompt: "что решили про релиз", session_id: "s1" }, { TASKLESS_LESS_RECALL: "1" });
    expect(quiet).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(server.hits).toHaveLength(0);
    const old = await ask(home, { prompt: "что решили про релиз", session_id: "s1" }, { TASKLESS_LESS_TALK: "less:t1" });
    expect(old.status).toBe(0);
    expect(JSON.parse(old.stdout)).toMatchObject({ hookSpecificOutput: { additionalContext: ANSWER } });
    expect(server.hits).toHaveLength(1);
  });

  it("включена — ответ сервера доходит до агента без искажений", async () => {
    const server = await memoryServer(ANSWER);
    const home = makeHome(server.url);
    await tl(home, "on");
    const res = await ask(home, { prompt: "что решили про релиз", session_id: "s1", cwd: path.join(home, "widget") });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ANSWER },
    });
    expect(server.hits).toEqual([{
      url: "/api/memory/personal/recall",
      auth: "Bearer tldev_test",
      body: { query: "что решили про релиз", project: "widget", sessionId: "s1", maxChars: 9000 },
    }]);
  });

  it("короткое «да давай» уходит вместе с концом прошлого ответа агента", async () => {
    const server = await memoryServer(ANSWER);
    const home = makeHome(server.url);
    await tl(home, "on");
    const transcript = path.join(home, "t.jsonl");
    const line = (type: string, text: string) => JSON.stringify({ type, message: { content: [{ type: "text", text }] } });
    writeFileSync(transcript, [line("assistant", "старый ответ"), line("assistant", "Выкатить релиз сейчас?"), line("user", "да давай")].join("\n"));
    await ask(home, { prompt: "да давай", transcript_path: transcript });
    expect(server.hits[0]?.body.query).toBe("да давай\nВыкатить релиз сейчас?");
  });

  it("сервер молчит — хук сдаётся сам, пустым ответом и кодом 0", async () => {
    const server = await memoryServer(null);
    const home = makeHome(server.url);
    await tl(home, "on");
    const res = await ask(home, { prompt: "что решили про релиз" });
    expect(res).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(server.hits).toHaveLength(1);
    expect(res.ms).toBeLessThan(5_000); // столько даёт хуку Claude Code
  }, 15_000);

  it.each([[500, ANSWER], [204, ""], [200, "<html>вход</html>"]])("ответ %i не с памятью до агента не доходит", async (status, body) => {
    const server = await memoryServer(body, status);
    const home = makeHome(server.url);
    await tl(home, "on");
    expect(await ask(home, { prompt: "что решили про релиз" })).toMatchObject({ status: 0, stdout: "" });
    expect(server.hits).toHaveLength(1);
  });

  it("дрон роя, сам разбор и выключенные хуки память не спрашивают", async () => {
    const server = await memoryServer(ANSWER);
    const home = makeHome(server.url);
    await tl(home, "on");
    for (const env of [{ TASKLESS_SWARM_DRONE: "1" }, { SWARM_TASK_SLUG: "A-1" }, { TASKLESS_MEMORY_WORK: "1" }, { TASKLESS_PLUGIN_HOOKS: "off" }] as Record<string, string>[]) {
      expect(await ask(home, { prompt: "что решили про релиз" }, env)).toMatchObject({ status: 0, stdout: "" });
    }
    expect(server.hits).toHaveLength(0);
  });

  it("исключённая папка и её вложенные молчат, соседняя с похожим именем — нет", async () => {
    const server = await memoryServer(ANSWER);
    const home = makeHome(server.url);
    await tl(home, "on", "--exclude", path.join(home, "secret"));
    await ask(home, { prompt: "вопрос", cwd: path.join(home, "secret") });
    await ask(home, { prompt: "вопрос", cwd: path.join(home, "secret", "a") });
    await ask(home, { prompt: "/help" });
    expect(server.hits).toHaveLength(0);
    await ask(home, { prompt: "вопрос", cwd: path.join(home, "secret2") });
    expect(server.hits).toHaveLength(1);
  });
});

describe("tl memory", () => {
  it("повторный on не сбрасывает дату и исключения, файл читает только хозяин", async () => {
    const home = makeHome("http://127.0.0.1:9/api");
    await tl(home, "on", "--since", "2026-07-01", "--exclude", "/tmp/a");
    await tl(home, "on", "--exclude", "/tmp/b", "--model", "haiku");
    const file = path.join(home, ".config", "taskless", "memory", "on.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      since: "2026-07-01T00:00:00.000Z", exclude: [path.resolve("/tmp/a"), path.resolve("/tmp/b")], model: "haiku",
    });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await tl(home, "status")).stdout).toContain("включена");
  });

  it("кривая дата и неизвестный флаг — код 2, память остаётся выключенной", async () => {
    const home = makeHome("http://127.0.0.1:9/api");
    for (const args of [["--since", "вчера"], ["--sinse", "2026-07-01"], ["--exclude"]]) {
      expect((await tl(home, "on", ...args)).status).toBe(2);
    }
    expect(existsSync(path.join(home, ".config", "taskless", "memory", "on.json"))).toBe(false);
  });
});

// TAS-1509: журнал настоящего вида, подставной claude в PATH и подставной Taskless.
describe("отправка и разбор разговоров", () => {
  type Source = { externalId: string; part: number; project: string | null; title: string | null; text: string };
  const PORTION = { token: "t1", source: {}, prompt: "разбери", text: "текст разговора" };
  const long = (word: string) => `${word} `.repeat(200);

  async function cloud(portions = 1, refuse = (_s: Source[]) => 200) {
    const sources: Source[][] = [];
    const answers: unknown[] = [];
    let left = portions;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw) as { sources: Source[] };
        const reply = (status: number, value?: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(value === undefined ? undefined : JSON.stringify(value));
        };
        if (req.url?.endsWith("/sources")) {
          const status = refuse(body.sources);
          if (status === 200) sources.push(body.sources);
          return reply(status, status === 200 ? { results: [] } : { message: "отказ сервера" });
        }
        if (req.url?.endsWith("/portion")) return left-- > 0 ? reply(200, PORTION) : reply(204);
        answers.push(body);
        reply(200, { outcome: "done", notes: 2 });
      });
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    return { url: `http://127.0.0.1:${address.port}/api`, sources, answers };
  }

  /** claude-заглушка пишет, с чем её позвали, и отвечает из reply. */
  function fakeClaude(home: string, reply: string, sleep = 0): string {
    const bin = path.join(home, "stubs");
    mkdirSync(bin, { recursive: true });
    const file = path.join(bin, "claude");
    writeFileSync(file, `#!/bin/sh
printf '%s|%s|%s\\n' "$*" "$TASKLESS_MEMORY_WORK" "$(cat)" >> "$HOME/claude.log"
sleep ${sleep}
printf '%s' '${reply}'
`);
    chmodSync(file, 0o755);
    return `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  }

  const calls = (home: string) => {
    const log = path.join(home, "claude.log");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  };
  const now = (home: string, PATH: string) =>
    run(process.execPath, [path.join(kitDir, "tl", "tl.mjs"), "memory", "now"], home, "", { PATH, CLAUDE_CONFIG_DIR: "" });

  const entry = (home: string, type: string, text: string, more: Record<string, unknown> = {}) => JSON.stringify({
    type, message: { content: [{ type: "text", text }] }, timestamp: "2027-01-05T10:00:00.000Z",
    cwd: path.join(home, "widget"), entrypoint: "cli", ...(type === "user" ? { origin: { kind: "human" } } : {}), ...more,
  });
  function journal(home: string, lines: string[], name = "s1"): string {
    const dir = path.join(home, ".claude", "projects", "-widget");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.jsonl`);
    writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
    return file;
  }
  const OK = '{"is_error":false,"result":"[]"}';

  it("уходят слова человека и агента, а вывод команд, уведомления и скрипты — нет", async () => {
    const server = await cloud(0);
    const home = makeHome(server.url);
    await tl(home, "on", "--since", "2027-01-01", "--exclude", path.join(home, "secret"));
    journal(home, [
      entry(home, "user", "СТАРОЕ", { timestamp: "2026-12-01T10:00:00.000Z" }),
      JSON.stringify({ type: "ai-title", aiTitle: "Про релиз" }),
      entry(home, "user", long("вопрос")),
      entry(home, "user", "x", { message: { content: [{ type: "tool_result", content: "ВЫВОД" }] } }),
      entry(home, "user", "УВЕДОМЛЕНИЕ", { origin: { kind: "task-notification" } }),
      entry(home, "user", "СКРИПТ", { entrypoint: "sdk-cli" }),
      entry(home, "user", "ТАЙНА", { cwd: path.join(home, "secret") }),
      entry(home, "assistant", "ответ агента <system-reminder>СЛУЖЕБНОЕ</system-reminder>"),
    ]);
    expect((await now(home, fakeClaude(home, OK))).status).toBe(0);
    expect(server.sources).toHaveLength(1);
    const [source] = server.sources[0] ?? [];
    expect(source).toMatchObject({ externalId: "s1", part: 0, project: "widget", title: "Про релиз" });
    expect(source?.text).toBe(`Человек: ${long("вопрос").trim()}\n\nАгент: ответ агента`);
  });

  it("повторный запуск не шлёт то же самое, а дописанное уходит под тем же номером части", async () => {
    const server = await cloud(0);
    const home = makeHome(server.url);
    await tl(home, "on", "--since", "2027-01-01");
    const lines = [entry(home, "user", long("вопрос"))];
    journal(home, lines);
    const PATH = fakeClaude(home, OK);
    await now(home, PATH);
    await now(home, PATH);
    expect(server.sources).toHaveLength(1);
    journal(home, [...lines, entry(home, "assistant", "дописали")]);
    await now(home, PATH);
    expect(server.sources).toHaveLength(2);
    expect(server.sources[1]?.[0]).toMatchObject({ externalId: "s1", part: 0 });
    expect(server.sources[1]?.[0]?.text).toMatch(/^Человек: вопрос[\s\S]*Агент: дописали$/);
  });

  it("длинный разговор режется на части, закрытые больше не уходят", async () => {
    const server = await cloud(0);
    const home = makeHome(server.url);
    await tl(home, "on", "--since", "2027-01-01");
    const lines = Array.from({ length: 12 }, (_, i) => entry(home, "user", long(`слово${i}`)));
    journal(home, lines);
    const PATH = fakeClaude(home, OK);
    await now(home, PATH);
    const first = server.sources.flat();
    expect(first.map((s) => s.part)).toEqual([0, 1]);
    for (let i = 0; i < 12; i++) expect(first.filter((s) => s.text.includes(`слово${i} `))).toHaveLength(1);
    journal(home, [...lines, entry(home, "assistant", "конец")]);
    await now(home, PATH);
    expect(server.sources.slice(1).flat().map((s) => s.part)).toEqual([1]);
  });

  it("непринятый разговор не запирает остальные, а отказ сервера виден в status и повторяется", async () => {
    let down = true;
    const server = await cloud(0, (list) => (down ? 403 : list.some((s) => s.text.includes("плохой")) ? 400 : 200));
    const home = makeHome(server.url);
    await tl(home, "on", "--since", "2027-01-01");
    const lines = Array.from({ length: 12 }, (_, i) => entry(home, "user", long(i === 0 ? "плохой" : `слово${i}`)));
    journal(home, lines);
    const PATH = fakeClaude(home, OK);
    expect((await now(home, PATH)).stderr).toContain("отказ сервера");
    expect((await tl(home, "status")).stdout).toContain("Не получилось: отказ сервера");
    down = false;
    await now(home, PATH);
    expect(server.sources.flat().map((s) => s.part)).toEqual([1]);
  });

  it("порцию разбирает claude человека: без инструментов и настроек, с пометкой своего запуска", async () => {
    const server = await cloud(1);
    const home = makeHome(server.url);
    await tl(home, "on", "--model", "haiku");
    const res = await now(home, fakeClaude(home, OK));
    expect(res.stdout).toContain("записей добавлено: 2");
    expect(server.answers).toEqual([{ answer: "[]" }]);
    const [call] = calls(home);
    expect(call).toContain("-p --model haiku");
    expect(call).toContain("--strict-mcp-config");
    expect(call).toContain("--system-prompt разбери|1|текст разговора");
  });

  it("claude упёрся в лимит — порция возвращена, следующий фоновый запуск его не зовёт", async () => {
    const server = await cloud(5);
    const home = makeHome(server.url);
    await tl(home, "on");
    const PATH = fakeClaude(home, '{"is_error":true,"result":"limit"}');
    expect((await now(home, PATH)).status).toBe(2);
    expect(server.answers).toEqual([{ release: true }]);
    const file = path.join(home, ".config", "taskless", "memory", "state.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { last: unknown };
    writeFileSync(file, JSON.stringify({ ...state, last: null }));
    await run(process.execPath, [path.join(kitDir, "tl", "memory-work.mjs")], home, "", { PATH });
    expect(calls(home)).toHaveLength(1);
  });

  it("два запуска разом — разбор один; брошенный замок не мешает", async () => {
    const server = await cloud(1);
    const home = makeHome(server.url);
    await tl(home, "on");
    const dead = await run("sh", ["-c", "echo $$"], home);
    mkdirSync(path.join(home, ".config", "taskless", "memory"), { recursive: true });
    writeFileSync(path.join(home, ".config", "taskless", "memory", "work.lock"), dead.stdout.trim());
    const PATH = fakeClaude(home, OK, 2);
    const first = now(home, PATH);
    await expect.poll(() => calls(home).length, { timeout: 8_000 }).toBe(1);
    expect((await now(home, PATH)).stdout).toContain("уже разбирается");
    expect((await first).status).toBe(0);
    expect(calls(home)).toHaveLength(1);
  }, 20_000);

  it("Stop-хук возвращает управление сразу, а без включения и под дроном никуда не ходит", async () => {
    const server = await cloud(1);
    const home = makeHome(server.url);
    const PATH = fakeClaude(home, OK, 3);
    const stop = (env: Record<string, string> = {}) =>
      run("sh", [path.join(kitDir, "hooks", "memory.sh"), "hook-stop"], home, "{}", { PATH, ...env });
    await stop();
    await tl(home, "on");
    await stop({ TASKLESS_SWARM_DRONE: "1" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(calls(home)).toHaveLength(0);
    const res = await stop();
    expect(res).toMatchObject({ status: 0, stdout: "" });
    expect(res.ms).toBeLessThan(2_500); // claude-заглушка спит 3 секунды
    await expect.poll(() => server.answers.length, { timeout: 10_000 }).toBe(1);
  }, 20_000);
});
