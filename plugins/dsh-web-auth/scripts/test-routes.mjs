// dsh-web-auth bind route checks: mount the host half into a minimal stub
// context and drive its HTTP routes directly.
//
// 覆盖：绑定状态的读取、输入校验（host 白名单 / 端口范围）、端口占用预检、
// configEditor.edit 回调「没动的键原样保留（含 !!js 表达式）」、写入失败把原因
// 带回面板，以及路由确实落在密码门之后（回环免密 / 非回环无 cookie 401 /
// 登录后放行）。不启动 dsh，也不碰正在跑的实例。
// 另测手机入口的 head 注入：narrowLayout 开关决定是否下发单列兜底 CSS。
//
// Run: node scripts/test-routes.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 先把 DSH_HOME 指向临时目录再导入插件：token 与密码文件的默认路径在模块加载
// 时算出来，否则这次测试会往运维真实的 DSH home 里写文件。
const testHome = mkdtempSync(join(tmpdir(), "dsh-web-auth-test-"));
process.env.DSH_HOME = testHome;
process.on("exit", () => {
  try {
    rmSync(testHome, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const plugin = await import("../src/index.js");

// ── stub cordis context ─────────────────────────────────────────────────────

const EXACT = new Map();
// 官方 connection 行注册的 /api 前缀在插件 apply 之前就存在，插件的 sweep 会把它
// 一起包进门后；/api/auth/* 由 authorizeHttp 直接交给插件自己的 handler。
const PREFIXES = new Map([["/api", {
  kind: "prefix",
  path: "/api",
  handler: async (req, res) => {
    // 回显权威字段：用来断言官方 RPC 通道保持真实 authority（不被回环改写）。
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found", host: req.headers.host, peer: req.socket.remoteAddress }));
  }
}]]);

const webServer = {
  port: 3080,
  host: "127.0.0.1",
  exact: EXACT,
  prefixes: PREFIXES,
  upgrades: new Map(),
  fallback: undefined,
  register(route) {
    EXACT.set(route.path, route);
    return () => EXACT.delete(route.path);
  },
  registerUpgrade() {
    return () => {};
  },
  registerFallback(handler) {
    this.fallback = handler;
    return () => {};
  },
  tapIndex() {
    return () => {};
  }
};

const RAW_PORT = { __jsExpr: "ctx.webStartup.port ?? 3080" };
// 模拟 dsh 0.2.1-rc.2 起的 webserver host schema：只接受具体 IP 字面量，拒绝通配。
// 面板的候选列表按这个 schema 过滤，避免写出一个服务起不来的 host（实测事故就是
// patch 里残留 `host: 0.0.0.0` 让 required 插件 webserver 直接激活失败）。
webServer.constructor = {
  Config(value) {
    if (value.host === "0.0.0.0" || value.host === "::") {
      throw new Error(`webserver: host ${JSON.stringify(value.host)} is an unspecified (wildcard) address`);
    }
    return value;
  }
};
const entryConfig = {
  host: "127.0.0.1",
  port: RAW_PORT,
  compression: "gzip",
  compressionLevel: 1,
  compressionThresholdBytes: 1024
};
const webserverEntry = {
  options: { id: "webserver", name: "@deepseek-ai/dsh-host-webserver", config: entryConfig }
};
// 本插件自己的行：Web 访问配置写进它的 mobile。
const webAuthEntry = {
  options: {
    id: "web-auth",
    name: "@henlii/dsh-web-auth",
    config: { passwordFile: "/tmp/none", mobile: { enabled: true, port: 3081 } }
  }
};
// 桌面端的 web-runtime 行：同一个开关要一并写它的 openBrowser。
const runtimeEntry = {
  options: { id: "web-runtime", name: "@deepseek-ai/dsh-web-app", config: { openBrowser: false, printUrl: true, surfaceContext: true } }
};
// 官方的 connection 行：绑定地址同步写入它的 trustedHosts。
const connectionEntry = {
  options: {
    id: "connection",
    name: "@deepseek-ai/dsh-client-connection",
    config: { trustedHosts: ["100.99.31.9"], recovery: { generationReadyWarnMs: 10000 } }
  }
};
const edits = [];
let editorAvailable = true;
let editError = null;
const configEditor = {
  documentPath: join(testHome, "profiles", "web", "cordis.patch.yml"),
  entries: () => [webserverEntry, connectionEntry, webAuthEntry, runtimeEntry],
  async edit(entry, change) {
    if (editError !== null) throw editError;
    edits.push({ id: entry.options.id, next: change(entry.options.config, {}) });
  }
};

const services = { webServer, configEditor };
const intervals = [];
const disposers = [];
const ctx = {
  get(name) {
    if (name === "configEditor" && !editorAvailable) return void 0;
    return services[name];
  },
  effect(fn) {
    const dispose = fn();
    const off = () => {
      if (typeof dispose === "function") dispose();
    };
    disposers.push(off);
    return off;
  },
  interval(fn, ms) {
    intervals.push({ fn, ms });
    return () => {};
  }
};

plugin.apply(ctx, { password: "s3cret", mobile: { enabled: false } });
assert.deepEqual(plugin.inject, ["webServer"], "不应在顶层 inject 强依赖 timer（0.4.0 已迁至 std:timer）");
assert.ok(EXACT.has("/api/dsh-web-auth/bind"), "bind 路由应已注册");

// ── stub HTTP request/response ──────────────────────────────────────────────

function makeRes() {
  return {
    status: null,
    headers: null,
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(text) {
      this.body = text || "";
    },
    once() {}
  };
}

function makeReq({ method = "GET", url = "/", headers = {}, body = null, peer = "127.0.0.1" }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress: peer };
  req.resume = () => {};
  // 路由通过 'data'/'end' 读 body，推到下一个 tick，等 handler 挂好监听。
  setImmediate(() => {
    if (body !== null) req.emit("data", Buffer.from(body));
    req.emit("end");
  });
  return req;
}

/** 走真实的注册表：/api/auth/* 与未命中的路径落到 /api 前缀，其余走 exact。 */
async function callApi(pathname, options = {}) {
  const route = EXACT.get(pathname) ?? PREFIXES.get("/api");
  const req = makeReq({ ...options, url: pathname });
  const res = makeRes();
  await route.handler(req, res);
  let body = null;
  try {
    body = res.body.length > 0 ? JSON.parse(res.body) : null;
  } catch {
    /* 非 JSON 响应保持 null */
  }
  return { res, body };
}

const freePort = () => new Promise((resolve) => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1", () => {
    const port = probe.address().port;
    probe.close(() => resolve(port));
  });
});

// ── 读取绑定状态 ────────────────────────────────────────────────────────────

let r = await callApi("/api/dsh-web-auth/bind");
assert.equal(r.res.status, 200);
assert.equal(r.body.ok, true);
assert.equal(r.body.host, "127.0.0.1");
assert.equal(r.body.port, 3080);
assert.equal(r.body.editable, true);
assert.equal(r.body.reason, null);
assert.equal(r.body.patchPath, configEditor.documentPath);
// 候选地址 = 本机网卡 + 回环，逐个过 host schema；通配不在其中。
assert.ok(Array.isArray(r.body.hosts), "GET 应给出候选绑定地址");
assert.ok(r.body.hosts.includes("127.0.0.1"), "回环应在候选里");
assert.ok(!r.body.hosts.includes("0.0.0.0"), "schema 拒绝的通配地址不应出现在候选里");
const lanHost = r.body.hosts.find((value) => value !== "127.0.0.1" && value !== "::1");
assert.ok(typeof lanHost === "string" && lanHost.length > 0, "本机应至少有一个非回环地址");

// 非回环、没登录：路由在密码门之后。
r = await callApi("/api/dsh-web-auth/bind", { peer: "192.0.2.9" });
assert.equal(r.res.status, 401);

// 方法围栏。
r = await callApi("/api/dsh-web-auth/bind", { method: "PUT" });
assert.equal(r.res.status, 405);

// ── 输入校验：非法输入不碰磁盘 ──────────────────────────────────────────────

edits.length = 0;
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "192.168.1.5", port: 3080 }) });
assert.equal(r.res.status, 400);
assert.match(r.body.error, /绑定地址/);

// host schema 现在就拒的值必须在写盘之前挡住（否则服务整个起不来）。
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "0.0.0.0", port: 3080 }) });
assert.equal(r.res.status, 400);

r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: "abc" }) });
assert.equal(r.res.status, 400);

r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: 65536 }) });
assert.equal(r.res.status, 400);

r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: 3080.5 }) });
assert.equal(r.res.status, 400);

r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1" }) });
assert.equal(r.res.status, 400);
assert.equal(edits.length, 0, "被拒绝的请求不应写配置");

// ── 端口占用预检 ────────────────────────────────────────────────────────────

const holder = createServer();
const heldPort = await new Promise((resolve) => holder.listen(0, "127.0.0.1", () => resolve(holder.address().port)));
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: heldPort }) });
assert.equal(r.res.status, 409);
assert.match(r.body.error, /不可用/);
assert.equal(edits.length, 0);
await new Promise((resolve) => holder.close(resolve));

// ── 写入前的 next config ────────────────────────────────────────────────────

// 只改绑定地址：同步 connection.trustedHosts；端口那一行的 !!js 表达式必须原样保留
// （写死等于废掉 --port）。
edits.length = 0;
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: lanHost, port: 3080 }) });
assert.equal(r.res.status, 200);
assert.equal(edits.length, 2, "绑定地址变化时先写 connection.trustedHosts，再写 webserver");
const connectionEdit = edits.find((item) => item.id === "connection");
assert.ok(connectionEdit.next.trustedHosts.includes(lanHost), "新绑定地址应写入 trustedHosts");
assert.ok(!connectionEdit.next.trustedHosts.includes("127.0.0.1"), "旧地址不应残留");
const webserverEdit = edits.find((item) => item.id === "webserver");
assert.equal(webserverEdit.next.host, lanHost);
assert.deepEqual(webserverEdit.next.port, RAW_PORT);
assert.equal(webserverEdit.next.compression, "gzip", "未改动的键要原样带回");
assert.equal(r.body.trustedHosts.applied, true);

// 改端口：绑定地址不动，不碰 trustedHosts。
const free = await freePort();
edits.length = 0;
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: free }) });
assert.equal(r.res.status, 200);
assert.equal(edits.length, 1);
assert.equal(edits[0].id, "webserver");
assert.equal(edits[0].next.port, free);
assert.equal(edits[0].next.host, "127.0.0.1");

// 端口 0 = 系统分配：允许，且不预检。
edits.length = 0;
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: 0 }) });
assert.equal(r.res.status, 200);
assert.equal(edits[0].id, "webserver");
assert.equal(edits[0].next.port, 0);

// ── 登录后的非回环请求放行 ──────────────────────────────────────────────────

r = await callApi("/api/auth/login", { method: "POST", peer: "192.0.2.9", body: JSON.stringify({ password: "s3cret" }) });
assert.equal(r.res.status, 200);
const cookie = String(r.res.headers["set-cookie"]).split(";")[0];

const free2 = await freePort();
edits.length = 0;
r = await callApi("/api/dsh-web-auth/bind", {
  method: "POST",
  peer: "192.0.2.9",
  headers: { cookie },
  body: JSON.stringify({ host: lanHost, port: free2 })
});
assert.equal(r.res.status, 200);
assert.equal(edits.length, 2);
const authedWebserver = edits.find((item) => item.id === "webserver");
const authedConnection = edits.find((item) => item.id === "connection");
assert.equal(authedWebserver.next.host, lanHost);
assert.equal(authedWebserver.next.port, free2);
assert.ok(authedConnection.next.trustedHosts.includes(lanHost));

// ── 旧版 dsh：host schema 放行通配时通配仍应可选 ─────────────────────────────

webServer.constructor = { Config: (value) => value };
r = await callApi("/api/dsh-web-auth/bind");
assert.ok(r.body.hosts.includes("0.0.0.0"), "schema 放行时通配应留在候选里");
edits.length = 0;
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "0.0.0.0", port: 3080 }) });
assert.equal(r.res.status, 200);
assert.equal(edits.length, 1, "通配绑定推导不出 authority，不写 trustedHosts");
assert.equal(edits[0].id, "webserver");
assert.equal(edits[0].next.host, "0.0.0.0");
assert.equal(r.body.trustedHosts.reason, "wildcard bind has no reachable authority");
delete webServer.constructor;

// ── 宿主侧不可用 / 写入失败 ─────────────────────────────────────────────────

editorAvailable = false;
r = await callApi("/api/dsh-web-auth/bind");
assert.equal(r.body.editable, false);
assert.match(r.body.reason, /configEditor/);
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: 3080 }) });
assert.equal(r.res.status, 503);
editorAvailable = true;

editError = new Error('Configuration for "webserver" is overridden by a home patch or command-line overlay');
r = await callApi("/api/dsh-web-auth/bind", { method: "POST", body: JSON.stringify({ host: "127.0.0.1", port: 3080 }) });
assert.equal(r.res.status, 500);
assert.match(r.body.error, /home patch/);
editError = null;

// ── 自围栏路由回环外观；依赖宿主 fence 的路由保持真实 authority ─────────────
// 看板/技能中心在自己的路由上围栏「回环 socket + 回环 Host」，不查宿主 cookie，
// 改写 Host 安全。dsh-update 这类调 connection.requestRejection 的路由必须保留
// 真实 Host：宿主 cookie 名与签名负载都绑定真实 authority，改写后必然 401。

const seen = [];
function captureRoute(path) {
  webServer.register({
    kind: "exact",
    path,
    handler: async (req, res) => {
      seen.push({
        path,
        host: req.headers.host,
        peer: req.socket.remoteAddress,
        site: req.headers["sec-fetch-site"],
        origin: req.headers.origin
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    }
  });
}
captureRoute("/api/task-board/state");
captureRoute("/api/dsh-update/status");

// 未登录的远程请求仍在密码门之后，到不了插件路由。
seen.length = 0;
r = await callApi("/api/task-board/state", { peer: "192.0.2.9" });
assert.equal(r.res.status, 401);
assert.equal(seen.length, 0, "未认证请求不应到达插件路由");

// 内置清单命中（看板）：插件看到回环 socket、回环 Host 与同源标记。
seen.length = 0;
r = await callApi("/api/task-board/state", { peer: "192.0.2.9", headers: { cookie } });
assert.equal(r.res.status, 200);
assert.equal(seen.length, 1);
assert.equal(seen[0].host, "127.0.0.1:3080", "自围栏路由应看到回环 Host");
assert.equal(seen[0].peer, "127.0.0.1", "socket peer 应被影子为回环");
assert.equal(seen[0].site, "same-origin");
assert.equal(seen[0].origin, "http://127.0.0.1:3080");

// 未列入清单、依赖宿主 authority cookie 的路由（dsh-update）：真实 Host / peer。
seen.length = 0;
r = await callApi("/api/dsh-update/status", {
  peer: "192.0.2.9",
  headers: { cookie, host: "192.0.2.9:3080" }
});
assert.equal(r.res.status, 200);
assert.equal(seen[0].host, "192.0.2.9:3080", "依赖宿主 fence 的路由不能被改写为回环 Host");
assert.equal(seen[0].peer, "192.0.2.9", "依赖宿主 fence 的路由应看到真实 peer");

// 官方 /api 前缀（RPC 通道）：保持真实 Host 与 peer，不被重写。
r = await callApi("/api/unknown-rpc-endpoint", {
  peer: "192.0.2.9",
  headers: { cookie, host: "192.0.2.9:3080" }
});
assert.equal(r.res.status, 404);
assert.equal(r.body.host, "192.0.2.9:3080", "官方 /api 前缀不应被改写为回环 Host");
assert.equal(r.body.peer, "192.0.2.9", "官方 /api 前缀应看到真实 peer");

// 回环直连本就免密免改写。
seen.length = 0;
r = await callApi("/api/task-board/state", { peer: "127.0.0.1", headers: { host: "127.0.0.1:3080" } });
assert.equal(r.res.status, 200);
assert.equal(seen[0].host, "127.0.0.1:3080");
assert.equal(seen[0].peer, "127.0.0.1");

// ── Web 访问配置：只配代理入口，不暴露本地回环绑定 ─────────────────────────
r = await callApi("/api/dsh-web-auth/access");
assert.equal(r.res.status, 200);
assert.equal(r.body.enabled, true);
assert.equal(r.body.port, 3081);
assert.ok(Array.isArray(r.body.urls) && r.body.urls.every((url) => url.startsWith("http://")), "入口地址列表");
assert.ok(!("host" in r.body) || r.body.host === "0.0.0.0", "面板不暴露回环绑定");

edits.length = 0;
r = await callApi("/api/dsh-web-auth/access", { method: "POST", body: JSON.stringify({ enabled: true, port: 3099 }) });
assert.equal(r.res.status, 200);
const accessEdit = edits.find((item) => item.id === "web-auth");
assert.equal(accessEdit.next.mobile.port, 3099, "入口端口写进 mobile.port");
assert.equal(accessEdit.next.mobile.enabled, true);
assert.equal(edits.find((item) => item.id === "web-runtime"), undefined, "不再写 web-runtime（openBrowser 会带来启动弹窗）");

// 与 dsh 本体同端口：写文件之前就拒。
r = await callApi("/api/dsh-web-auth/access", { method: "POST", body: JSON.stringify({ enabled: true, port: 3080 }) });
assert.equal(r.res.status, 400);

// ── 手机 head 注入：窄屏兜底受 narrowLayout 控制 ────────────────────────────
// 注入函数不导出，这里从源码切片取出纯函数后直接驱动，避免为了测试放宽导出面。
const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const blockStart = source.indexOf("const MOBILE_HEAD");
const fnStart = source.indexOf("function injectMobileHead");
assert.ok(blockStart !== -1 && fnStart > blockStart, "源码里能找到 head 注入段");
const fnEnd = source.indexOf("\n}\n", fnStart) + 3;
const inject = new Function(`${source.slice(blockStart, fnEnd)}; return injectMobileHead;`)();

const SAMPLE = '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body></body></html>';
const off = inject(SAMPLE, false);
assert.ok(off.includes("__dshmNarrowLayout=false"), "关闭时下发 false 标记");
assert.ok(off.includes("viewport-fit=cover"), "viewport 修正不受开关影响");
assert.ok(!off.includes("data-dshm-critical"), "关闭时不下发单列兜底 CSS");
assert.ok(!off.includes('content="width=device-width, initial-scale=1" />'), "原 viewport 被替换");

const on = inject(SAMPLE, true);
assert.ok(on.includes("__dshmNarrowLayout=true"), "开启时下发 true 标记");
assert.ok(on.includes("data-dshm-critical"), "开启时下发单列兜底 CSS");
assert.equal(inject(on, true), on, "已注入的页面不重复注入");

// ── 未配置密码 + 手机入口开启：apply 不抛错，回环仍能看到未配置，非回环 503 ──
// 回归点：proxy 构造期抛错会让整个插件半边挂载失败，界面显示加载异常，而回环设置页
// 正是唯一能补密码的出口，必须仍然可用。
const noPasswordPort = await freePort();
let applyError = null;
try {
  plugin.apply(ctx, {
    passwordFile: join(testHome, "missing-web-auth.password"),
    mobile: { enabled: true, host: "127.0.0.1", port: noPasswordPort }
  });
} catch (error) {
  applyError = error;
}
assert.equal(applyError, null, `未配置密码时 apply 不应抛错：${applyError === null ? "" : applyError.message}`);

r = await callApi("/api/auth/status", { peer: "127.0.0.1" });
assert.equal(r.res.status, 200, "回环仍要拿到状态，否则面板无从设密码");
assert.equal(r.body.passwordConfigured, false, "回环应报告未配置");
r = await callApi("/api/auth/status", { peer: "192.0.2.9" });
assert.equal(r.res.status, 503, "非回环在未配置密码时仍是 503");

// ── dsh 0.3.0 适配：显式 /api/auth/* 路由策略、peer 透传、entry-url 与 connection.authentication ──
assert.equal(EXACT.get("/api/auth/status")?.auth, "anonymous");
assert.equal(EXACT.get("/api/auth/login")?.auth, "anonymous");
assert.equal(EXACT.get("/api/auth/logout")?.auth, "anonymous");
assert.equal(EXACT.get("/api/auth/password")?.auth, "required");
assert.equal(EXACT.get("/api/auth/sessions")?.auth, "required");
assert.equal(EXACT.get("/api/auth/sessions/revoke")?.auth, "required");

// 3 参 HTTP handler (req, res, peer) 在回环与非回环已认证两条路径都必须透传 peer。
const fakePeer = { id: "peer-owner-1", principal: { kind: "owner" } };
let capturedHttpPeer = null;
webServer.register({
  kind: "exact",
  path: "/api/dsh-030-peer-test",
  auth: "required",
  handler: async (req, res, peer) => {
    capturedHttpPeer = peer;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }
});
const peerReq = makeReq({ url: "/api/dsh-030-peer-test", peer: "127.0.0.1" });
const peerRes = makeRes();
await EXACT.get("/api/dsh-030-peer-test").handler(peerReq, peerRes, fakePeer);
assert.equal(peerRes.status, 200);
assert.equal(capturedHttpPeer, fakePeer, "0.3.0 回环 HTTP handler 的 peer 参数必须透传");

// 非回环已登录分支的 HTTP peer 透传（先通过密码门登录）
r = await callApi("/api/auth/login", { method: "POST", peer: "192.0.2.9", body: JSON.stringify({ password: "s3cret" }) });
// 当前最后一次 apply 是未配置密码，另用独立 0.3.0 stub 验证非回环已认证 HTTP + WS 透传与 provider 全路径。
const { createServer: createHttpServer } = await import("node:http");
let capturedProxySecret = "";
const stubUpstream030 = createHttpServer((req, res) => {
  if (typeof req.headers["x-dsh-web-auth-proxy"] === "string") {
    capturedProxySecret = req.headers["x-dsh-web-auth-proxy"];
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
});
await new Promise((resolve) => stubUpstream030.listen(0, "127.0.0.1", resolve));
const upstreamPort030 = stubUpstream030.address().port;
const proxyPort030 = await freePort();

let capturedUpgradePeer = null;
const registeredUpgrades = [];
const ws030 = {
  host: "127.0.0.1",
  port: upstreamPort030,
  exact: new Map(),
  prefixes: new Map(),
  fallback: undefined,
  register(route) {
    this.exact.set(route.path, route);
    return () => this.exact.delete(route.path);
  },
  registerUpgrade(route) {
    registeredUpgrades.push(route);
    return () => {};
  },
  registerFallback(handler) {
    this.fallback = handler;
    return () => {};
  },
  tapIndex() { return () => {}; }
};
const registeredProviders = [];
let peerDisposed = false;
let createdOwnerPeer = null;
const conn030 = {
  createPeer(opts) {
    createdOwnerPeer = { id: "proxy-owner", principal: opts.principal, dispose() { peerDisposed = true; return Promise.resolve(); } };
    return createdOwnerPeer;
  }
};
const authRegistry030 = {
  register(provider) {
    registeredProviders.push(provider);
    return () => {
      const idx = registeredProviders.indexOf(provider);
      if (idx !== -1) registeredProviders.splice(idx, 1);
    };
  }
};
const disposers030 = [];
const ctx030 = {
  get(name) {
    if (name === "webServer") return ws030;
    if (name === "connection") return conn030;
    if (name === "connection:authentication" || name === "connection.authentication") return authRegistry030;
    return void 0;
  },
  inject(deps, cb) {
    // 模拟 0.4.0 同时兼容冒号键与点号键的宿主，验证不会重复注册两个 provider。
    if (deps.includes("connection") && (deps.includes("connection:authentication") || deps.includes("connection.authentication"))) {
      cb(ctx030);
    }
  },
  emit(_subject, event, _baseUrl, entries) {
    if (event === "webserver/entry-url" && Array.isArray(entries)) {
      entries.push({ label: "bad", url: "http://[::invalid" });
      entries.push({ label: "dsh web", url: "/?token=from-entry-url", open: true });
    }
  },
  effect(fn) {
    const off = fn();
    if (typeof off === "function") disposers030.push(off);
    return () => { if (typeof off === "function") off(); };
  },
  interval() { return () => {}; }
};

// mobile.enabled === false 时不应注册多余的 connection.authentication 提供方。
plugin.apply(ctx030, { password: "s3cret", mobile: { enabled: false } });
assert.equal(registeredProviders.length, 0, "关闭手机代理时不应注册内部鉴权提供方");
for (const off of disposers030.splice(0)) off();

// 启用手机代理后：注册提供方、真实代理请求注入内部头、provider 放行合法头（普通对象/Headers/绑定的本机 IP）并拒绝非本机或错头。
plugin.apply(ctx030, { password: "s3cret", mobile: { enabled: true, host: "127.0.0.1", port: proxyPort030 } });
assert.equal(registeredProviders.length, 1, "0.3.0 启用手机代理时应注册 connection.authentication 提供方");
await new Promise((resolve) => setTimeout(resolve, 60));

const pLogin = await fetch(`http://127.0.0.1:${proxyPort030}/__mobile/auth`, {
  method: "POST",
  redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: "password=s3cret"
});
const pCookie = String(pLogin.headers.get("set-cookie")).split(";")[0];
const pProbe = await fetch(`http://127.0.0.1:${proxyPort030}/probe`, { headers: { cookie: pCookie } });
assert.equal(pProbe.status, 200);
assert.ok(capturedProxySecret.length >= 64, "代理应向下游发送 32 字节随机十六进制密钥");

const provider = registeredProviders[0];
assert.equal(provider.authenticate({ headers: {} }), void 0, "缺内部鉴权头应拒绝");
assert.equal(provider.authenticate({ headers: { "x-dsh-web-auth-proxy": "wrong" } }), void 0, "错误密钥应拒绝");
assert.equal(provider.authenticate({ headers: { "x-dsh-web-auth-proxy": capturedProxySecret } }), createdOwnerPeer, "合法普通对象头应返回 ownerPeer");
assert.equal(provider.authenticate({ headers: new Headers({ "x-dsh-web-auth-proxy": capturedProxySecret }) }), createdOwnerPeer, "合法 Headers 对象应返回 ownerPeer");
assert.equal(
  provider.authenticate({ socket: { remoteAddress: "192.0.2.9" }, headers: { "x-dsh-web-auth-proxy": capturedProxySecret } }),
  void 0,
  "非本机回环且非绑定地址的 socket 应拒绝"
);
ws030.host = "100.99.31.9";
assert.equal(
  provider.authenticate({ socket: { remoteAddress: "::ffff:100.99.31.9" }, headers: { "x-dsh-web-auth-proxy": capturedProxySecret } }),
  createdOwnerPeer,
  "绑定非回环网卡 IP 时同网卡本机连接应放行"
);
ws030.host = "127.0.0.1";

// 非回环已认证 HTTP 与 WS 均透传 peer。
const login030Req = makeReq({ method: "POST", url: "/api/auth/login", peer: "192.0.2.9", body: JSON.stringify({ password: "s3cret" }) });
const login030Res = makeRes();
await ws030.exact.get("/api/auth/login").handler(login030Req, login030Res);
assert.equal(login030Res.status, 200);
const cookie030 = String(login030Res.headers["set-cookie"]).split(";")[0];

let capturedLanHttpPeer = null;
ws030.register({
  kind: "exact",
  path: "/api/dsh-030-lan-peer",
  auth: "required",
  handler: async (_req, res, peer) => {
    capturedLanHttpPeer = peer;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }
});
const lanPeerReq = makeReq({ url: "/api/dsh-030-lan-peer", peer: "192.0.2.9", headers: { cookie: cookie030, host: "192.0.2.9:3080" } });
const lanPeerRes = makeRes();
await ws030.exact.get("/api/dsh-030-lan-peer").handler(lanPeerReq, lanPeerRes, fakePeer);
assert.equal(lanPeerRes.status, 200);
assert.equal(capturedLanHttpPeer, fakePeer, "0.3.0 非回环已认证 HTTP handler 必须透传 peer");

ws030.registerUpgrade({
  path: "/api/remote.mux",
  handler: (_req, _socket, _head, peer) => { capturedUpgradePeer = peer; }
});
registeredUpgrades[0].handler({ socket: { remoteAddress: "127.0.0.1" }, headers: {} }, {}, Buffer.alloc(0), fakePeer);
assert.equal(capturedUpgradePeer, fakePeer, "0.3.0 回环 upgrade handler 的 peer 参数必须透传");
capturedUpgradePeer = null;
registeredUpgrades[0].handler({ socket: { remoteAddress: "192.0.2.9" }, headers: { cookie: cookie030, host: "192.0.2.9:3080" } }, {}, Buffer.alloc(0), fakePeer);
assert.equal(capturedUpgradePeer, fakePeer, "0.3.0 非回环已认证 upgrade handler 的 peer 参数必须透传");

// launchToken 回退 webserver/entry-url 事件（含跳过首条非法 URL 后读取第二条相对路径）。
let seenFallbackUrl = "";
ws030.registerFallback((req) => { seenFallbackUrl = req.url; });
await ws030.fallback({ method: "GET", url: "/", socket: { remoteAddress: "192.0.2.9" }, headers: {} }, makeRes());
assert.equal(seenFallbackUrl, "/?token=from-entry-url", "fallback 应通过 webserver/entry-url 事件提取启动 token");

// 清理时应销毁 Peer、关闭代理并移除 provider。
for (const off of disposers030) off();
assert.equal(peerDisposed, true, "dispose 应释放 ownerPeer");
assert.equal(registeredProviders.length, 0, "dispose 应卸载鉴权提供方");

// 纯 0.4.0 冒号键（无点号键、无 conn.authentication 属性）且 dispose 后可二次热重载注册。
const colonProviders = [];
let colonPeerCount = 0;
const colonDisposers = [];
const ctx040Colon = {
  get(name) {
    if (name === "webServer") return ws030;
    if (name === "connection") return { createPeer(opts) { colonPeerCount += 1; return { id: `colon-${colonPeerCount}`, principal: opts.principal, dispose() {} }; } };
    if (name === "connection:authentication") {
      return {
        register(provider) {
          colonProviders.push(provider);
          return () => {
            const idx = colonProviders.indexOf(provider);
            if (idx !== -1) colonProviders.splice(idx, 1);
          };
        }
      };
    }
    return void 0;
  },
  inject(deps, cb) {
    if (deps.includes("connection") && deps.includes("connection:authentication")) cb(ctx040Colon);
  },
  effect(fn) {
    const off = fn();
    if (typeof off === "function") colonDisposers.push(off);
    return () => { if (typeof off === "function") off(); };
  }
};
const colonPort1 = await freePort();
plugin.apply(ctx040Colon, { password: "s3cret", mobile: { enabled: true, host: "127.0.0.1", port: colonPort1 } });
assert.equal(colonProviders.length, 1, "纯 0.4.0 connection:authentication 键应注册 1 个 provider");
for (const off of colonDisposers.splice(0)) off();
assert.equal(colonProviders.length, 0, "dispose 后应卸载 provider");
const colonPort2 = await freePort();
plugin.apply(ctx040Colon, { password: "s3cret", mobile: { enabled: true, host: "127.0.0.1", port: colonPort2 } });
assert.equal(colonProviders.length, 1, "dispose 后二次热重载应可重新注册 provider");
for (const off of colonDisposers.splice(0)) off();

stubUpstream030.closeAllConnections?.();
await new Promise((resolve) => stubUpstream030.close(resolve));

for (const off of disposers) off();

console.log("dsh-web-auth route checks: OK");
