import { spawn, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const tlPath = path.join(root, "tl", "tl.mjs");
const binPath = path.join(root, "bin", "tl");
const pluginPath = path.join(root, ".claude-plugin", "plugin.json");

const DATA = { id: "X-1", title: "Задача" };
const DISPLAY = "видимый текст";

interface Hit {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

interface Fake {
  url: string;
  hits: Hit[];
}

const homes: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const close of closers.splice(0)) await close();
});

function pluginVersion(): string {
  return (JSON.parse(readFileSync(pluginPath, "utf8")) as { version: string }).version;
}

function firstHit(server: Fake): Hit {
  const hit = server.hits[0];
  if (!hit) throw new Error("нет запроса");
  return hit;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function fakeServer(respond: (res: ServerResponse, raw: string, req: IncomingMessage) => void): Promise<Fake> {
  const hits: Hit[] = [];
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      // тело не JSON — оставляем строку
    }
    hits.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    respond(res, raw, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("нет порта");
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${address.port}`, hits };
}

function rpc(result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, result });
}

function jsonOk(res: ServerResponse, result: unknown, status = 200): void {
  const body = status === 200 ? rpc(result) : "boom";
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

function sseOk(res: ServerResponse, result: unknown): void {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  res.end(`: keepalive\n\nevent: message\ndata: ${rpc(result)}\n\n`);
}

const success = {
  content: [
    { type: "text", text: DISPLAY },
    { type: "image", data: "AAAA", mimeType: "image/png" },
    { type: "text", text: "вторая строка" },
  ],
  structuredContent: { display: DISPLAY, data: DATA },
};

function makeHome(opts: { apiUrl?: string; helper?: string | false } = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tl-home-"));
  homes.push(dir);
  if (opts.apiUrl !== undefined) {
    const file = path.join(dir, ".config", "taskless", "api-url");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, opts.apiUrl);
  }
  if (opts.helper !== false) {
    const helper = path.join(dir, ".config", "taskless", "mcp-headers");
    mkdirSync(path.dirname(helper), { recursive: true });
    const script = opts.helper ?? "#!/bin/sh\nprintf '%s\\n' '{\"Authorization\":\"Bearer tldev_test\"}'\n";
    writeFileSync(helper, script);
    chmodSync(helper, 0o700);
  }
  return dir;
}

// spawn, не spawnSync: синхронный ребёнок блокирует цикл, и фейковый
// HTTP-сервер в том же процессе не успевает ответить.
function runTl(
  args: string[],
  home: string,
  extra: {
    input?: string;
    bin?: string;
    cwd?: string;
    path?: string;
    timeout?: number;
    env?: Record<string, string>;
    nodeArgs?: string[];
  } = {},
) {
  const command = extra.bin ?? process.execPath;
  const argv = extra.bin ? args : [...(extra.nodeArgs ?? []), tlPath, ...args];
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(command, argv, {
      cwd: extra.cwd,
      timeout: extra.timeout,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ...(extra.path !== undefined ? { PATH: extra.path } : {}),
        ...extra.env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => { stderr += error.message; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    if (extra.input !== undefined) child.stdin.write(extra.input);
    child.stdin.end();
  });
}

describe("tl call", () => {
  it("get_task печатает data из structuredContent и выходит с 0", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: `${server.url}/api\n` });
    const out = await runTl(["call", "get_task", '{"id":"X-1"}'], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout.endsWith("\n")).toBe(true);
    expect(out.stdout.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(out.stdout)).toEqual(DATA);
    expect(out.stdout).not.toContain("display");
    expect(server.hits).toHaveLength(1);
    const hit = firstHit(server);
    expect(hit.method).toBe("POST");
    expect(hit.url).toBe("/api/mcp?role=full");
    expect(hit.body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_task", arguments: { id: "X-1" } },
    });
    expect(hit.headers.authorization).toBe("Bearer tldev_test");
    expect(hit.headers["x-taskless-data"]).toBe("full");
    expect(hit.headers.accept).toBe("application/json, text/event-stream");
    expect(hit.headers["user-agent"]).toBe(`taskless-tl/${pluginVersion()}`);
    expect(hit.headers["content-type"]).toContain("application/json");
  });

  it("VERSION в tl.mjs совпадает с версией плагина", () => {
    expect(existsSync(tlPath)).toBe(true);
    const src = readFileSync(tlPath, "utf8");
    const match = src.match(/^const VERSION = "([^"]*)";$/m);
    expect(match?.[1]).toBe(pluginVersion());
  });

  it("версия плагина 0.3.1 в манифестах и VERSION", () => {
    const versionOf = (rel: string) =>
      (JSON.parse(readFileSync(path.join(root, rel), "utf8")) as { version: string }).version;
    expect(pluginVersion()).toBe("0.3.1");
    expect(versionOf("plugin.json")).toBe("0.3.1");
    expect(versionOf("package.json")).toBe("0.3.1");
    const src = readFileSync(tlPath, "utf8");
    expect(src).toMatch(/^const VERSION = "0\.3\.1";$/m);
  });

  it("bin/tl.cmd зовёт tl.mjs плагина", () => {
    const cmd = readFileSync(path.join(root, "bin", "tl.cmd"), "utf8");
    expect(cmd).toContain('node "%~dp0..\\tl\\tl.mjs" %*');
  });

  it("заголовок helper не затирает X-Taskless-Data и User-Agent, чужой заголовок уходит", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({
      apiUrl: server.url,
      helper: "#!/bin/sh\nprintf '%s\\n' '{\"Authorization\":\"Bearer tldev_test\",\"X-Taskless-Data\":\"none\",\"User-Agent\":\"curl\",\"X-Workspace-Id\":\"w1\"}'\n",
    });
    const out = await runTl(["call", "get_task", '{"id":"X-1"}'], home);
    expect(out.status, out.stderr).toBe(0);
    const hit = firstHit(server);
    expect(hit.headers["x-taskless-data"]).toBe("full");
    expect(hit.headers["user-agent"]).toBe(`taskless-tl/${pluginVersion()}`);
    expect(hit.headers["x-workspace-id"]).toBe("w1");
  });

  it("нет ключа data — печатает structuredContent без display", async () => {
    const structured = { display: DISPLAY, task: { slug: "X-1" } };
    const server = await fakeServer((res) => jsonOk(res, { content: [{ type: "text", text: DISPLAY }], structuredContent: structured }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", '{"id":"X-1"}'], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe('{"task":{"slug":"X-1"}}\n');
    expect(JSON.parse(out.stdout)).toEqual({ task: { slug: "X-1" } });
    expect(Object.hasOwn(JSON.parse(out.stdout) as object, "display")).toBe(false);
    expect(out.stdout).not.toContain(DISPLAY);
  });

  it("только display — пустой объект, не текст для модели", async () => {
    const server = await fakeServer((res) => jsonOk(res, {
      content: [{ type: "text", text: DISPLAY }],
      structuredContent: { display: DISPLAY },
    }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("{}\n");
  });

  it("нет ключей data и display — объект печатается как есть", async () => {
    const structured = { tasks: [{ slug: "X-1" }] };
    const server = await fakeServer((res) => jsonOk(res, { structuredContent: structured }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "list_tasks", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe(`${JSON.stringify(structured)}\n`);
  });

  it("ключ data важнее соседних полей, вложенный display внутри data остаётся", async () => {
    const data = { id: "X-1", display: "поле данных" };
    const server = await fakeServer((res) => jsonOk(res, {
      structuredContent: { display: DISPLAY, data, task: { slug: "не-это" } },
    }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(data);
  });

  it("раскладка list_tasks и create_task: jq-пути справки, без display", async () => {
    const list = {
      display: DISPLAY,
      tasks: [{ slug: "X-1" }],
      total: 1,
      hasMore: false,
      nextCursor: null,
      applied: {},
    };
    const created = { display: DISPLAY, task: { slug: "X-1" }, attachedDocuments: [] };
    const listServer = await fakeServer((res) => jsonOk(res, { structuredContent: list }));
    const listed = await runTl(["call", "list_tasks", '{"workspaceId":"w"}'], makeHome({ apiUrl: listServer.url }));
    expect(listed.status, listed.stderr).toBe(0);
    const listedJson = JSON.parse(listed.stdout) as { tasks: Array<{ slug: string }> };
    expect(listedJson.tasks.map((task) => task.slug)).toEqual(["X-1"]);
    expect(Object.hasOwn(listedJson, "display")).toBe(false);
    expect(listed.stdout).not.toContain(DISPLAY);

    const createServer = await fakeServer((res) => jsonOk(res, { structuredContent: created }));
    const made = await runTl(
      ["call", "create_task", '{"title":"…","workspaceId":"w"}'],
      makeHome({ apiUrl: createServer.url }),
    );
    expect(made.status, made.stderr).toBe(0);
    expect((JSON.parse(made.stdout) as { task: { slug: string } }).task.slug).toBe("X-1");
    expect(Object.hasOwn(JSON.parse(made.stdout) as object, "display")).toBe(false);
    expect(made.stdout).not.toContain(DISPLAY);
  });

  it("--text на форме без ключа data печатает текст для модели", async () => {
    const server = await fakeServer((res) => jsonOk(res, {
      content: [{ type: "text", text: DISPLAY }, { type: "text", text: "вторая строка" }],
      structuredContent: { display: DISPLAY, task: { slug: "X-1" } },
    }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "--text", "get_task", '{"id":"X-1"}'], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("видимый текст\nвторая строка\n");
    expect(out.stdout).not.toContain("X-1");
  });

  it("data: null — строка null, не весь structuredContent", async () => {
    const server = await fakeServer((res) => jsonOk(res, {
      content: [{ type: "text", text: DISPLAY }],
      structuredContent: { display: DISPLAY, data: null },
    }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("null\n");
  });

  it("перенос и кавычка внутри data остаются одной строкой JSON", async () => {
    const data = { note: "a\nb\"c" };
    const server = await fakeServer((res) => jsonOk(res, { structuredContent: { data } }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe(`${JSON.stringify(data)}\n`);
  });

  it("нет structuredContent — текст ответа", async () => {
    const server = await fakeServer((res) => jsonOk(res, { content: [{ type: "text", text: "только текст" }] }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("только текст\n");
  });

  it("text/event-stream разбирается так же, как application/json", async () => {
    const server = await fakeServer((res) => sseOk(res, success));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", '{"id":"X-1"}'], home);
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(DATA);
    expect(firstHit(server).headers.accept).toContain("text/event-stream");
  });

  it("кадр SSE без пустой строки в конце и комментарий keepalive не мешают data", async () => {
    const server = await fakeServer((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`: keepalive\nevent: message\ndata: ${rpc({ structuredContent: { data: DATA } })}`);
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(DATA);
  });

  it("isError — код 1, stdout пуст, текст ошибки в stderr", async () => {
    const server = await fakeServer((res) => jsonOk(res, {
      isError: true,
      content: [{ type: "text", text: "задача не найдена" }],
      structuredContent: { data: DATA },
    }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", '{"id":"X-1"}'], home);
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("задача не найдена");
    expect(out.stderr).not.toContain("tldev_test");
  });

  it("HTTP 500 — код 2, в stderr адрес, без фразы про песочницу", async () => {
    const server = await fakeServer((res) => jsonOk(res, success, 500));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(`${server.url}/mcp?role=full`);
    expect(out.stderr).toContain("500");
    expect(out.stderr).not.toContain("песочнице");
    expect(out.stderr).not.toContain("tldev_test");
  });

  it("HTTP 401 — код 2, токен не печатается", async () => {
    const server = await fakeServer((res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(server.url);
    expect(out.stderr).not.toContain("tldev_test");
    expect(out.stderr).not.toContain("песочнице");
  });

  it("отказ соединения — код 2, адрес и фраза про песочницу", async () => {
    const probe = await fakeServer((res) => res.end());
    const port = new URL(probe.url).port;
    await closers.pop()?.();
    const home = makeHome({ apiUrl: `http://127.0.0.1:${port}` });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(`http://127.0.0.1:${port}/mcp?role=full`);
    expect(out.stderr).toContain("ECONNREFUSED");
    expect(out.stderr).toContain("если агент запущен в песочнице без сети, разрешите команде выход в сеть");
  });

  it("JSON-RPC error — код 2, stdout пуст, в stderr адрес и сообщение", async () => {
    const server = await fakeServer((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }));
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(server.url);
    expect(out.stderr).toContain("Method not found");
    expect(out.stderr).not.toContain("песочнице");
  });

  it("оборванное тело — код 2 и пустой stdout", async () => {
    const server = await fakeServer((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"jsonrpc":"2.0","result":{"structuredContent":{"data":');
      res.destroy();
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
  });

  it("пустое тело 200 — код 2", async () => {
    const server = await fakeServer((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("");
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(server.url);
  });

  it("без mcp-headers — код 3 и подсказка tl login, запроса нет", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url, helper: false });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(3);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("нет ключа Taskless: выполните tl login");
    expect(server.hits).toHaveLength(0);
  });

  it("helper упал или напечатал не объект строк — код 3, запроса нет", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const broken = ["#!/bin/sh\nexit 1\n", "#!/bin/sh\nprintf '%s\\n' 'не json'\n", "#!/bin/sh\nprintf '%s\\n' '{\"Authorization\":1}'\n"];
    for (const helper of broken) {
      server.hits.length = 0;
      const home = makeHome({ apiUrl: server.url, helper });
      const out = await runTl(["call", "get_task", "{}"], home);
      expect(out.status, helper).toBe(3);
      expect(out.stderr).toContain("tl login");
      expect(server.hits).toHaveLength(0);
    }
  });

  it("BOM в выводе helper не мешает ключу", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({
      apiUrl: server.url,
      helper: "#!/bin/sh\nprintf '\\357\\273\\277%s\\n' '{\"Authorization\":\"Bearer tldev_test\"}'\n",
    });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(firstHit(server).headers.authorization).toBe("Bearer tldev_test");
  });

  it("зависший mcp-headers — код 3, не ждёт вечно", async () => {
    const home = makeHome({ apiUrl: "https://taskless.ru", helper: "#!/bin/sh\nsleep 30\n" });
    const out = await runTl(["call", "get_task", "{}"], home, { timeout: 12_000 });
    expect(out.status).toBe(3);
    expect(out.stderr).toContain("tl login");
  }, 15_000);

  it("формат хука с CRLF и хвостовым слэшем бьёт в /api/mcp, не в /api/api/mcp", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: `${server.url}/api/\r\n` });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(firstHit(server).url).toBe("/api/mcp?role=full");
  });

  it("сырой адрес петли без /api бьёт в /mcp, как прямой порт API", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: `${server.url}/\n` });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(firstHit(server).url).toBe("/mcp?role=full");
  });

  it("без файла база как у хука, запрос клеит /mcp", () => {
    const src = readFileSync(tlPath, "utf8");
    expect(src).toContain('const DEFAULT_API = "https://taskless.ru/api";');
    expect(src).toContain("${readApiBase()}/mcp?role=full");
    expect(src).not.toContain("${readApiBase()}/api/mcp");
  });

  it("http мимо петли и userinfo — код 2, ключ не уходит", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const offLoop = makeHome({ apiUrl: server.url.replace("127.0.0.1", "0.0.0.0"), helper: "#!/bin/sh\nprintf '%s\\n' '{\"Authorization\":\"Bearer tldev_test\"}'\n" });
    const denied = await runTl(["call", "get_task", "{}"], offLoop);
    expect(denied.status).toBe(2);
    expect(denied.stdout).toBe("");
    expect(server.hits).toHaveLength(0);

    const userinfo = makeHome({ apiUrl: `http://user:secret@${server.url.slice("http://".length)}/` });
    const leaked = await runTl(["call", "get_task", "{}"], userinfo);
    expect(leaked.status).toBe(2);
    expect(leaked.stderr).not.toContain("secret");
    expect(leaked.stderr).not.toContain("tldev_test");
    expect(server.hits).toHaveLength(0);
  });

  it("редирект не уносит Authorization на другой адрес", async () => {
    const sink = await fakeServer((res) => jsonOk(res, success));
    const server = await fakeServer((res) => {
      res.writeHead(302, { location: `${sink.url}/api/mcp?role=full` });
      res.end();
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(sink.hits).toHaveLength(0);
    expect(out.stderr).not.toContain("tldev_test");
  });

  it("--text печатает текстовый content, без data и без картинки", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "--text", "get_task", '{"id":"X-1"}'], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("видимый текст\nвторая строка\n");
    expect(out.stdout).not.toContain("X-1");
    expect(out.stdout).not.toContain("AAAA");
  });

  it("- читает аргументы из stdin", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "create_task", "-", "--text"], home, { input: '{"title":"привет","workspaceId":"w1"}\n' });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("видимый текст\nвторая строка\n");
    expect(firstHit(server).body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_task", arguments: { title: "привет", workspaceId: "w1" } },
    });
  });

  it("аргументы не JSON и не объект — код 2, запроса нет", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url });
    for (const raw of ["не-json", "[]", "null", "\"строка\""]) {
      server.hits.length = 0;
      const out = await runTl(["call", "get_task", raw], home);
      expect(out.status, raw).toBe(2);
      expect(out.stdout).toBe("");
      expect(server.hits).toHaveLength(0);
    }
  });

  it("неизвестный флаг и нет аргументов — код 2, запроса нет", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url });
    const flag = await runTl(["call", "get_task", "{}", "--json"], home);
    expect(flag.status).toBe(2);
    expect(server.hits).toHaveLength(0);
    const missing = await runTl(["call"], home);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");
    expect(server.hits).toHaveLength(0);
  });

  it("два параллельных вызова получают каждый свой data", async () => {
    const server = await fakeServer((res, raw) => {
      const sent = JSON.parse(raw) as { params: { arguments: { id: string } } };
      jsonOk(res, { structuredContent: { data: { id: sent.params.arguments.id } } });
    });
    const home = makeHome({ apiUrl: server.url });
    const run = (id: string) => new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [tlPath, "call", "get_task", JSON.stringify({ id })], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.on("close", (status) => resolve({ status, stdout }));
    });
    const [a, b] = await Promise.all([run("A-1"), run("B-2")]);
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    expect(JSON.parse(a.stdout)).toEqual({ id: "A-1" });
    expect(JSON.parse(b.stdout)).toEqual({ id: "B-2" });
    expect(server.hits).toHaveLength(2);
  });
});

describe("bin/tl и границы файла", () => {
  it("tl.mjs импортирует только node:*", () => {
    expect(existsSync(tlPath)).toBe(true);
    const src = readFileSync(tlPath, "utf8");
    const specs = [
      ...src.matchAll(/\bfrom\s*["']([^"']+)["']/g),
      ...src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
      ...src.matchAll(/\brequire\s*\(\s*["']([^"']+)["']/g),
      ...src.matchAll(/^\s*import\s+["']([^"']+)["']/gm),
    ].flatMap((match) => (match[1] ? [match[1]] : []));
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) expect(spec.startsWith("node:")).toBe(true);
  });

  it("Windows-ветка зовёт mcp-headers.ps1 через powershell -File", () => {
    expect(existsSync(tlPath)).toBe(true);
    const src = readFileSync(tlPath, "utf8");
    expect(src).toContain('["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper]');
    expect(src).toContain("mcp-headers.ps1");
    expect(src).toContain('spawnSync("sh", [helper]');
  });

  it("симлинк из другой папки запускает tl.mjs и передаёт аргументы", async () => {
    expect(existsSync(binPath)).toBe(true);
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url });
    const dir = mkdtempSync(path.join(tmpdir(), "tl-link-"));
    homes.push(dir);
    const link = path.join(dir, "tl");
    symlinkSync(path.relative(dir, binPath), link);
    const out = await runTl(["call", "get_task", '{"id":"X-1"}'], home, { bin: link, cwd: dir });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(DATA);
    expect(firstHit(server).url).toBe("/mcp?role=full");
  });

  it("нет node — код 2 и «tl: нужен node»", async () => {
    expect(existsSync(binPath)).toBe(true);
    const home = makeHome();
    const out = await runTl(["call", "get_task", "{}"], home, { bin: binPath, path: path.join(tmpdir(), "tl-no-node") });
    expect(out.status, out.stderr).toBe(2);
    expect(out.stderr).toContain("tl: нужен node");
    expect(out.stdout).toBe("");
  });
});

const CATALOG = ["create_task", "create_document", "update_task", "get_task", "list_tasks", "swarm_run_upsert", "add_comment"];

// vitest ставит сразу NO_COLOR и FORCE_COLOR, и node пишет предупреждение в stderr ребёнка.
function tlText(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\(node:\d+\)/.test(line) && !line.startsWith("(Use `node --trace-warnings"))
    .join("\n");
}

function catalogResult() {
  return { tools: CATALOG.map((name) => ({ name, inputSchema: { type: "object", properties: {} } })) };
}

const CREATE_TASK = {
  name: "create_task",
  description: "Создать задачу. ТУЛХВОСТ не печатать.",
  inputSchema: {
    type: "object",
    required: ["title"],
    properties: {
      title: {
        type: "string",
        minLength: 1,
        maxLength: 200,
        description: "Название задачи. ПОЛЕХВОСТ не печатать.",
      },
      priority: {
        type: "string",
        enum: ["low", "medium", "high"],
        description: "Приоритет. ПОЛЕХВОСТ про шкалу.",
      },
      payload: {
        type: "object",
        properties: { secretNested: { type: "string", description: "скрыто" } },
        description: "Вложенный объект. ПОЛЕХВОСТ внутри.",
      },
      labelIds: { type: "array", items: { type: "string" } },
      kind: { type: "array", items: { type: "string", enum: ["a", "b"] } },
      description: {
        anyOf: [
          { type: "string" },
          { type: "object", properties: { secretNested: { type: "string" } } },
        ],
        description: "Текст или документ. ПОЛЕХВОСТ про формат.",
      },
      hostId: { type: ["string", "null"] },
      estimateHours: { type: "number" },
      meta: {
        properties: { secretNested: { type: "string" } },
        description: "Мета. ПОЛЕХВОСТ.",
      },
      acceptanceChecks: {
        type: "array",
        items: { type: "object", properties: { secretNested: { type: "string" } } },
      },
      sprintIds: {
        type: "array",
        description: "Спринты (в т.ч. разных борд); главнее sprintId. ПОЛЕХВОСТ.",
      },
    },
  },
};

const SCHEMA_TEXT = [
  "title string обязательно Название задачи.",
  "priority string необязательно low|medium|high Приоритет.",
  "payload object необязательно Вложенный объект.",
  "labelIds array необязательно",
  "kind array необязательно a|b",
  "description string|object необязательно Текст или документ.",
  "hostId string|null необязательно",
  "estimateHours number необязательно",
  "meta object необязательно Мета.",
  "acceptanceChecks array необязательно",
  "sprintIds array необязательно Спринты (в т.ч. разных борд); главнее sprintId.",
].join("\n");

describe("tl tools", () => {
  it("печатает имена из tools/list по одному в строке", async () => {
    const server = await fakeServer((res) => jsonOk(res, catalogResult()));
    const home = makeHome({ apiUrl: `${server.url}/api\n` });
    const out = await runTl(["tools"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe(`${CATALOG.join("\n")}\n`);
    expect(out.stdout).not.toContain("inputSchema");
    expect(server.hits).toHaveLength(1);
    const hit = firstHit(server);
    expect(hit.method).toBe("POST");
    expect(hit.url).toBe("/api/mcp?role=full");
    expect(hit.body).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(hit.headers.authorization).toBe("Bearer tldev_test");
    expect(hit.headers["x-taskless-data"]).toBe("full");
    expect(hit.headers["user-agent"]).toBe(`taskless-tl/${pluginVersion()}`);
    expect(out.stderr).not.toContain("tldev_test");
  });

  it("пустой список — код 0 и пустой stdout, запись без имени пропускается", async () => {
    const server = await fakeServer((res) => jsonOk(res, { tools: [] }));
    const home = makeHome({ apiUrl: server.url });
    const empty = await runTl(["tools"], home);
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toBe("");

    server.hits.length = 0;
    const mixed = await fakeServer((res) => jsonOk(res, {
      tools: [{ name: "a" }, { description: "нет имени" }, { name: "" }, { name: "b\ninjected" }, { name: "c" }],
    }));
    const homeMixed = makeHome({ apiUrl: mixed.url });
    const out = await runTl(["tools"], homeMixed);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("a\nc\n");
  });

  it("нет ключа — код 3, запроса нет", async () => {
    const server = await fakeServer((res) => jsonOk(res, catalogResult()));
    const home = makeHome({ apiUrl: server.url, helper: false });
    const out = await runTl(["tools"], home);
    expect(out.status).toBe(3);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("tl login");
    expect(server.hits).toHaveLength(0);
  });

  it("HTTP 500 и ответ без массива tools — код 2, stdout пуст", async () => {
    const server = await fakeServer((res) => jsonOk(res, catalogResult(), 500));
    const home = makeHome({ apiUrl: server.url });
    const http = await runTl(["tools"], home);
    expect(http.status).toBe(2);
    expect(http.stdout).toBe("");
    expect(http.stderr).toContain(`${server.url}/mcp?role=full`);
    expect(http.stderr).not.toContain("tldev_test");

    const broken = await fakeServer((res) => jsonOk(res, { ok: true }));
    const homeBroken = makeHome({ apiUrl: broken.url });
    const out = await runTl(["tools"], homeBroken);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(broken.url);
  });

  it("text/event-stream разбирается так же", async () => {
    const server = await fakeServer((res) => sseOk(res, { tools: [{ name: "get_task" }, { name: "create_task" }] }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["tools"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("get_task\ncreate_task\n");
  });

  it("оборванное тело — код 2 и пустой stdout", async () => {
    const server = await fakeServer((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"jsonrpc":"2.0","result":{"tools":');
      res.destroy();
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["tools"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
  });

  it("isError — код 1, имена из того же объекта не печатаются", async () => {
    const server = await fakeServer((res) => jsonOk(res, {
      isError: true,
      content: [{ type: "text", text: "нельзя" }],
      tools: [{ name: "secret_tool" }],
    }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["tools"], home);
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("нельзя");
    expect(out.stderr).not.toContain("secret_tool");
  });

  it("лишний аргумент — код 2 до сети и до ключа", async () => {
    const server = await fakeServer((res) => jsonOk(res, catalogResult()));
    const home = makeHome({ apiUrl: server.url, helper: false });
    const out = await runTl(["tools", "лишнее"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(server.hits).toHaveLength(0);
  });
});

describe("tl schema", () => {
  it("tl schema create_task печатает строку title с типом и пометкой обязательно и не печатает второе предложение", async () => {
    const server = await fakeServer((res) => jsonOk(res, { tools: [CREATE_TASK, { name: "get_task" }] }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["schema", "create_task"], home);
    expect(out.status, out.stderr).toBe(0);
    const title = out.stdout.split("\n").find((line) => line.startsWith("title "));
    expect(title).toContain("string");
    expect(title).toContain("обязательно");
    expect(title).not.toContain("ПОЛЕХВОСТ");
    expect(out.stdout).not.toContain("ПОЛЕХВОСТ");
    expect(out.stdout).not.toContain("ТУЛХВОСТ");
    expect(out.stdout).toBe(`${SCHEMA_TEXT}\n`);
    expect(out.stdout).not.toContain("secretNested");
    expect(out.stdout).not.toContain("minLength");
    expect(out.stdout).not.toContain("{");
    expect(out.stdout).not.toContain("get_task");
    expect(firstHit(server).body).toMatchObject({ method: "tools/list" });
  });

  it("первое предложение кончается и перед строчной, аббревиатура т.е. не режет", async () => {
    const tool = {
      name: "set_task_blocker",
      inputSchema: {
        type: "object",
        properties: {
          blockerTaskId: {
            type: "string",
            description: "Задача-блокер (её делают первой). cuid ИЛИ slug вида PROJ-42.",
          },
          parallelGroup: {
            type: "string",
            description: "Одна группа по файлам и зоне. null снимает.",
          },
          effort: {
            type: "string",
            description: "Усилие независимо от model. high+ — разбор документации. Не указан — по умолчанию.",
          },
          limit: {
            type: "string",
            description: "Лимит один. 2 — второе предложение.",
          },
          ieCap: {
            type: "string",
            description: "Смотри (т.е. Создай задачу). Второе предложение про хвост.",
          },
          tpCap: {
            type: "string",
            description: "Смотри (т.п. Дальше текст). Второе.",
          },
          sprintIds: {
            type: "array",
            description: "Спринты (в т.ч. разных борд); главнее sprintId. ПОЛЕХВОСТ.",
          },
        },
      },
    };
    const server = await fakeServer((res) => jsonOk(res, { tools: [tool] }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["schema", "set_task_blocker"], home);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe(`${[
      "blockerTaskId string необязательно Задача-блокер (её делают первой).",
      "parallelGroup string необязательно Одна группа по файлам и зоне.",
      "effort string необязательно Усилие независимо от model.",
      "limit string необязательно Лимит один.",
      "ieCap string необязательно Смотри (т.е. Создай задачу).",
      "tpCap string необязательно Смотри (т.п. Дальше текст).",
      "sprintIds array необязательно Спринты (в т.ч. разных борд); главнее sprintId.",
    ].join("\n")}\n`);
    expect(out.stdout).not.toContain("cuid");
    expect(out.stdout).not.toContain("null снимает");
    expect(out.stdout).not.toContain("high+");
    expect(out.stdout).not.toContain("ПОЛЕХВОСТ");
    expect(out.stdout).not.toContain("Второе");
  });

  it("описание без точки длиннее 160 знаков обрезается с многоточием", async () => {
    const long = "а".repeat(500);
    const exact = "в".repeat(160);
    const over = "г".repeat(161);
    const far = `${"Б".repeat(170)} конец. Хвост не печатать.`;
    const tool = {
      name: "note",
      inputSchema: {
        type: "object",
        properties: {
          long: { type: "string", description: long },
          exact: { type: "string", description: exact },
          over: { type: "string", description: over },
          far: { type: "string", description: far },
        },
      },
    };
    const server = await fakeServer((res) => jsonOk(res, { tools: [tool] }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["schema", "note"], home);
    expect(out.status, out.stderr).toBe(0);
    const desc = (line: string) => {
      const prefix = `${line.split(" ")[0]} string необязательно `;
      const full = out.stdout.split("\n").find((item) => item.startsWith(`${line.split(" ")[0]} `));
      expect(full?.startsWith(prefix)).toBe(true);
      return full!.slice(prefix.length);
    };
    const longDesc = desc("long x");
    expect(longDesc.length).toBeLessThanOrEqual(160);
    expect(longDesc).toBe(`${"а".repeat(159)}…`);
    expect(out.stdout).not.toContain("а".repeat(160));
    expect(desc("exact x")).toBe(exact);
    expect(desc("over x")).toBe(`${"г".repeat(159)}…`);
    const farDesc = desc("far x");
    expect(farDesc.length).toBeLessThanOrEqual(160);
    expect(farDesc.endsWith("…")).toBe(true);
    expect(out.stdout).not.toContain("Хвост");
    expect(out.stdout).not.toContain("конец");
  });

  it("тул без полей — код 0 и пустой stdout", async () => {
    const server = await fakeServer((res) => jsonOk(res, {
      tools: [{ name: "ping" }, { name: "pong", inputSchema: { type: "object", properties: {} } }],
    }));
    const home = makeHome({ apiUrl: server.url });
    const ping = await runTl(["schema", "ping"], home);
    expect(ping.status, ping.stderr).toBe(0);
    expect(ping.stdout).toBe("");
    const pong = await runTl(["schema", "pong"], home);
    expect(pong.status, pong.stderr).toBe(0);
    expect(pong.stdout).toBe("");
  });

  it("нет ключа и HTTP 500 — коды 3 и 2, stdout пуст", async () => {
    const server = await fakeServer((res) => jsonOk(res, { tools: [CREATE_TASK] }, 500));
    const noKey = makeHome({ apiUrl: server.url, helper: false });
    const denied = await runTl(["schema", "create_task"], noKey);
    expect(denied.status).toBe(3);
    expect(denied.stdout).toBe("");
    expect(server.hits).toHaveLength(0);

    const home = makeHome({ apiUrl: server.url });
    const http = await runTl(["schema", "create_task"], home);
    expect(http.status).toBe(2);
    expect(http.stdout).toBe("");
    expect(http.stderr).toContain(server.url);
    expect(http.stderr).not.toContain("tldev_test");
  });

  it("без имени, лишний аргумент и --text — код 2, запроса нет", async () => {
    const server = await fakeServer((res) => jsonOk(res, { tools: [CREATE_TASK] }));
    const home = makeHome({ apiUrl: server.url, helper: false });
    for (const args of [["schema"], ["schema", "create_task", "ещё"], ["schema", "--text", "create_task"]]) {
      const out = await runTl(args, home);
      expect(out.status, args.join(" ")).toBe(2);
      expect(out.stdout).toBe("");
    }
    expect(server.hits).toHaveLength(0);
  });

  it("имя с переводом строки — код 2, запроса нет", async () => {
    const server = await fakeServer((res) => jsonOk(res, catalogResult()));
    const home = makeHome({ apiUrl: server.url });
    const schema = await runTl(["schema", "create_task\nget_task"], home);
    expect(schema.status).toBe(2);
    expect(schema.stdout).toBe("");
    const call = await runTl(["call", "get_task\ncreate_task", "{}"], home);
    expect(call.status).toBe(2);
    expect(call.stdout).toBe("");
    expect(server.hits).toHaveLength(0);
  });

  it("имя из свободного текста не исполняется", async () => {
    const server = await fakeServer((res) => jsonOk(res, catalogResult()));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["schema", "$(rm)"], home);
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("неизвестный тул $(rm)");
    expect(firstHit(server).body).toMatchObject({ method: "tools/list" });
  });

  it("два параллельных schema получают каждое свою строку title", async () => {
    const server = await fakeServer((res) => jsonOk(res, { tools: [CREATE_TASK] }));
    const home = makeHome({ apiUrl: server.url });
    const [a, b] = await Promise.all([
      runTl(["schema", "create_task"], home),
      runTl(["schema", "create_task"], home),
    ]);
    expect(a.status, a.stderr).toBe(0);
    expect(b.status, b.stderr).toBe(0);
    expect(a.stdout.split("\n")[0]).toContain("обязательно");
    expect(b.stdout.split("\n")[0]).toContain("обязательно");
    expect(server.hits).toHaveLength(2);
  });
});

describe("неизвестный тул", () => {
  it("tl schema и tl call — код 1 и до трёх похожих имён в stderr", async () => {
    const server = await fakeServer((res, raw) => {
      const sent = JSON.parse(raw) as { method?: string };
      if (sent.method === "tools/list") jsonOk(res, catalogResult());
      else jsonOk(res, { isError: true, content: [{ type: "text", text: "Unknown tool: creat_task" }] });
    });
    const home = makeHome({ apiUrl: server.url });

    const schema = await runTl(["schema", "creat_task"], home);
    expect(schema.status).toBe(1);
    expect(schema.stdout).toBe("");
    expect(tlText(schema.stderr)).toBe("неизвестный тул creat_task\ncreate_task\nget_task\n");
    expect(schema.stderr).not.toContain("swarm_run_upsert");
    expect(server.hits.every((hit) => (hit.body as { method?: string }).method === "tools/list")).toBe(true);

    server.hits.length = 0;
    const call = await runTl(["call", "creat_task", "{}"], home);
    expect(call.status).toBe(1);
    expect(call.stdout).toBe("");
    expect(tlText(call.stderr)).toBe("Unknown tool: creat_task\ncreate_task\nget_task\n");
    expect(call.stderr).not.toContain("swarm_run_upsert");
    expect(call.stderr).not.toContain("tldev_test");
    const methods = server.hits.map((hit) => (hit.body as { method?: string }).method);
    expect(methods).toEqual(["tools/call", "tools/list"]);
  });

  it("дальнее имя не тянет случайные тулы, короткий запрос режется по сырому расстоянию", async () => {
    // Живой каталог: подстрока «task» есть у clear_task_role и delete_task,
    // «get» есть у forget. Алфавит после схлопывания в 1 печатает их вместо ближних.
    const names = [
      ...CATALOG,
      "clear_task_role",
      "delete_board",
      "delete_comment",
      "delete_label",
      "delete_task",
      "forget",
      "get_artifact",
      "get_branch_checks",
    ];
    const server = await fakeServer((res) => jsonOk(res, {
      tools: names.map((name) => ({ name, inputSchema: { type: "object", properties: {} } })),
    }));
    const home = makeHome({ apiUrl: server.url });

    const far = await runTl(["schema", "zzzzzzzzzz"], home);
    expect(far.status).toBe(1);
    expect(far.stdout).toBe("");
    expect(tlText(far.stderr)).toBe("неизвестный тул zzzzzzzzzz\n");
    expect(far.stderr).not.toContain("create_task");

    const task = await runTl(["schema", "task"], home);
    expect(task.status).toBe(1);
    expect(tlText(task.stderr)).toBe("неизвестный тул task\nget_task\nlist_tasks\ncreate_task\n");
    expect(task.stderr).not.toContain("clear_task_role");
    expect(task.stderr).not.toContain("delete_task");
    expect(task.stderr).not.toContain("update_task");

    const get = await runTl(["schema", "get"], home);
    expect(get.status).toBe(1);
    expect(tlText(get.stderr)).toBe("неизвестный тул get\nget_task\nget_artifact\nget_branch_checks\n");
    expect(get.stderr).not.toContain("forget");

    const del = await runTl(["schema", "delete"], home);
    expect(del.status).toBe(1);
    expect(tlText(del.stderr)).toBe("неизвестный тул delete\ndelete_task\ndelete_board\ndelete_label\n");
    expect(del.stderr).not.toContain("delete_comment");
  });

  it("ошибка тула не про неизвестное имя — без второго запроса", async () => {
    const server = await fakeServer((res) => jsonOk(res, {
      isError: true,
      content: [{ type: "text", text: "задача не найдена" }],
    }));
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "get_task", "{}"], home);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("задача не найдена");
    expect(out.stderr).not.toContain("create_task");
    expect(server.hits).toHaveLength(1);
    expect((firstHit(server).body as { method?: string }).method).toBe("tools/call");
  });

  it("повторный отказ mcp-headers не поднимает код неизвестного тула", async () => {
    const server = await fakeServer((res, raw) => {
      const sent = JSON.parse(raw) as { method?: string };
      if (sent.method === "tools/list") jsonOk(res, catalogResult());
      else jsonOk(res, { isError: true, content: [{ type: "text", text: "Unknown tool: creat_task" }] });
    });
    const home = makeHome({
      apiUrl: server.url,
      helper: [
        "#!/bin/sh",
        "mark=\"$HOME/.config/taskless/headers-once\"",
        "if [ -f \"$mark\" ]; then exit 1; fi",
        "touch \"$mark\"",
        "printf '%s\\n' '{\"Authorization\":\"Bearer tldev_test\"}'",
        "",
      ].join("\n"),
    });
    const out = await runTl(["call", "creat_task", "{}"], home);
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(tlText(out.stderr)).toBe("Unknown tool: creat_task\n");
    expect(out.stderr).not.toContain("нет ключа");
    expect(out.stderr).not.toContain("tldev_test");
    expect(server.hits).toHaveLength(1);
    expect((firstHit(server).body as { method?: string }).method).toBe("tools/call");
  });

  it("подсказка не поднимает код, если tools/list упал", async () => {
    const server = await fakeServer((res, raw) => {
      const sent = JSON.parse(raw) as { method?: string };
      if (sent.method === "tools/list") jsonOk(res, catalogResult(), 500);
      else jsonOk(res, { isError: true, content: [{ type: "text", text: "Unknown tool: creat_task" }] });
    });
    const home = makeHome({ apiUrl: server.url });
    const out = await runTl(["call", "creat_task", "{}"], home);
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(tlText(out.stderr)).toBe("Unknown tool: creat_task\n");
    expect(out.stderr).not.toContain("HTTP");
    expect(out.stderr).not.toContain("tldev_test");
  });
});

describe("tl --help", () => {
  function helpLines(stdout: string): string[] {
    return stdout.endsWith("\n") ? stdout.slice(0, -1).split("\n") : stdout.split("\n");
  }

  it("tl --help и tl без аргументов не длиннее 30 строк и содержат оба примера", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url, helper: false });
    const bare = await runTl([], home);
    const help = await runTl(["--help"], home);
    expect(bare.status, bare.stderr).toBe(0);
    expect(help.status, help.stderr).toBe(0);
    expect(bare.stderr).toBe("");
    expect(help.stderr).toBe("");
    expect(help.stdout).toBe(bare.stdout);
    const lines = helpLines(help.stdout);
    expect(lines.length).toBeLessThanOrEqual(30);
    expect(lines.length).toBeGreaterThan(0);
    expect(help.stdout).toContain("tl tools");
    expect(help.stdout).toContain("tl schema");
    expect(help.stdout).toContain("tl call");
    expect(help.stdout).toContain("jq");
    expect(help.stdout).toContain(".tasks[].slug");
    expect(help.stdout).toMatch(/while |for /);
    expect(help.stdout).toContain("create_task");
    expect(help.stdout).toContain(".task.slug");
    expect(help.stdout).toContain("gh pr");
    expect(help.stdout).toContain("tl login");
    expect(server.hits).toHaveLength(0);
  });

  it("неизвестная команда — код 2 и пустой stdout", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const home = makeHome({ apiUrl: server.url, helper: false });
    const out = await runTl(["nope"], home);
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(server.hits).toHaveLength(0);
  });
});

const LOGIN_ENV = {
  TASKLESS_KEY_STORE: "file",
  TASKLESS_DEVICE_NAME: "тестовый-ноутбук",
  TASKLESS_OS_VERSION: "6.8.0",
};
const LOGIN_TOKEN = "tldev_login_one";
const LOGIN_TOKEN_2 = "tldev_login_two";

function tasklessPaths(home: string) {
  const dir = path.join(home, ".config", "taskless");
  return {
    dir,
    helper: path.join(dir, "mcp-headers"),
    ps1: path.join(dir, "mcp-headers.ps1"),
    key: path.join(dir, "device-key"),
    tlkey: path.join(dir, "tl-key"),
    api: path.join(dir, "api-url"),
  };
}

function expectTlKey(home: string, token: string) {
  const { tlkey } = tasklessPaths(home);
  expect(readFileSync(tlkey, "utf8")).toBe(`${token}\n`);
  expect(statSync(tlkey).mode & 0o777).toBe(0o600);
}

function expectUntouchedVault(home: string) {
  const { helper, ps1, key } = tasklessPaths(home);
  expect(existsSync(helper)).toBe(false);
  expect(existsSync(ps1)).toBe(false);
  expect(existsSync(key)).toBe(false);
}

interface TokenReply {
  status: number;
  body: unknown;
  retryAfter?: string;
}

function flowServer(opts: {
  interval?: number;
  expires?: number;
  uri?: string | null;
  token?: (poll: number) => TokenReply;
  deviceStatus?: number;
  redirect?: string;
} = {}) {
  let polls = 0;
  const uri = opts.uri === undefined ? "https://verify.example/connect?code=ABCD-EFGH" : opts.uri;
  return fakeServer((res, _raw, req) => {
    const url = req.url ?? "";
    if (url.includes("/oauth/device_authorization")) {
      if (opts.redirect) {
        res.writeHead(302, { location: opts.redirect, "content-type": "text/html" });
        res.end("<a href=\"/oauth/token\">go</a>");
        return;
      }
      if (opts.deviceStatus && opts.deviceStatus !== 200) {
        res.writeHead(opts.deviceStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "server_error" }));
        return;
      }
      const payload: Record<string, unknown> = {
        device_code: "devcode-1",
        user_code: "ABCD-EFGH",
        expires_in: opts.expires ?? 600,
        interval: opts.interval ?? 0,
      };
      if (uri !== null) payload.verification_uri_complete = uri;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    if (url.includes("/oauth/token")) {
      polls += 1;
      const next = opts.token ? opts.token(polls) : { status: 200, body: { access_token: LOGIN_TOKEN } };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (next.retryAfter) headers["retry-after"] = next.retryAfter;
      res.writeHead(next.status, headers);
      res.end(JSON.stringify(next.body));
      return;
    }
    if (url.includes("/auth/me")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (url.includes("/mcp")) {
      jsonOk(res, success);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("no");
  });
}

function deviceHit(server: Fake): Hit {
  const hit = server.hits.find((item) => item.url.includes("/oauth/device_authorization"));
  if (!hit) throw new Error("нет device_authorization");
  return hit;
}

function tokenHits(server: Fake): Hit[] {
  return server.hits.filter((item) => item.url.includes("/oauth/token"));
}

describe("tl login", () => {
  it("без ключа печатает адрес, кладёт tl-key 0600, и следующий tl call уходит с этим ключом", async () => {
    const uri = "https://verify.example/connect?code=ABCD-EFGH";
    const server = await flowServer({ uri });
    const home = makeHome({ apiUrl: `${server.url}\n`, helper: false });
    const out = await runTl(["login"], home, { env: LOGIN_ENV });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain(uri);
    expect(out.stdout).toContain("ключ сохранён в файле ~/.config/taskless/tl-key.");
    expect(out.stdout).not.toContain(LOGIN_TOKEN);
    expect(out.stderr).not.toContain(LOGIN_TOKEN);
    expectTlKey(home, LOGIN_TOKEN);
    expectUntouchedVault(home);
    const started = deviceHit(server);
    expect(started.method).toBe("POST");
    expect(started.url).toBe("/oauth/device_authorization");
    expect(started.headers["content-type"]).toContain("application/json");
    expect(started.body).toMatchObject({
      client_id: "taskless-device",
      device_name: "тестовый-ноутбук",
      agents: [],
      client_version: pluginVersion(),
      platform: process.platform === "darwin" ? "macos" : "linux",
      os_version: "6.8.0",
    });
    expect(tokenHits(server)).toHaveLength(1);
    expect(tokenHits(server)[0]?.body).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "devcode-1",
      client_id: "taskless-device",
    });

    const call = await runTl(["call", "get_task", '{"id":"X-1"}'], home, { env: LOGIN_ENV });
    expect(call.status, call.stderr).toBe(0);
    expect(JSON.parse(call.stdout)).toEqual(DATA);
    const mcp = server.hits.filter((item) => item.url.includes("/mcp"));
    expect(mcp).toHaveLength(1);
    expect(mcp[0]?.url).toBe("/mcp?role=full");
    expect(mcp[0]?.headers.authorization).toBe(`Bearer ${LOGIN_TOKEN}`);
  });

  it("tl-key уже есть — вход уже выполнен, --url базу не трогает; --force пишет новый ключ", async () => {
    const server = await flowServer({
      token: () => ({ status: 200, body: { access_token: LOGIN_TOKEN_2 } }),
    });
    const home = makeHome({ apiUrl: `${server.url}\n# хвост\n`, helper: false });
    const paths = tasklessPaths(home);
    mkdirSync(path.dirname(paths.tlkey), { recursive: true });
    writeFileSync(paths.tlkey, `${LOGIN_TOKEN}\n`);
    chmodSync(paths.tlkey, 0o600);
    const apiBefore = readFileSync(paths.api, "utf8");

    const again = await runTl(["login", "--url", `${server.url}/api`], home, { env: LOGIN_ENV });
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("Вход уже выполнен.");
    expect(server.hits).toHaveLength(0);
    expect(readFileSync(paths.tlkey, "utf8")).toBe(`${LOGIN_TOKEN}\n`);
    expect(readFileSync(paths.api, "utf8")).toBe(apiBefore);
    expectUntouchedVault(home);

    const forced = await runTl(["login", "--force"], home, { env: LOGIN_ENV });
    expect(forced.status, forced.stderr).toBe(0);
    expect(forced.stdout).toContain("https://verify.example/connect?code=ABCD-EFGH");
    expect(forced.stdout).toContain("ключ сохранён в файле ~/.config/taskless/tl-key.");
    expect(forced.stdout).not.toContain("Вход уже выполнен.");
    expectTlKey(home, LOGIN_TOKEN_2);
    expectUntouchedVault(home);
    expect(readFileSync(paths.api, "utf8")).toBe(apiBefore);
    expect(server.hits.filter((item) => item.url.includes("/oauth/device_authorization"))).toHaveLength(1);

    const call = await runTl(["call", "get_task", "{}"], home, { env: LOGIN_ENV });
    expect(call.status, call.stderr).toBe(0);
    const mcp = server.hits.filter((item) => item.url.includes("/mcp"));
    expect(mcp).toHaveLength(1);
    expect(mcp[0]?.headers.authorization).toBe(`Bearer ${LOGIN_TOKEN_2}`);
  });

  it("helper без tl-key — вход уже выполнен; --force кладёт tl-key и helper не трогает", async () => {
    const server = await flowServer({
      token: () => ({ status: 200, body: { access_token: LOGIN_TOKEN_2 } }),
    });
    const script = "#!/bin/sh\nprintf '%s\\n' '{\"Authorization\":\"Bearer helper_old\"}'\n";
    const home = makeHome({ apiUrl: `${server.url}\n`, helper: script });
    const paths = tasklessPaths(home);
    const helperBefore = readFileSync(paths.helper, "utf8");
    const again = await runTl(["login"], home, { env: LOGIN_ENV });
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain("Вход уже выполнен.");
    expect(server.hits).toHaveLength(0);
    expect(existsSync(paths.tlkey)).toBe(false);
    expect(readFileSync(paths.helper, "utf8")).toBe(helperBefore);
    expect(existsSync(paths.key)).toBe(false);

    const forced = await runTl(["login", "--force"], home, { env: LOGIN_ENV });
    expect(forced.status, forced.stderr).toBe(0);
    expectTlKey(home, LOGIN_TOKEN_2);
    expect(readFileSync(paths.helper, "utf8")).toBe(helperBefore);
    expect(existsSync(paths.key)).toBe(false);
    expect(server.hits.filter((item) => item.url.includes("/oauth/device_authorization"))).toHaveLength(1);
  });

  it("tl call берёт tl-key раньше helper, без обоих — код 3", async () => {
    const server = await fakeServer((res) => jsonOk(res, success));
    const script = "#!/bin/sh\nprintf '%s\\n' '{\"Authorization\":\"Bearer helper_old\"}'\n";
    const home = makeHome({ apiUrl: `${server.url}/api\n`, helper: script });
    const paths = tasklessPaths(home);
    writeFileSync(paths.tlkey, `${LOGIN_TOKEN}\n`);
    chmodSync(paths.tlkey, 0o600);
    const withKey = await runTl(["call", "get_task", "{}"], home, { env: LOGIN_ENV });
    expect(withKey.status, withKey.stderr).toBe(0);
    expect(server.hits[0]?.headers.authorization).toBe(`Bearer ${LOGIN_TOKEN}`);

    rmSync(paths.tlkey);
    server.hits.length = 0;
    const withHelper = await runTl(["call", "get_task", "{}"], home, { env: LOGIN_ENV });
    expect(withHelper.status, withHelper.stderr).toBe(0);
    expect(server.hits[0]?.headers.authorization).toBe("Bearer helper_old");

    rmSync(paths.helper);
    server.hits.length = 0;
    const none = await runTl(["call", "get_task", "{}"], home, { env: LOGIN_ENV });
    expect(none.status).toBe(3);
    expect(none.stderr).toContain("tl login");
    expect(none.stdout).toBe("");
    expect(server.hits).toHaveLength(0);
  });

  it("--url пишет базу после входа и не клеит второй /api", async () => {
    const server = await flowServer();
    const base = `${server.url}/api`;
    const home = makeHome({ helper: false });
    const apiFile = tasklessPaths(home).api;
    mkdirSync(path.dirname(apiFile), { recursive: true });
    writeFileSync(apiFile, "http://old.example/api\n# хвост оставить\n");
    const out = await runTl(["login", "--url", base], home, { env: LOGIN_ENV });
    expect(out.status, out.stderr).toBe(0);
    const text = readFileSync(apiFile, "utf8");
    expect(text.split(/\r?\n/)[0]).toBe(base);
    expect(text).toContain("# хвост оставить");
    expect(deviceHit(server).url).toBe("/api/oauth/device_authorization");
    expect(tokenHits(server)[0]?.url).toBe("/api/oauth/token");
    expectTlKey(home, LOGIN_TOKEN);
    expectUntouchedVault(home);
    const call = await runTl(["call", "get_task", "{}"], home, { env: LOGIN_ENV });
    expect(call.status, call.stderr).toBe(0);
    const mcp = server.hits.find((item) => item.url.includes("/mcp"));
    expect(mcp?.url).toBe("/api/mcp?role=full");
    expect(mcp?.headers.authorization).toBe(`Bearer ${LOGIN_TOKEN}`);
  });

  it("неудачный --url не пишет api-url и не клеит второй /api", async () => {
    const home = makeHome({ apiUrl: "https://keep.example/api\n# хвост\n", helper: false });
    const api = tasklessPaths(home).api;
    const before = readFileSync(api, "utf8");
    const out = await runTl(["login", "--url", "https://example.test/api"], home, { env: LOGIN_ENV, timeout: 20_000 });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("https://example.test/api/oauth/device_authorization");
    expect(out.stderr).not.toContain("https://example.test/api/api/");
    expect(readFileSync(api, "utf8")).toBe(before);
    expect(existsSync(tasklessPaths(home).tlkey)).toBe(false);
    expectUntouchedVault(home);
  }, 30_000);

  it("плохой --url, лишний аргумент и --force не у login — код 2, запроса нет", async () => {
    const server = await flowServer();
    const home = makeHome({ apiUrl: server.url, helper: false });
    const apiBefore = readFileSync(tasklessPaths(home).api, "utf8");
    for (const args of [
      ["login", "--url", "http://evil.example/api"],
      ["login", "--url", "http://user:pass@127.0.0.1/api"],
      ["login", "--url"],
      ["login", "лишнее"],
      ["call", "get_task", "{}", "--force"],
    ]) {
      server.hits.length = 0;
      const out = await runTl(args, home, { env: LOGIN_ENV });
      expect(out.status, args.join(" ")).toBe(2);
      expect(out.stdout, args.join(" ")).toBe("");
      expect(server.hits, args.join(" ")).toHaveLength(0);
      expect(readFileSync(tasklessPaths(home).api, "utf8"), args.join(" ")).toBe(apiBefore);
    }
    expect(existsSync(tasklessPaths(home).tlkey)).toBe(false);
    expectUntouchedVault(home);
  });

  it("--url с ? или # не переписывает базу и не зовёт сеть", async () => {
    const server = await flowServer();
    const home = makeHome({ apiUrl: `${server.url}\n# хвост\n`, helper: false });
    const api = tasklessPaths(home).api;
    const before = readFileSync(api, "utf8");
    for (const url of [
      "https://taskless.ru/api?utm=1",
      "https://taskless.ru/api#frag",
      "https://taskless.ru/api?",
      "https://taskless.ru/api#",
      "https://taskless.ru/api?utm=1#frag",
      `${server.url}?x=1`,
    ]) {
      server.hits.length = 0;
      const out = await runTl(["login", "--url", url], home, { env: LOGIN_ENV });
      expect(out.status, url).toBe(2);
      expect(out.stdout, url).toBe("");
      expect(out.stderr, url).toContain("tl: в адресе API не должно быть ? и #");
      expect(readFileSync(api, "utf8"), url).toBe(before);
      expect(server.hits, url).toHaveLength(0);
      expect(existsSync(tasklessPaths(home).tlkey), url).toBe(false);
    }
  });

  it("authorization_pending, потом ключ; отказ и просрочка ключ и базу не кладут", async () => {
    const pending = await flowServer({
      token: (poll) => poll < 2
        ? { status: 400, body: { error: "authorization_pending" } }
        : { status: 200, body: { access_token: LOGIN_TOKEN } },
    });
    const pendingHome = makeHome({ apiUrl: pending.url, helper: false });
    const ok = await runTl(["login"], pendingHome, { env: LOGIN_ENV });
    expect(ok.status, ok.stderr).toBe(0);
    expect(tokenHits(pending)).toHaveLength(2);
    expectTlKey(pendingHome, LOGIN_TOKEN);
    expectUntouchedVault(pendingHome);

    const denied = await flowServer({
      token: () => ({ status: 400, body: { error: "access_denied" } }),
    });
    const deniedHome = makeHome({ apiUrl: `${denied.url}\n# хвост\n`, helper: false });
    const deniedApi = readFileSync(tasklessPaths(deniedHome).api, "utf8");
    const no = await runTl(["login", "--url", `${denied.url}/api`], deniedHome, { env: LOGIN_ENV });
    expect(no.status).toBe(1);
    expect(no.stdout).toContain("https://verify.example/connect?code=ABCD-EFGH");
    expect(no.stderr).toContain("отклон");
    expect(existsSync(tasklessPaths(deniedHome).tlkey)).toBe(false);
    expect(readFileSync(tasklessPaths(deniedHome).api, "utf8")).toBe(deniedApi);
    expect(deviceHit(denied).url).toBe("/api/oauth/device_authorization");

    const stale = await flowServer({ expires: 0 });
    const staleHome = makeHome({ apiUrl: stale.url, helper: false });
    const old = await runTl(["login"], staleHome, { env: LOGIN_ENV });
    expect(old.status).toBe(1);
    expect(old.stderr).toContain("устар");
    expect(tokenHits(stale)).toHaveLength(0);
    expect(existsSync(tasklessPaths(staleHome).tlkey)).toBe(false);
  });

  it("interval сервера держит паузу до первого опроса", async () => {
    const server = await flowServer({ interval: 1 });
    const home = makeHome({ apiUrl: server.url, helper: false });
    const started = Date.now();
    const out = await runTl(["login"], home, { env: LOGIN_ENV, timeout: 15_000 });
    expect(out.status, out.stderr).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(tokenHits(server)).toHaveLength(1);
    expectTlKey(home, LOGIN_TOKEN);
  }, 15_000);

  it("slow_down удлиняет паузу, 429 с retry-after 0 не роняет вход", async () => {
    const slowed = await flowServer({
      token: (poll) => poll === 1
        ? { status: 400, body: { error: "slow_down" } }
        : { status: 200, body: { access_token: LOGIN_TOKEN } },
    });
    const slowHome = makeHome({ apiUrl: slowed.url, helper: false });
    const started = Date.now();
    const out = await runTl(["login"], slowHome, { env: LOGIN_ENV, timeout: 20_000 });
    expect(out.status, out.stderr).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4500);
    expect(tokenHits(slowed)).toHaveLength(2);
    expectTlKey(slowHome, LOGIN_TOKEN);

    const limited = await flowServer({
      token: (poll) => poll === 1
        ? { status: 429, body: { error: "too_many_requests" }, retryAfter: "0" }
        : { status: 200, body: { access_token: LOGIN_TOKEN_2 } },
    });
    const limitedHome = makeHome({ apiUrl: limited.url, helper: false });
    const again = await runTl(["login"], limitedHome, { env: LOGIN_ENV });
    expect(again.status, again.stderr).toBe(0);
    expect(tokenHits(limited)).toHaveLength(2);
    expectTlKey(limitedHome, LOGIN_TOKEN_2);
  }, 20_000);

  it("редирект, HTTP 500 и пустой код ключ и базу не кладут", async () => {
    const redirected = await flowServer({ redirect: "/oauth/token" });
    const redirectHome = makeHome({ apiUrl: `${redirected.url}\n`, helper: false });
    const redirectApi = readFileSync(tasklessPaths(redirectHome).api, "utf8");
    const moved = await runTl(["login", "--url", `${redirected.url}/api`], redirectHome, { env: LOGIN_ENV });
    expect(moved.status).toBe(2);
    expect(redirected.hits).toHaveLength(1);
    expect(existsSync(tasklessPaths(redirectHome).tlkey)).toBe(false);
    expect(readFileSync(tasklessPaths(redirectHome).api, "utf8")).toBe(redirectApi);

    const broken = await flowServer({ deviceStatus: 500 });
    const brokenHome = makeHome({ apiUrl: broken.url, helper: false });
    const http = await runTl(["login"], brokenHome, { env: LOGIN_ENV });
    expect(http.status).toBe(2);
    expect(http.stderr).toContain("HTTP 500");
    expect(existsSync(tasklessPaths(brokenHome).tlkey)).toBe(false);

    const empty = await fakeServer((res, _raw, req) => {
      if ((req.url ?? "").includes("/oauth/device_authorization")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ user_code: "ABCD-EFGH", verification_uri_complete: "https://verify.example/x" }));
        return;
      }
      res.writeHead(500);
      res.end("no");
    });
    const emptyHome = makeHome({ apiUrl: empty.url, helper: false });
    const missing = await runTl(["login"], emptyHome, { env: LOGIN_ENV });
    expect(missing.status).toBe(2);
    expect(existsSync(tasklessPaths(emptyHome).tlkey)).toBe(false);
  });

  it("пустой verification_uri_complete — запасная ссылка", async () => {
    const server = await flowServer({ uri: "" });
    const home = makeHome({ apiUrl: server.url, helper: false });
    const out = await runTl(["login"], home, { env: LOGIN_ENV });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("https://taskless.ru/connect?code=ABCD-EFGH");
    expectTlKey(home, LOGIN_TOKEN);
  });

  it("чужой mcp-headers не переписывается, ключ только в tl-key", async () => {
    const server = await flowServer();
    const home = makeHome({ apiUrl: server.url, helper: false });
    const helper = tasklessPaths(home).helper;
    mkdirSync(path.dirname(helper), { recursive: true });
    const foreign = "# чужой комментарий\n";
    writeFileSync(helper, foreign);
    chmodSync(helper, 0o640);
    const out = await runTl(["login"], home, { env: LOGIN_ENV });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("ключ сохранён в файле ~/.config/taskless/tl-key.");
    expect(out.stdout).not.toContain("Вход уже выполнен.");
    expect(readFileSync(helper, "utf8")).toBe(foreign);
    expect(statSync(helper).mode & 0o777).toBe(0o640);
    expect(existsSync(`${helper}.bak-taskless`)).toBe(false);
    expectTlKey(home, LOGIN_TOKEN);
    expect(existsSync(tasklessPaths(home).key)).toBe(false);
  });

  it("два параллельных login в разные HOME кладут разные ключи", async () => {
    const [a, b] = await Promise.all([flowServer(), flowServer({
      token: () => ({ status: 200, body: { access_token: LOGIN_TOKEN_2 } }),
    })]);
    const homeA = makeHome({ apiUrl: a.url, helper: false });
    const homeB = makeHome({ apiUrl: b.url, helper: false });
    const [outA, outB] = await Promise.all([
      runTl(["login"], homeA, { env: LOGIN_ENV }),
      runTl(["login"], homeB, { env: LOGIN_ENV }),
    ]);
    expect(outA.status, outA.stderr).toBe(0);
    expect(outB.status, outB.stderr).toBe(0);
    expectTlKey(homeA, LOGIN_TOKEN);
    expectTlKey(homeB, LOGIN_TOKEN_2);
    expectUntouchedVault(homeA);
    expectUntouchedVault(homeB);
  });
});
