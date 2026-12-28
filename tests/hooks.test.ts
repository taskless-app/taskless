// Хуки плагина: скрипты гоняются как есть, через sh, а gh и git подменены стабами в PATH.
// Стаб отвечает тем, что лежит в переменных окружения теста, — так проверяется решение
// хука, а не поведение настоящего GitHub.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const kitDir = fileURLToPath(new URL("..", import.meta.url));
const hook = (name: string) => path.join(kitDir, "hooks", name);

let stubDir = "";

beforeAll(() => {
  stubDir = mkdtempSync(path.join(tmpdir(), "kit-hooks-"));
  writeFileSync(
    path.join(stubDir, "gh"),
    `#!/bin/sh
# STUB_FAIL=head|runs|workflows|commits|review — обычный ответ и exit 1 только на этом вызове.
# gh api отвечает числами только для repos/acme/widget/. Чужой репозиторий — пустые счётчики,
# как репозиторий без CI: иначе тест «ссылка + -R other/empty» зелёный ещё на сломанном хуке.
fail() { [ "$STUB_FAIL" = "$1" ] && exit 1; exit 0; }
case "$*" in
  *"pr checks"*"--required"*)
    printf '%s' "$STUB_REQUIRED"
    # gh 2.88 пишет «no checks reported» на stderr и выходит с 1 ещё до фильтра --required.
    # «no required checks reported» этой подстроки не содержит и остаётся exit 0, как раньше.
    case "$STUB_REQUIRED" in
      *"no checks reported"*) exit 1 ;;
    esac
    exit 0
    ;;
  *"pr checks"*) printf '%s' "$STUB_ALL"; exit 0 ;;
  *"pr view"*headRefOid*) printf '%s\\n' "$STUB_HEAD"; fail head ;;
  *"pr view"*reviewDecision*) printf '%s\\n' "$STUB_REVIEW"; fail review ;;
  *"pr view"*url*) printf '%s\\n' "$STUB_URL"; exit 0 ;;
  *"repos/acme/widget/actions/runs"*) printf '%s\\n' "$STUB_RUNS"; fail runs ;;
  *"repos/acme/widget/actions/workflows"*) printf '%s\\n' "$STUB_WORKFLOWS"; fail workflows ;;
  *"repos/acme/widget/commits/"*) printf '%s\\n' "$STUB_AGE"; fail commits ;;
  *"actions/runs"*|*"actions/workflows"*|*"commits/"*) printf '0\\n'; exit 0 ;;
esac
exit 1
`,
  );
  writeFileSync(
    path.join(stubDir, "git"),
    `#!/bin/sh
case "$*" in
  *"rev-parse --abbrev-ref HEAD"*) printf '%s\\n' "\${STUB_BRANCH:-main}"; exit 0 ;;
  *"remote get-url origin"*)
    [ -n "\${STUB_REMOTE:-}" ] || exit 1
    printf '%s\\n' "$STUB_REMOTE"
    exit 0
    ;;
esac
exit 1
`,
  );
  chmodSync(path.join(stubDir, "gh"), 0o755);
  chmodSync(path.join(stubDir, "git"), 0o755);
});

function run(script: string, command: string, env: Record<string, string> = {}) {
  const res = spawnSync("sh", [hook(script)], {
    input: JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ""}`, TASKLESS_MERGE_GATE: "", ...env },
  });
  expect(res.status).toBe(0);
  return res.stdout.trim();
}

const denied = (out: string) => out.includes('"permissionDecision":"deny"');

describe("commit-slug.sh", () => {
  it("коммит без слага — подсказка без блока", () => {
    const out = run("commit-slug.sh", 'git commit -m "поправил опечатку"');
    expect(out).toContain('"additionalContext"');
    expect(out).not.toContain("permissionDecision");
    JSON.parse(out);
  });

  it("коммит со слагом — тишина", () => {
    expect(run("commit-slug.sh", 'git commit -m "fix(auth): вход по ссылке (PROJ-42)"')).toBe("");
  });

  it("слаг в имени ветки — тишина", () => {
    expect(run("commit-slug.sh", 'git commit -m "поправил опечатку"', { STUB_BRANCH: "PROJ-42-typo" })).toBe("");
  });

  it("упоминание git commit в тексте другой команды — не коммит", () => {
    expect(run("commit-slug.sh", 'echo "потом git commit -m без слага"')).toBe("");
  });

  it("коммит внутри составной команды тоже ловится", () => {
    expect(run("commit-slug.sh", 'git add . && git commit -m "без слага"')).toContain('"additionalContext"');
  });

  it("не Bash — мимо", () => {
    const res = spawnSync("sh", [hook("commit-slug.sh")], {
      input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: "a", content: 'git commit -m "x"' } }),
      encoding: "utf8",
    });
    expect(res.stdout.trim()).toBe("");
  });
});

describe("merge-gate.sh", () => {
  it("обязательные проверки красные — блок", () => {
    const out = run("merge-gate.sh", "gh pr merge 12 --squash", { STUB_REQUIRED: "pass lint\nfail e2e\n" });
    expect(denied(out)).toBe(true);
    expect(out).toContain("e2e");
    JSON.parse(out);
  });

  it("обязательные проверки зелёные — пропуск", () => {
    expect(run("merge-gate.sh", "gh pr merge 12 --squash", { STUB_REQUIRED: "pass lint\npass e2e\n" })).toBe("");
  });

  it("проверки ещё идут — блок", () => {
    expect(denied(run("merge-gate.sh", "gh pr merge 12", { STUB_REQUIRED: "pass lint\npending e2e\n" }))).toBe(true);
  });

  it("gh pr merge внутри составной команды — тоже ловится", () => {
    const out = run("merge-gate.sh", "cd repo && gh pr merge 12 --squash --delete-branch", { STUB_REQUIRED: "fail e2e\n" });
    expect(denied(out)).toBe(true);
  });

  it("на новой строке многострочной команды — тоже ловится", () => {
    expect(denied(run("merge-gate.sh", "cd repo\ngh pr merge 12", { STUB_REQUIRED: "fail e2e\n" }))).toBe(true);
  });

  it("прямой вызов merge-эндпоинта через gh api — ловится", () => {
    const out = run("merge-gate.sh", "gh api -X PUT repos/o/r/pulls/12/merge", { STUB_REQUIRED: "fail e2e\n" });
    expect(denied(out)).toBe(true);
  });

  it("упоминание gh pr merge в сообщении коммита — не мерж", () => {
    expect(run("merge-gate.sh", 'git commit -m "гейт на gh pr merge (PROJ-1)"', { STUB_REQUIRED: "fail e2e\n" })).toBe("");
  });

  it("обязательных проверок нет — смотрим все проверки PR", () => {
    const env = { STUB_REQUIRED: "no required checks reported on the 'x' branch", STUB_ALL: "pass build\npending tests\n" };
    const out = run("merge-gate.sh", "gh pr merge 12", env);
    expect(denied(out)).toBe(true);
    expect(out).toContain("tests");
  });

  // «no checks reported» — все проверки PR. Стаб отдаёт HEAD, прогоны, workflow и возраст
  // коммита из окружения: хук решает, ждать CI или пропускать.
  const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
  const noChecks = {
    STUB_REQUIRED: "no required checks reported on the 'x' branch",
    STUB_ALL: "no checks reported on the 'x' branch",
    STUB_HEAD: `${HEAD_SHA} https://github.com/acme/widget/pull/12`,
  };

  it("проверок нет, на коммите есть прогон Actions — запрет", () => {
    const out = run("merge-gate.sh", "gh pr merge 12", { ...noChecks, STUB_RUNS: "1" });
    expect(denied(out)).toBe(true);
    expect(out).toContain("has already started");
    expect(out).toContain(HEAD_SHA.slice(0, 7));
    JSON.parse(out);
  });

  it("проверок нет, прогонов нет, workflow есть, коммиту 2 минуты — запрет", () => {
    const out = run("merge-gate.sh", "gh pr merge 12", {
      ...noChecks,
      STUB_RUNS: "0",
      STUB_WORKFLOWS: "3",
      STUB_AGE: "120",
    });
    expect(denied(out)).toBe(true);
    expect(out).toContain("Wait a couple of minutes");
    JSON.parse(out);
  });

  it("проверок нет, прогонов нет, workflow есть, коммиту 15 минут — пропуск", () => {
    const env = { ...noChecks, STUB_RUNS: "0", STUB_WORKFLOWS: "3", STUB_AGE: "900" };
    expect(run("merge-gate.sh", "gh pr merge 12", env)).toBe("");
  });

  it("проверок нет, workflow в репозитории нет — пропуск", () => {
    const env = { ...noChecks, STUB_RUNS: "0", STUB_WORKFLOWS: "0" };
    expect(run("merge-gate.sh", "gh pr merge 12", env)).toBe("");
  });

  it("ссылка на PR и -R чужого репозитория, прогон в своём есть — запрет", () => {
    // other/empty у стаба пустой. Хук должен спросить acme/widget из ссылки, не -R.
    const out = run("merge-gate.sh", "gh pr merge https://github.com/acme/widget/pull/12 -R other/empty", {
      ...noChecks,
      STUB_RUNS: "1",
    });
    expect(denied(out)).toBe(true);
    expect(out).toContain("has already started");
    JSON.parse(out);
  });

  it("gh пишет no checks reported уже на --required, прогон на коммите есть — запрет", () => {
    const out = run("merge-gate.sh", "gh pr merge 12", {
      STUB_REQUIRED: "no checks reported on the '@MCP-108' branch",
      STUB_HEAD: `${HEAD_SHA} https://github.com/acme/widget/pull/12`,
      STUB_RUNS: "1",
    });
    expect(denied(out)).toBe(true);
    expect(out).toContain("has already started");
    JSON.parse(out);
  });

  // Ответ на упавшем вызове такой, что без «|| deny» именно на нём хук пропустил бы мерж.
  it.each<[string, Record<string, string>, string]>([
    ["head", { ...noChecks, STUB_RUNS: "0", STUB_WORKFLOWS: "0" }, "Couldn't get HEAD of PR"],
    ["runs", { ...noChecks, STUB_RUNS: "0", STUB_WORKFLOWS: "0" }, "Actions runs"],
    ["workflows", { ...noChecks, STUB_RUNS: "0", STUB_WORKFLOWS: "0" }, "workflows of repo"],
    ["commits", { ...noChecks, STUB_RUNS: "0", STUB_WORKFLOWS: "3", STUB_AGE: "900" }, "age of commit"],
    ["review", { STUB_REQUIRED: "pass ci\n", STUB_REVIEW: "APPROVED" }, "Couldn't read the review decision"],
  ])("gh упал на %s — запрет", (fail, env, text) => {
    const out = run("merge-gate.sh", "gh pr merge 12", { ...env, STUB_FAIL: fail });
    expect(denied(out)).toBe(true);
    expect(out).toContain(text);
    JSON.parse(out);
  });

  it("защита ветки требует ревью, а одобрения нет — блок", () => {
    const out = run("merge-gate.sh", "gh pr merge 12", { STUB_REQUIRED: "pass ci\n", STUB_REVIEW: "REVIEW_REQUIRED" });
    expect(denied(out)).toBe(true);
  });

  it("ревью одобрено — пропуск", () => {
    expect(run("merge-gate.sh", "gh pr merge 12", { STUB_REQUIRED: "pass ci\n", STUB_REVIEW: "APPROVED" })).toBe("");
  });

  it("gh не ответил по-человечески — запрет, а не пропуск", () => {
    const out = run("merge-gate.sh", "gh pr merge 12", { STUB_REQUIRED: "HTTP 401: Bad credentials" });
    expect(denied(out)).toBe(true);
  });

  it("человек снял гейт в окружении агента — пропуск", () => {
    expect(run("merge-gate.sh", "gh pr merge 12", { STUB_REQUIRED: "fail e2e\n", TASKLESS_MERGE_GATE: "off" })).toBe("");
  });

  it("не мерж — мимо", () => {
    expect(run("merge-gate.sh", "gh pr view 12", { STUB_REQUIRED: "fail e2e\n" })).toBe("");
  });
});

describe("session-start.sh", () => {
  const homes: string[] = [];
  const servers: import("node:http").Server[] = [];

  const home = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kit-session-home-"));
    homes.push(dir);
    return dir;
  };
  const withKey = (dir: string) => {
    const helper = path.join(dir, ".config", "taskless", "mcp-headers");
    mkdirSync(path.dirname(helper), { recursive: true });
    writeFileSync(helper, '#!/bin/sh\nprintf \'{"Authorization":"Bearer tldev_test"}\\n\'\n');
    chmodSync(helper, 0o700);
  };
  const withApiUrl = (dir: string, url: string) => {
    const file = path.join(dir, ".config", "taskless", "api-url");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${url}\n`);
  };
  const cloud = async (body: string, delayMs = 0) => {
    const { createServer } = await import("node:http");
    let authorization: string | undefined;
    let requests = 0;
    const server = createServer((req, res) => {
      req.resume();
      requests++;
      authorization = req.headers.authorization;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(body);
      }, delayMs);
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    return {
      url: `http://127.0.0.1:${address.port}/api`,
      authorization: () => authorization,
      requests: () => requests,
    };
  };
  const start = (homeDir: string, apiUrl?: string) => spawnSync("sh", [hook("session-start.sh")], {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, TASKLESS_SWARM_DRONE: "", SWARM_TASK_SLUG: "", HOME: homeDir, ...(apiUrl ? { TASKLESS_URL: apiUrl } : {}) },
  });
  const startAsync = (homeDir: string, apiUrl?: string, extraEnv: Record<string, string> = {}, shell = "sh") => new Promise<{
    status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string;
  }>((resolve, reject) => {
    const child = spawn(shell, [hook("session-start.sh")], {
      env: { ...process.env, TASKLESS_SWARM_DRONE: "", SWARM_TASK_SLUG: "", HOME: homeDir, ...(apiUrl ? { TASKLESS_URL: apiUrl } : {}), ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    const timer = setTimeout(() => child.kill(), 5000);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
  const context = (stdout: string) => {
    const parsed = JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } };
    return parsed.hookSpecificOutput.additionalContext;
  };

  afterEach(async () => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // MCP-159: строка про tl. Потолок — длина вывода хука, не текст свода.
  // MCP-165: +40 на «(deferred counts)» и «even if asked to open it» в строке про артефакты.
  it("без ключа — прежний короткий свод, не длиннее 1850 символов", () => {
    const res = start(home());
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout.length).toBeLessThanOrEqual(1850);
    expect(res.stdout).toContain("Project rules override this kit");
  });

  it("api-url на тестовый сервер — выжимка в additionalContext, ключ идёт Bearer, JSON валиден", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud('## Личная память\n- "Сначала суть"\n- путь \\ и\nперевод строки');
    withApiUrl(dir, server.url);
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(server.authorization()).toBe("Bearer tldev_test");
    const text = context(res.stdout);
    expect(text).toContain("Project rules override this kit");
    expect(text).toContain("Сначала суть");
    expect(text).toContain("перевод строки");
  });

  it("api-url с CRLF сохраняет выжимку", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud("## Личная память\n- прочитано после CRLF");
    writeFileSync(path.join(dir, ".config", "taskless", "api-url"), `${server.url}\r\n`);
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    // Выжимка и список репозиториев роя уходят параллельно: два запроса, не один.
    expect(server.requests()).toBe(2);
    expect(context(res.stdout)).toContain("прочитано после CRLF");
  });

  it("TASKLESS_URL из env не получает ключ: чужой сервер видит ноль запросов", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud("## Личная память\n- утечка");
    const res = await startAsync(dir, server.url);
    expect(res.status).toBe(0);
    expect(server.requests()).toBe(0);
    expect(res.stdout).not.toContain("утечка");
  });

  it("api-url с http не на петле — ноль запросов и прежний свод", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud("## Личная память\n- не запрашивать");
    const unsafeUrl = server.url.replace("127.0.0.1", "0.0.0.0");
    withApiUrl(dir, unsafeUrl);
    const res = await startAsync(dir, unsafeUrl);
    expect(res.status).toBe(0);
    expect(server.requests()).toBe(0);
    expect(context(res.stdout)).toContain("Project rules override this kit");
    expect(res.stdout).not.toContain("не запрашивать");
  });

  it.each(["", "x"])("api-url с userinfo и суффиксом порта %q не отправляет ключ на чужой сервер", async (suffix) => {
    const dir = home();
    withKey(dir);
    const recipient = await cloud("## Личная память\n- адресат");
    const foreign = await cloud("## Личная память\n- утечка через userinfo");
    const recipientPort = new URL(recipient.url).port;
    const foreignPort = new URL(foreign.url).port;
    withApiUrl(dir, `http://127.0.0.1:${recipientPort}${suffix}@127.0.0.1:${foreignPort}/`);
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    expect(recipient.requests()).toBe(0);
    expect(foreign.requests()).toBe(0);
    expect(context(res.stdout)).toContain("Project rules override this kit");
    expect(res.stdout).not.toContain("утечка через userinfo");
  });

  it.each([
    ["TASKLESS_SWARM_DRONE", { TASKLESS_SWARM_DRONE: "1" }],
    ["SWARM_TASK_SLUG", { SWARM_TASK_SLUG: "PRJ2-999" }],
  ])("у процесса дрона %s отключает запрос личной памяти", async (_name, extraEnv) => {
    const dir = home();
    withKey(dir);
    const server = await cloud("## Личная память\n- не для дрона");
    withApiUrl(dir, server.url);
    const res = await startAsync(dir, undefined, extraEnv);
    expect(res.status).toBe(0);
    expect(server.requests()).toBe(0);
    expect(context(res.stdout)).toContain("Project rules override this kit");
    expect(res.stdout).not.toContain("не для дрона");
    expect(res.stdout).not.toContain("arm Monitor");
  });

  it("swarm_my_repos с облака попадает в кэш и в свод", async () => {
    const dir = home();
    withKey(dir);
    const { createServer } = await import("node:http");
    let requests = 0;
    const server = createServer((req, res) => {
      req.resume();
      requests += 1;
      if ((req.url ?? "").includes("/mcp")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          result: { structuredContent: { repos: [{ repoFullName: "Acme/Swarm" }] } },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("## Личная память\n- из облака");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    withApiUrl(dir, `http://127.0.0.1:${address.port}/api`);
    const res = await startAsync(dir, undefined, {
      PATH: `${stubDir}:${process.env.PATH ?? ""}`,
      STUB_REMOTE: "git@github.com:Acme/Swarm.git",
    });
    expect(res.status).toBe(0);
    expect(requests).toBe(2);
    expect(readFileSync(path.join(dir, ".config", "taskless", "swarm-repos"), "utf8")).toContain("acme/swarm");
    expect(context(res.stdout)).toContain("Call swarm_watch and arm Monitor on wsUrl.");
    expect(context(res.stdout)).toContain("из облака");
  });

  const seedRepos = (dir: string, text: string) => {
    const file = path.join(dir, ".config", "taskless", "swarm-repos");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  // stubDir заполняется в beforeAll, после тела describe. Путь стаба — внутри теста.
  const swarmEnv = () => ({
    PATH: `${stubDir}:${process.env.PATH ?? ""}`,
    STUB_REMOTE: "git@github.com:Acme/Swarm.git",
  });

  it("отказ swarm_not_enabled стирает кэш и не просит ленту", async () => {
    const dir = home();
    withKey(dir);
    const cache = seedRepos(dir, "acme/swarm\n");
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      req.resume();
      if ((req.url ?? "").includes("/mcp")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: "Error: swarm_not_enabled" }],
            isError: true,
          },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("## Личная память\n- из облака");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    withApiUrl(dir, `http://127.0.0.1:${address.port}/api`);
    const res = await startAsync(dir, undefined, swarmEnv());
    expect(res.status).toBe(0);
    expect(readFileSync(cache, "utf8")).toBe("");
    expect(context(res.stdout)).not.toContain("arm Monitor");
    expect(context(res.stdout)).toContain("из облака");
  });

  it("обрыв SSE с ключом repos без целого имени не стирает кэш", async () => {
    const dir = home();
    withKey(dir);
    const cache = seedRepos(dir, "acme/swarm\n");
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      req.resume();
      if ((req.url ?? "").includes("/mcp")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('event: message\ndata: {"result":{"structuredContent":{"repos":[');
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("## Личная память\n- из облака");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test server port");
    withApiUrl(dir, `http://127.0.0.1:${address.port}/api`);
    const res = await startAsync(dir, undefined, swarmEnv());
    expect(res.status).toBe(0);
    expect(readFileSync(cache, "utf8")).toBe("acme/swarm\n");
    expect(context(res.stdout)).toContain("Call swarm_watch and arm Monitor on wsUrl.");
    expect(context(res.stdout)).toContain("из облака");
  }, 15_000);

  it("мёртвый api-url не стирает кэш репозиториев", async () => {
    const dir = home();
    withKey(dir);
    const cache = seedRepos(dir, "acme/swarm\n");
    withApiUrl(dir, "http://127.0.0.1:1/api");
    const res = await startAsync(dir, undefined, swarmEnv());
    expect(res.status).toBe(0);
    expect(readFileSync(cache, "utf8")).toBe("acme/swarm\n");
    expect(context(res.stdout)).toContain("Call swarm_watch and arm Monitor on wsUrl.");
  });

  it("репозиторий роя — один раз просит взвести Monitor на wsUrl", async () => {
    const dir = home();
    mkdirSync(path.join(dir, ".config", "taskless"), { recursive: true });
    writeFileSync(path.join(dir, ".config", "taskless", "swarm-repos"), "acme/swarm\n");
    const res = await startAsync(dir, undefined, {
      PATH: `${stubDir}:${process.env.PATH ?? ""}`,
      STUB_REMOTE: "git@github.com:Acme/Swarm.git",
    });
    expect(res.status).toBe(0);
    expect(context(res.stdout)).toContain("Call swarm_watch and arm Monitor on wsUrl.");
    expect(context(res.stdout)).toContain("Project rules override this kit");
  });

  it("чужой репозиторий на старте про ленту молчит", async () => {
    const dir = home();
    mkdirSync(path.join(dir, ".config", "taskless"), { recursive: true });
    writeFileSync(path.join(dir, ".config", "taskless", "swarm-repos"), "other/repo\n");
    const res = await startAsync(dir, undefined, {
      PATH: `${stubDir}:${process.env.PATH ?? ""}`,
      STUB_REMOTE: "https://github.com/Acme/Swarm.git",
    });
    expect(res.status).toBe(0);
    expect(context(res.stdout)).not.toContain("arm Monitor");
  });

  it("выжимка с ESC и BEL не ломает JSON стартового свода", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud("## Личная память\n- цвет \u001b[31mкрасный\u001b[0m звонок \u0007");
    withApiUrl(dir, server.url);
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    expect(() => JSON.parse(res.stdout)).not.toThrow();
    expect(context(res.stdout)).toContain("цвет [31mкрасный[0m звонок");
  });

  it("медленный helper останавливается за 2 секунды, хук укладывается в 3", async () => {
    const dir = home();
    withKey(dir);
    writeFileSync(
      path.join(dir, ".config", "taskless", "mcp-headers"),
      '#!/bin/sh\nsleep 8\nprintf \'{"Authorization":"Bearer tldev_test"}\\n\'\n',
    );
    const server = await cloud("## Личная память\n- слишком поздно");
    withApiUrl(dir, server.url);
    const before = Date.now();
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    expect(res.signal).toBeNull();
    expect(Date.now() - before).toBeLessThan(3000);
    expect(server.requests()).toBe(0);
    expect(context(res.stdout)).toContain("Project rules override this kit");
  }, 10_000);

  it.each(["sh", "dash", "bash"])("таймаут helper гасит дочерние процессы в %s", async (shell) => {
    const dir = home();
    withKey(dir);
    const pidFile = path.join(dir, "helper-child.pid");
    writeFileSync(
      path.join(dir, ".config", "taskless", "mcp-headers"),
      '#!/bin/sh\nsleep 8 &\necho $! > "$HELPER_PID_FILE"\nwait\n',
    );
    const res = await startAsync(dir, undefined, { HELPER_PID_FILE: pidFile }, shell);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(context(res.stdout)).toContain("Project rules override this kit");
    const childPid = Number(readFileSync(pidFile, "utf8"));
    const isAlive = () => {
      try {
        process.kill(childPid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    try {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(isAlive()).toBe(false);
    } finally {
      if (isAlive()) process.kill(childPid, "SIGTERM");
    }
  }, 10_000);

  it("таймаут добивает внука helper, который игнорирует TERM", async () => {
    const dir = home();
    withKey(dir);
    const pidFile = path.join(dir, "helper-grandchild.pid");
    writeFileSync(
      path.join(dir, ".config", "taskless", "mcp-headers"),
      '#!/bin/sh\nsh -c \'trap "" TERM; sleep 8\' &\necho $! > "$HELPER_PID_FILE"\nwait\n',
    );
    const before = Date.now();
    const res = await startAsync(dir, undefined, { HELPER_PID_FILE: pidFile });
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(Date.now() - before).toBeLessThan(3000);
    expect(context(res.stdout)).toContain("Project rules override this kit");
    const childPid = Number(readFileSync(pidFile, "utf8"));
    const isAlive = () => {
      try {
        process.kill(childPid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    try {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(isAlive()).toBe(false);
    } finally {
      if (isAlive()) process.kill(childPid, "SIGKILL");
    }
  }, 10_000);

  it("HTML вместо выжимки не попадает в контекст", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud("<html><body>captive portal</body></html>");
    withApiUrl(dir, server.url);
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain("captive portal");
    expect(context(res.stdout)).toContain("Project rules override this kit");
  });

  it("ответ в 1 МБ обрезается до 4000 байт выжимки", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud(`## Личная память\n- ${"x".repeat(1024 * 1024)}`);
    withApiUrl(dir, server.url);
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    expect(context(res.stdout)).toContain("## Личная память");
    expect(res.stdout.length).toBeLessThan(6000);
  });

  it("облако не ответило за пару секунд — тихо прежний свод без зависания", async () => {
    const dir = home();
    withKey(dir);
    const server = await cloud("не должно попасть", 3500);
    withApiUrl(dir, server.url);
    const before = Date.now();
    const res = await startAsync(dir);
    expect(res.status).toBe(0);
    expect(res.signal).toBeNull();
    expect(Date.now() - before).toBeLessThan(3000);
    expect(res.stderr).toBe("");
    expect(context(res.stdout)).toContain("Project rules override this kit");
    expect(res.stdout).not.toContain("не должно попасть");
  });

  // MCP-79: файл хуков Claude Code — hooks/claude.json (его же читает Codex);
  // hooks/hooks.json по умолчанию ищут Cursor и Gemini CLI со своим форматом.
  it("hooks/claude.json объявляет все три скрипта через CLAUDE_PLUGIN_ROOT", () => {
    const decl = readFileSync(path.join(kitDir, "hooks", "claude.json"), "utf8");
    for (const f of ["session-start.sh", "commit-slug.sh", "merge-gate.sh"]) {
      expect(decl).toContain(`\${CLAUDE_PLUGIN_ROOT}/hooks/${f}`);
    }
    JSON.parse(decl);
  });
});

describe("swarm-repo.sh", () => {
  const cacheOf = (dir: string) => path.join(dir, ".config", "taskless", "swarm-repos");
  const homeWith = (text: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "kit-swarm-repo-"));
    const file = cacheOf(dir);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return dir;
  };
  const save = (dir: string, body: string) => {
    const res = spawnSync(
      "sh",
      ["-c", '. "$1"; save_swarm_repos_body "$2"; echo $?', "sh", hook("swarm-repo.sh"), body],
      { encoding: "utf8", env: { ...process.env, HOME: dir } },
    );
    return { status: res.status ?? 1, code: res.stdout.trim() };
  };

  it("целый список переписывает кэш", () => {
    const dir = homeWith("acme/old\n");
    const body = JSON.stringify({
      result: { structuredContent: { repos: [{ repoFullName: "Acme/Swarm" }, { repoFullName: "Acme/Other" }] } },
    });
    const saved = save(dir, body);
    expect(saved.status).toBe(0);
    expect(saved.code).toBe("0");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/other\nacme/swarm\n");
  });

  it("пустой repos обнуляет кэш", () => {
    const dir = homeWith("acme/old\n");
    const saved = save(dir, JSON.stringify({ result: { structuredContent: { repos: [] } } }));
    expect(saved.code).toBe("0");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("");
  });

  it("isError со swarm_not_enabled без repos обнуляет кэш", () => {
    const dir = homeWith("acme/old\n");
    const body = JSON.stringify({
      result: { content: [{ type: "text", text: "Error: swarm_not_enabled" }], isError: true },
    });
    expect(save(dir, body).code).toBe("0");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("");
  });

  it("текст swarm_not_enabled без repos обнуляет кэш", () => {
    const dir = homeWith("acme/old\n");
    expect(save(dir, "Error: swarm_not_enabled").code).toBe("0");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("");
  });

  it("обрыв repos без закрытого массива и без целого имени не стирает кэш", () => {
    const dir = homeWith("acme/old\n");
    const body = 'event: message\ndata: {"result":{"content":[{"type":"text","text":"x"}],"structuredContent":{"repos":[';
    expect(save(dir, body).code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("обрыв после целого имени, но без ] массива, не стирает кэш", () => {
    const dir = homeWith("acme/old\n");
    const body = '{"result":{"structuredContent":{"repos":[{"repoFullName":"Acme/Swarm"}';
    expect(save(dir, body).code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("тело без repos и без отказа не трогает кэш", () => {
    const dir = homeWith("acme/old\n");
    expect(save(dir, "curl: (28) timeout").code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("isError с пробелом без swarm_not_enabled не стирает кэш", () => {
    const dir = homeWith("acme/old\n");
    expect(save(dir, '{ "isError": true, "content": [] }').code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("isError rate_limited не стирает кэш", () => {
    const dir = homeWith("acme/old\n");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "Error: rate_limited" }], isError: true },
    });
    expect(save(dir, body).code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("isError ошибки БД и тот же текст в SSE-кадре не стирают кэш", () => {
    const dir = homeWith("acme/old\n");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "Error: Cant reach database server" }], isError: true },
    });
    expect(save(dir, body).code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
    const sse = `event: message\ndata: ${body}`;
    expect(save(dir, sse).code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("] внутри строки после repos не закрывает оборванный массив", () => {
    const dir = homeWith("acme/old\n");
    const body = '{"result":{"structuredContent":{"repos":[{"repoFullName":"keep/me","taskPrefix":"A]B"},{"repoFullName":"acme/swarm';
    expect(save(dir, body).code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("] внутри строки целого массива не мешает записать имена", () => {
    const dir = homeWith("acme/old\n");
    const body = '{"result":{"structuredContent":{"repos":[{"repoFullName":"keep/me","taskPrefix":"A]B"},{"repoFullName":"Acme/Swarm"}]}}}';
    expect(save(dir, body).code).toBe("0");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/swarm\nkeep/me\n");
  });

  it("срез до ключа repos при подстроке swarm_not_enabled в display не стирает кэш", () => {
    const dir = homeWith("acme/old\n");
    const full = JSON.stringify({
      result: {
        content: [{ type: "text", text: "- acme/swarm_not_enabled — проект TAS" }],
        structuredContent: {
          display: "- acme/swarm_not_enabled — проект TAS, workspace acme",
          repos: [{ repoFullName: "acme/swarm_not_enabled", workspaceSlug: "acme", taskPrefix: "TAS" }],
        },
      },
    });
    const at = full.indexOf('"repos"');
    expect(at).toBeGreaterThan(20);
    const slice = full.slice(0, at - 20);
    expect(slice).toContain("swarm_not_enabled");
    expect(slice).not.toContain('"repos"');
    expect(save(dir, slice).code).toBe("1");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/old\n");
  });

  it("имя репозитория swarm_not_enabled в целом ответе переписывает кэш", () => {
    const dir = homeWith("acme/old\n");
    const body = JSON.stringify({
      result: {
        structuredContent: {
          display: "- acme/swarm_not_enabled",
          repos: [{ repoFullName: "acme/swarm_not_enabled" }],
        },
      },
    });
    expect(save(dir, body).code).toBe("0");
    expect(readFileSync(cacheOf(dir), "utf8")).toBe("acme/swarm_not_enabled\n");
  });
});

describe("swarm-watch.sh (Stop-хук надзора роя)", () => {
  const freshHome = () => mkdtempSync(path.join(tmpdir(), "kit-swarm-home-"));
  const runStop = (input: Record<string, unknown>, env: Record<string, string> = {}) => {
    const res = spawnSync("sh", [hook("swarm-watch.sh")], {
      input: JSON.stringify(input),
      encoding: "utf8",
      // Сьют, запущенный из Claude Code или дрона, не должен менять ветку хука:
      // CLAUDECODE и признаки дрона задаёт сам тест.
      // HOME свой: счёт напоминаний ложится в ~/.config/taskless/swarm-watch.
      env: { ...process.env, CLAUDECODE: "", TASKLESS_SWARM_DRONE: "", SWARM_TASK_SLUG: "", HOME: freshHome(), ...env },
    });
    return { status: res.status ?? 0, stdout: res.stdout.trim() };
  };
  const transcript = (lines: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "kit-swarm-watch-"));
    const file = path.join(dir, "t.jsonl");
    writeFileSync(file, lines.join("\n"));
    return file;
  };
  // Сигнатура вызова тула — как в блоках tool_use Claude/ZCode; упоминание в тексте
  // (без "name":"...) не считается.
  const WAIT = '"name":"mcp__taskless__swarm_wait_event"';
  const OTHER = '"name":"mcp__7f3e__swarm_list_runs"';

  it("молчит без transcript_path и без CLAUDE_SESSION_ID (fail-open)", () => {
    const r = runStop({ stop_hook_active: false });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("Claude Code молчит при stop_hook_active — повторный вызов не зацикливается", () => {
    const r = runStop(
      { cwd: "/work", stop_hook_active: true, transcript_path: transcript([WAIT]) },
      claude(swarmHome(["acme/swarm"])),
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  // TASWM-742: у клиента без Monitor надзор держится, пока он нужен.
  describe("клиент без Monitor", () => {
    // Формат rollout Codex 0.155.1, history_mode=paginated: вызов MCP записан дважды —
    // function_call от модели и завершённый McpToolCall.
    const ROLLOUT = readFileSync(path.join(kitDir, "tests", "fixtures", "codex-rollout.jsonl"), "utf8").trimEnd().split("\n");
    const RAW_WAIT = ROLLOUT.find((l) => l.includes('"type":"function_call"') && l.includes("swarm_wait_event"))!;
    const ITEM_WAIT = ROLLOUT.find((l) => l.includes('"type":"McpToolCall"') && l.includes("swarm_wait_event"))!;
    const RAW_LIST = RAW_WAIT.replace("swarm_wait_event", "swarm_list_runs");

    /** Одна сессия Codex: общий HOME и растущий транскрипт. stop() отдаёт reason или "". */
    const session = (lines: string[]) => {
      const home = freshHome();
      const file = path.join(mkdtempSync(path.join(tmpdir(), "kit-codex-")), "rollout-2026-12-29T10-00-00-s.jsonl");
      const tape = [...lines];
      const stop = (opts: { active?: boolean; message?: string | null; env?: Record<string, string> } = {}) => {
        writeFileSync(file, `${tape.join("\n")}\n`);
        const r = runStop(
          {
            cwd: "/work",
            transcript_path: file,
            stop_hook_active: opts.active ?? true,
            ...(opts.message === null ? {} : { last_assistant_message: opts.message ?? "Готово." }),
          },
          { HOME: home, ...opts.env },
        );
        expect(r.status).toBe(0);
        if (!r.stdout) return "";
        const body = JSON.parse(r.stdout) as { decision: string; reason: string };
        expect(body.decision).toBe("block");
        return body.reason;
      };
      return { home, add: (line: string) => tape.push(line), stop };
    };

    it("напоминает и при stop_hook_active, но не больше трёх раз подряд", () => {
      const s = session(ROLLOUT);
      const first = s.stop({ active: false });
      expect(first).toContain("reminder 1 of 3");
      expect(first).toContain("swarm_wait_event");
      expect(first).toContain("swarm supervision stopped");
      expect(first).toContain("надзор за роем остановлен");
      expect(s.stop()).toContain("reminder 2 of 3");
      expect(s.stop()).toContain("reminder 3 of 3");
      expect(s.stop()).toBe("");
      // Следующий ход про другое: старые вызовы больше не держат.
      expect(s.stop({ active: false })).toBe("");
    });

    it.each([["function_call", RAW_WAIT], ["McpToolCall (code mode)", ITEM_WAIT]])(
      "новый swarm_wait_event в записи %s сбрасывает счёт",
      (_name, line) => {
        const s = session(ROLLOUT);
        s.stop({ active: false });
        expect(s.stop()).toContain("reminder 2 of 3");
        s.add(line);
        expect(s.stop()).toContain("reminder 1 of 3");
      },
    );

    it("другой тул роя счёт не сбрасывает", () => {
      const s = session(ROLLOUT);
      s.stop({ active: false });
      s.add(RAW_LIST);
      expect(s.stop()).toContain("reminder 2 of 3");
    });

    it.each(["Очередь пуста. Надзор за роем остановлен.", "You asked me to stop: swarm supervision stopped."])(
      "фраза выхода отпускает ход и следующие: %s",
      (message) => {
        const s = session(ROLLOUT);
        expect(s.stop({ active: false })).not.toBe("");
        expect(s.stop({ message })).toBe("");
        expect(s.stop({ active: false })).toBe("");
        s.add(RAW_WAIT);
        expect(s.stop({ active: false })).toContain("reminder 1 of 3");
      },
    );

    it("отрицание фразой выхода не считается", () => {
      expect(session(ROLLOUT).stop({ message: "Надзор за роем не остановлен." })).not.toBe("");
    });

    it("сессия, которая только посмотрела список прогонов, слышит одно напоминание", () => {
      const s = session([RAW_LIST]);
      expect(s.stop({ active: false })).toContain("reminder 1 of 1");
      expect(s.stop()).toBe("");
      expect(s.stop({ active: false })).toBe("");
    });

    it("клиент без last_assistant_message слышит одно напоминание на ожидание", () => {
      const s = session(ROLLOUT);
      expect(s.stop({ message: null })).toContain("reminder 1 of 1");
      expect(s.stop({ message: null })).toBe("");
    });

    it("описание тула из tool_search_output — не вызов", () => {
      const found = JSON.stringify({
        type: "response_item",
        payload: { type: "tool_search_output", tools: [{ type: "function", name: "swarm_wait_event" }] },
      });
      expect(session([found]).stop({ active: false })).toBe("");
    });

    it("давний swarm_wait_event надзор не заменяет", () => {
      const s = session([WAIT, ...Array.from({ length: 3000 }, () => '{"type":"event_msg"}')]);
      expect(s.stop({ active: false })).toContain("reminder 1 of 3");
    });

    it.each([["TASKLESS_SWARM_DRONE", "1"], ["SWARM_TASK_SLUG", "TASWM-1"], ["TASKLESS_PLUGIN_HOOKS", "off"]])(
      "%s — тишина",
      (name, value) => {
        expect(session(ROLLOUT).stop({ active: false, env: { [name]: value } })).toBe("");
      },
    );

    it("Codex из терминала Claude Code ленту Monitor не требует", () => {
      expect(session(ROLLOUT).stop({ active: false, env: { CLAUDECODE: "1" } })).toContain("reminder 1 of 3");
    });

    it("счёт негде хранить — одно напоминание за ход, без цикла", () => {
      // HOME указывает на файл: каталог под ним не создать даже от root.
      const env = { HOME: transcript(["x"]) };
      const s = session(ROLLOUT);
      expect(s.stop({ active: false, env })).not.toBe("");
      expect(s.stop({ active: true, env })).toBe("");
    });
  });

  it("блокирует: swarm-туры были, wait_event не было", () => {
    const lines = Array.from({ length: 300 }, () => OTHER);
    const r = runStop({ transcript_path: transcript(lines) });
    expect(r.stdout).toContain("decision");
    expect(r.stdout).toContain("swarm_wait_event");
  });

  it("не блокирует чужую сессию: вызовов тулов роя нет", () => {
    const lines = Array.from({ length: 300 }, () => '"type":"text","text":"упоминание swarm_wait_event в тексте"');
    const r = runStop({ transcript_path: transcript(lines) });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  // TASWM-677: Claude Code (CLAUDECODE=1) в репозитории роя сторожит ленту, а не swarm_wait_event.
  const TAPE = "orchestrator feed not armed: swarm_watch → Monitor";
  const swarmHome = (repos: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "kit-swarm-repos-"));
    const file = path.join(dir, ".config", "taskless", "swarm-repos");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${repos.join("\n")}\n`);
    return dir;
  };
  const claude = (home: string, remote = "git@github.com:Acme/Swarm.git") => ({
    CLAUDECODE: "1",
    TASKLESS_SWARM_DRONE: "",
    SWARM_TASK_SLUG: "",
    HOME: home,
    PATH: `${stubDir}:${process.env.PATH ?? ""}`,
    STUB_REMOTE: remote,
  });
  const monitorLine = (ageMs: number, url = "wss://taskless.ru/api/swarm/orchestrator-feed?token=abc") =>
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(Date.now() - ageMs).toISOString(),
      message: {
        content: [{
          type: "tool_use",
          name: "Monitor",
          input: {
            ws: { url },
            description: "дела оркестратора роя",
            timeout_ms: 1_800_000,
          },
        }],
      },
    });

  it("репозиторий роя без монитора — одна строка про ленту", () => {
    const home = swarmHome(["acme/swarm"]);
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([OTHER]) },
      claude(home),
    );
    expect(r.status).toBe(0);
    const body = JSON.parse(r.stdout) as { decision: string; reason: string };
    expect(body.decision).toBe("block");
    expect(body.reason).toBe(TAPE);
  });

  it("живой монитор ленты — тишина", () => {
    const home = swarmHome(["acme/swarm"]);
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([monitorLine(60_000), OTHER]) },
      claude(home),
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("длинный транскрипт (50 МБ) с живым монитором в конце — тишина за пару секунд, а не за пять", () => {
    const home = swarmHome(["acme/swarm"]);
    const filler = `${OTHER}\n`.repeat(Math.ceil((50 * 1024 * 1024) / (OTHER.length + 1)));
    const file = transcript([filler + monitorLine(60_000), OTHER]);
    try {
      const started = Date.now();
      const r = runStop({ cwd: "/work", transcript_path: file }, claude(home));
      const took = Date.now() - started;
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
      // Старый проход tr по всему файлу: ~5 с. Порог с запасом на параллельные тесты.
      expect(took).toBeLessThan(3000);
    } finally {
      rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("живой монитор виден при NUL в транскрипте", () => {
    const home = swarmHome(["acme/swarm"]);
    const file = transcript([monitorLine(60_000)]);
    writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from([0])]));
    const r = runStop(
      { cwd: "/work", transcript_path: file },
      claude(home),
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("NUL перед timestamp не прячет истечение монитора", () => {
    const home = swarmHome(["acme/swarm"]);
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          name: "Monitor",
          input: {
            ws: { url: "wss://taskless.ru/api/swarm/orchestrator-feed?token=abc" },
            description: "дела оркестратора роя",
            timeout_ms: 1_800_000,
          },
        }],
      },
      timestamp: new Date(Date.now() - 1_810_000).toISOString(),
    });
    const at = line.indexOf('"timestamp"');
    expect(at).toBeGreaterThan(0);
    const file = transcript([]);
    writeFileSync(file, Buffer.concat([
      Buffer.from(line.slice(0, at)),
      Buffer.from([0]),
      Buffer.from(line.slice(at)),
    ]));
    const r = runStop({ cwd: "/work", transcript_path: file }, claude(home));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).reason).toBe(TAPE);
  });

  it("упавший Monitor не считается живым", () => {
    const home = swarmHome(["acme/swarm"]);
    const result = JSON.stringify({
      type: "tool_result",
      is_error: true,
      content: "Error: url rejected",
    });
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([monitorLine(60_000), result]) },
      claude(home),
    );
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).reason).toBe(TAPE);
  });

  it("is_error с пробелом у Monitor тоже не живой", () => {
    const home = swarmHome(["acme/swarm"]);
    const result = '{"type":"tool_result","is_error": true,"content":"Error: url rejected"}';
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([monitorLine(60_000), result]) },
      claude(home),
    );
    expect(JSON.parse(r.stdout).reason).toBe(TAPE);
  });

  it("ошибка чужого тула не гасит живой Monitor", () => {
    const home = swarmHome(["acme/swarm"]);
    const line = JSON.stringify({
      type: "assistant",
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      message: {
        content: [{
          type: "tool_use",
          id: "toolu_mon",
          name: "Monitor",
          input: {
            ws: { url: "wss://taskless.ru/api/swarm/orchestrator-feed?token=abc" },
            timeout_ms: 1_800_000,
          },
        }],
      },
    });
    const other = JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_other", is_error: true, content: "nope" }],
      },
    });
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([line, other]) },
      claude(home),
    );
    expect(r.stdout).toBe("");
  });

  it("tool_result с тем же id и is_error гасит Monitor", () => {
    const home = swarmHome(["acme/swarm"]);
    const line = JSON.stringify({
      type: "assistant",
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      message: {
        content: [{
          type: "tool_use",
          id: "toolu_mon",
          name: "Monitor",
          input: {
            ws: { url: "wss://taskless.ru/api/swarm/orchestrator-feed?token=abc" },
            timeout_ms: 1_800_000,
          },
        }],
      },
    });
    const bad = JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_mon", is_error: true, content: "Error: url rejected" }],
      },
    });
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([line, bad]) },
      claude(home),
    );
    expect(JSON.parse(r.stdout).reason).toBe(TAPE);
  });

  it("is_error чужого результата на той же строке не гасит Monitor", () => {
    const home = swarmHome(["acme/swarm"]);
    const line = JSON.stringify({
      type: "assistant",
      timestamp: new Date(Date.now() - 60_000).toISOString(),
      message: {
        content: [{
          type: "tool_use",
          id: "toolu_mon",
          name: "Monitor",
          input: {
            ws: { url: "wss://taskless.ru/api/swarm/orchestrator-feed?token=abc" },
            timeout_ms: 1_800_000,
          },
        }],
      },
    });
    const both = JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "toolu_other", is_error: true, content: "nope" },
          { type: "tool_result", tool_use_id: "toolu_mon", is_error: false, content: "listening" },
        ],
      },
    });
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([line, both]) },
      claude(home),
    );
    expect(r.stdout).toBe("");
  });

  it("успешный tool_result и перевзвод после ошибки — тишина", () => {
    const home = swarmHome(["acme/swarm"]);
    const ok = JSON.stringify({ type: "tool_result", is_error: false, content: "listening" });
    const fail = JSON.stringify({ type: "tool_result", is_error: true, content: "Error: url rejected" });
    const live = runStop(
      { cwd: "/work", transcript_path: transcript([monitorLine(60_000), ok]) },
      claude(home),
    );
    expect(live.stdout).toBe("");
    const rearmed = runStop(
      { cwd: "/work", transcript_path: transcript([monitorLine(60_000), fail, monitorLine(10_000)]) },
      claude(home),
    );
    expect(rearmed.stdout).toBe("");
  });

  it("origin с хвостом .git/ узнаётся как репозиторий роя", () => {
    const home = swarmHome(["acme/swarm"]);
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([OTHER]) },
      claude(home, "https://github.com/Acme/Swarm.git/"),
    );
    expect(JSON.parse(r.stdout).reason).toBe(TAPE);
  });

  const realRepo = (origin: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "kit-real-git-"));
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    const init = spawnSync("git", ["init"], { cwd: dir, env, encoding: "utf8" });
    expect(init.status).toBe(0);
    const remote = spawnSync("git", ["remote", "add", "origin", origin], { cwd: dir, env, encoding: "utf8" });
    expect(remote.status).toBe(0);
    return dir;
  };

  it("GIT_DIR чужого репозитория не глушит Stop в репозитории роя", () => {
    const home = swarmHome(["acme/swarm"]);
    const swarm = realRepo("git@github.com:Acme/Swarm.git");
    const foreign = realRepo("https://github.com/Other/Foreign.git");
    const r = runStop(
      { cwd: swarm, transcript_path: transcript([OTHER]) },
      {
        ...claude(home),
        PATH: "/usr/bin:/bin",
        GIT_DIR: path.join(foreign, ".git"),
      },
    );
    expect(JSON.parse(r.stdout).reason).toBe(TAPE);
  });

  it("GIT_DIR репозитория роя не включает гейт в чужом каталоге", () => {
    const home = swarmHome(["acme/swarm"]);
    const swarm = realRepo("git@github.com:Acme/Swarm.git");
    const foreign = realRepo("https://github.com/Other/Foreign.git");
    const r = runStop(
      { cwd: foreign, transcript_path: transcript([OTHER]) },
      {
        ...claude(home),
        PATH: "/usr/bin:/bin",
        GIT_DIR: path.join(swarm, ".git"),
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("истёкший монитор — снова строка про ленту, последний перевзвод решает", () => {
    const home = swarmHome(["acme/swarm"]);
    const expired = runStop(
      { cwd: "/work", transcript_path: transcript([monitorLine(31 * 60_000)]) },
      claude(home),
    );
    expect(JSON.parse(expired.stdout).reason).toBe(TAPE);
    const rearmed = runStop(
      { cwd: "/work", transcript_path: transcript([monitorLine(31 * 60_000), monitorLine(60_000)]) },
      claude(home),
    );
    expect(rearmed.stdout).toBe("");
  });

  it("вне репозитория роя хук молчит, даже если в транскрипте были туры роя", () => {
    const home = swarmHome(["other/repo"]);
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([OTHER]) },
      claude(home),
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("клиент без Monitor в репозитории роя — текст про swarm_wait_event, а не про ленту", () => {
    const home = swarmHome(["acme/swarm"]);
    const lines = Array.from({ length: 300 }, () => OTHER);
    const r = runStop(
      { cwd: "/work", transcript_path: transcript(lines) },
      {
        CLAUDECODE: "",
        TASKLESS_SWARM_DRONE: "",
        SWARM_TASK_SLUG: "",
        HOME: home,
        PATH: `${stubDir}:${process.env.PATH ?? ""}`,
        STUB_REMOTE: "https://github.com/Acme/Swarm.git",
      },
    );
    expect(r.stdout).toContain("swarm_wait_event");
    expect(r.stdout).not.toContain(TAPE);
  });

  it("упоминание Monitor в тексте и чужой Monitor ленту не взводят", () => {
    const home = swarmHome(["acme/swarm"]);
    const text = '"type":"text","text":"Monitor orchestrator-feed в тексте"';
    const other = monitorLine(60_000, "wss://example.test/logs");
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([text, other]) },
      claude(home),
    );
    expect(JSON.parse(r.stdout).reason).toBe(TAPE);
  });

  it("дрон в репозитории роя ленту не взводит", () => {
    const home = swarmHome(["acme/swarm"]);
    const r = runStop(
      { cwd: "/work", transcript_path: transcript([OTHER]) },
      { ...claude(home), TASKLESS_SWARM_DRONE: "1" },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});

// TAS-1117: TASKLESS_PLUGIN_HOOKS=off гасит все хуки плагина — для тех, кому нужны
// только скиллы и MCP. Каждый хук молча выходит с 0 и пустым stdout, ещё до работы.
describe("TASKLESS_PLUGIN_HOOKS=off", () => {
  const cases: Array<[string, string]> = [
    ["commit-slug.sh", 'git commit -m "поправил опечатку"'],
    ["merge-gate.sh", "gh pr merge 12 --squash"],
    ["session-start.sh", ""],
    ["swarm-watch.sh", ""],
  ];
  for (const [script, command] of cases) {
    it(`${script} молчит`, () => {
      expect(run(script, command, { TASKLESS_PLUGIN_HOOKS: "off" })).toBe("");
    });
  }

  it("без переменной хук работает как раньше", () => {
    expect(run("commit-slug.sh", 'git commit -m "поправил опечатку"', { TASKLESS_PLUGIN_HOOKS: "" })).toContain('"additionalContext"');
  });
});
