/**
 * Route-level smoke tests: register the /web-tools/api routes on a mock
 * webServer + deps, then exercise the endpoints exactly as the browser card
 * would. Uses node:test + assert — a failed assertion FAILS the run.
 *
 * Run: node --experimental-strip-types --test test/routes.smoke.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { registerRoutes, API_PREFIX } from "../src/host/routes.ts";
import { SpecializedSourceRegistry } from "../src/host/sources/registry.ts";

/** Minimal mock webServer that captures the registered handler. */
function mockServer() {
  let handler;
  const server = {
    register: (route) => {
      handler = route.handler;
      return () => {};
    },
  };
  return { server, getHandler: () => handler };
}

/** Build a fake req/res pair for one POST. */
function fakeReqRes(method, url, body, host = "127.0.0.1:3080", extraHeaders = {}) {
  const req = {
    url,
    method,
    headers: { host, ...extraHeaders },
    async *[Symbol.asyncIterator]() {
      yield JSON.stringify(body ?? {});
    },
  };
  const res = { statusCode: 0, headers: {}, body: "", writeHead(s, h) { this.statusCode = s; this.headers = h; }, end(b) { this.body = String(b ?? ""); } };
  return { req, res };
}

const deps = {
  readConfig: () => ({
    enabled: true,
    defaultProvider: "tavily",
    providerAttemptTimeoutMs: 10000,
    fallbackOrder: ["exa"],
    providerBaseUrls: { searxng: "http://127.0.0.1:8080" },
    providerEnabled: {},
  }),
  writeConfig: async () => {},
  readCredential: async (ref) => {
    if (ref === "WEB_TOOLS_TAVILY") return { configured: true, writable: true, value: "tvly-dev-key-one-1234,tvly-dev-key-two-5678" };
    if (ref === "WEB_TOOLS_EXA") return { configured: true, writable: true, value: "exa-key-0001" };
    return { configured: false, writable: true };
  },
  writeCredential: async () => {},
  testProviderSearch: async (provider, query) => ({ ok: true, provider, query, latencyMs: 100, resultCount: 3 }),
  testFullSearch: async (query, provider) => ({ ok: true, backend: provider ?? "tavily", latencyMs: 200, resultCount: 3, attempts: [{ provider: "tavily", outcome: "success", latencyMs: 200 }] }),
  describeQuotas: async () => ({ tavily: { supported: true, authoritative: true, unit: "credits", remaining: 950, limit: 1000, source: "api", fetchedAt: Date.now() } }),
  nativeRuntime: {
    verifyAuthenticationForOperation: async () => true,
    status: async () => ({ runtimeAvailable: true, runtimeState: "ready", authenticated: true }),
  },
  sourceRegistry: new SpecializedSourceRegistry(),
  searchMode: (() => {
    let mode = "auto";
    return {
      view: (sessionId) => ({ mode, available: true }),
      set: (sessionId, next) => { mode = next; return { mode, available: true }; },
    };
  })(),
};

const { server, getHandler } = mockServer();
registerRoutes({ webServer: server, webRuntime: { trustedHosts: [] }, get: () => undefined }, deps);
const handler = getHandler();

async function call(method, payload, opts = {}) {
  const { req, res } = fakeReqRes("POST", `${API_PREFIX}/${method}`, payload, opts.host, opts.headers);
  await handler(req, res);
  return { status: res.statusCode, body: JSON.parse(res.body || "{}") };
}

test("platform/login rejects missing Host prerequisites instead of returning pending", async () => {
  for (const reason of ["browser-missing", "display-missing"]) {
    const { server, getHandler } = mockServer();
    let started = false;
    registerRoutes({ webServer: server, get: () => undefined }, { ...deps, nativeRuntime: {
      status: async () => ({ runtimeAvailable: reason !== "browser-missing", loginUnavailableReason: reason }),
      login: async () => { started = true; },
    } });
    const { req, res } = fakeReqRes("POST", `${API_PREFIX}/platform/login`, { platform: "x" });
    await getHandler()(req, res);
    assert.equal(res.statusCode, 409);
    assert.equal(JSON.parse(res.body).error.code, reason);
    assert.equal(started, false);
  }
});

test("remote login routes preserve the platform/session pair and prohibit caching", async () => {
  const { server, getHandler } = mockServer();
  const id = "00000000-0000-4000-8000-000000000001";
  const calls = [];
  registerRoutes({ webServer: server, get: () => undefined }, { ...deps, nativeRuntime: {
    startRemoteLogin: async (...args) => { calls.push(args); return { id, state: "starting" }; },
    remoteLoginFrame: async (...args) => { calls.push(args); return { id, state: "pending", image: "data:image/jpeg;base64,dGVzdA==" }; },
    remoteLoginInput: async (...args) => { calls.push(args); },
    closeRemoteLogin: async (...args) => { calls.push(args); },
  } });
  for (const action of ["start", "frame", "input", "close"]) {
    const { req, res } = fakeReqRes("POST", `${API_PREFIX}/remote-login/${action}`, { platform: "x", id, input: { type: "key", key: "Enter" } });
    await getHandler()(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
  }
  assert.deepEqual(calls, [["x"], ["x", id], ["x", id, { type: "key", key: "Enter" }], ["x", id]]);
  for (const body of [{ platform: "other", id }, { platform: "x", id: "bad" }]) {
    const { req, res } = fakeReqRes("POST", `${API_PREFIX}/remote-login/input`, body);
    await getHandler()(req, res);
    assert.equal(JSON.parse(res.body).ok, false);
    assert.equal(calls.length, 4);
  }
});

test("config/get returns providers with real pool size and no fake health", async () => {
  const { status, body } = await call("config/get");
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  const cfg = body.value;
  assert.equal(cfg.defaultProvider, "tavily");
  assert.equal(cfg.providerAttemptTimeoutMs, 10000);
  const tavily = cfg.providers.find((p) => p.name === "tavily");
  assert.ok(tavily);
  assert.equal(tavily.poolSize, 2);
  // pool health/uses are runtime Router state — config/get must NOT expose it
  assert.equal("pool" in tavily, false);
});

test("config/get exposes per-key masked hints with stable ids (no secrets)", async () => {
  const { status, body } = await call("config/get");
  assert.equal(status, 200);
  const tavily = body.value.providers.find((p) => p.name === "tavily");
  assert.ok(Array.isArray(tavily.keys), "keys array present");
  assert.equal(tavily.keys.length, 2);
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes("tvly-dev-key-one-1234") && !raw.includes("tvly-dev-key-two-5678"), "full keys leaked in keys[]");
  for (const k of tavily.keys) {
    assert.equal(typeof k.id, "string");
    assert.equal(k.id.length, 8, "key id is an 8-char opaque hash");
    assert.ok(k.hint.includes("…"), "hint is masked");
    assert.equal(typeof k.healthy, "boolean");
  }
  assert.notEqual(tavily.keys[0].id, tavily.keys[1].id, "distinct keys get distinct ids");
});

test("credentials/describe never leaks credential values", async () => {
  const { status, body } = await call("credentials/describe");
  assert.equal(status, 200);
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes("tvly-dev-key-one-1234") && !raw.includes("tvly"), "credential values leaked");
  const tavily = body.value.credentials["WEB_TOOLS_TAVILY"];
  assert.equal(tavily.configured, true);
  assert.equal(tavily.writable, true);
});

test("quota/describe returns the authoritative snapshot", async () => {
  const { status, body } = await call("quota/describe");
  assert.equal(status, 200);
  assert.equal(body.value.quotas.tavily.remaining, 950);
  assert.equal(body.value.quotas.tavily.authoritative, true);
});

test("platform/status automatically verifies persisted sessions before responding", async () => {
  const localRegistry = new SpecializedSourceRegistry();
  let verified = false;
  const statusOf = (id, name) => ({
    id,
    name,
    enabled: true,
    runtimeAvailable: true,
    runtimeState: verified ? "ready" : "stopped",
    authenticated: verified,
    sessionEstablished: true,
  });

  localRegistry.registerSource({
    id: "xiaohongshu",
    name: "小红书",
    status: async () => statusOf("xiaohongshu", "小红书"),
    search: async () => ({ items: [] }),
    fetch: async () => ({}),
  });
  localRegistry.registerSource({
    id: "x",
    name: "Twitter / X",
    status: async () => statusOf("x", "Twitter / X"),
    search: async () => ({ items: [] }),
    fetch: async () => ({}),
  });

  const verifyCalls = [];
  const platformDeps = {
    ...deps,
    sourceRegistry: localRegistry,
    nativeRuntime: {
      verifyAuthenticationForOperation: async (platform, _signal, mode) => {
        verifyCalls.push({ platform, mode });
        verified = true;
        return true;
      },
    },
  };
  const { server: s, getHandler: g } = mockServer();
  registerRoutes({ webServer: s, webRuntime: { trustedHosts: [] }, get: () => undefined }, platformDeps);

  const { req, res } = fakeReqRes("POST", `${API_PREFIX}/platform/status`, {});
  await g()(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.deepEqual(verifyCalls.sort((a, b) => a.platform.localeCompare(b.platform)), [
    { platform: "x", mode: "interactive" },
    { platform: "xiaohongshu", mode: "interactive" },
  ]);
  assert.equal(body.value.platforms.x.authenticated, true);
  assert.equal(body.value.platforms.xiaohongshu.authenticated, true);
});

test("test/search reports backend and attempts", async () => {
  const { status, body } = await call("test/search", { query: "DeepSeek Harness" });
  assert.equal(status, 200);
  assert.equal(body.value.ok, true);
  assert.equal(body.value.backend, "tavily");
  assert.ok(Array.isArray(body.value.attempts) && body.value.attempts.length > 0);
});

test("config/save persists BEFORE returning saved:true", async () => {
  let persisted = false;
  const saveDeps = {
    ...deps,
    writeConfig: async () => {
      await new Promise((r) => setTimeout(r, 5)); // simulate async persistence
      persisted = true;
    },
  };
  const { server: s2, getHandler: g2 } = mockServer();
  registerRoutes({ webServer: s2, webRuntime: { trustedHosts: [] }, get: () => undefined }, saveDeps);
  const h2 = g2();
  const { req, res } = fakeReqRes("POST", `${API_PREFIX}/config/save`, { defaultProvider: "exa" });
  await h2(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(persisted, true, "config/save returned success before persistence finished");
});

// ---- security: configuration plane is loopback + same-origin only ----------

test("non-loopback host is rejected (403) — trustedHosts is NOT auth", async () => {
  const { status } = await call("config/get", {}, { host: "192.168.1.50:3080" });
  assert.equal(status, 403);
});

test("cross-site browser request is rejected (403)", async () => {
  const { status } = await call("config/save", { defaultProvider: "exa" }, { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(status, 403);
});

test("credentials/set on a LAN host is rejected (403)", async () => {
  const { status } = await call("credentials/set", { provider: "tavily", value: "SECRET" }, { host: "tailnet-name:3080" });
  assert.equal(status, 403);
});

// ---- multi-key pool management (add-key / remove-key) -----------------------

test("credentials/add-key appends one key and persists the joined string", async () => {
  let written;
  const addDeps = {
    ...deps,
    writeCredential: async (ref, value) => { written = value; },
  };
  const { server: s, getHandler: g } = mockServer();
  registerRoutes({ webServer: s, webRuntime: { trustedHosts: [] }, get: () => undefined }, addDeps);
  const h = g();
  const { req, res } = fakeReqRes("POST", `${API_PREFIX}/credentials/add-key`, { provider: "tavily", value: "tvly-dev-key-three-9999" });
  await h(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.value.poolSize, 3);
  assert.equal(written, "tvly-dev-key-one-1234,tvly-dev-key-two-5678,tvly-dev-key-three-9999", "storage stays a comma-joined string");
});

test("credentials/add-key rejects duplicates", async () => {
  const { status, body } = await call("credentials/add-key", { provider: "tavily", value: "tvly-dev-key-one-1234" });
  assert.equal(status, 500);
  assert.equal(body.ok, false);
});

test("credentials/remove-key removes by opaque id, not by value", async () => {
  let written;
  const rmDeps = {
    ...deps,
    writeCredential: async (ref, value) => { written = value; },
  };
  const { server: s, getHandler: g } = mockServer();
  registerRoutes({ webServer: s, webRuntime: { trustedHosts: [] }, get: () => undefined }, rmDeps);
  const h = g();

  // discover the id for the second key via config/get (ids are per-key stable)
  const cfgReq = fakeReqRes("POST", `${API_PREFIX}/config/get`, {});
  await h(cfgReq.req, cfgReq.res);
  const cfg = JSON.parse(cfgReq.res.body).value;
  const tavily = cfg.providers.find((p) => p.name === "tavily");
  const k2id = tavily.keys.find((k) => k.hint.endsWith("5678"))?.id ?? tavily.keys[1].id;

  const { req, res } = fakeReqRes("POST", `${API_PREFIX}/credentials/remove-key`, { provider: "tavily", keyId: k2id });
  await h(req, res);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.value.poolSize, 1);
  assert.equal(written, "tvly-dev-key-one-1234", "remaining key re-joined without the removed one");
});

test("credentials/remove-key with an unknown id fails cleanly", async () => {
  const { status, body } = await call("credentials/remove-key", { provider: "tavily", keyId: "deadbeef" });
  assert.equal(status, 500);
  assert.equal(body.ok, false);
});

test("removing the LAST key writes an empty value (routes hand empty to the writer; the host turns it into unset)", async () => {
  // Live credential store: readCredential reflects prior removals, like the
  // real host (a static mock would re-read the original two-key pool every time).
  let store = "tvly-dev-key-one-1234,tvly-dev-key-two-5678";
  let written;
  const rmDeps = {
    ...deps,
    readCredential: async (ref) => ({ configured: store.length > 0, writable: true, value: store }),
    writeCredential: async (ref, value) => { written = { ref, value }; store = value; },
  };
  const { server: s, getHandler: g } = mockServer();
  registerRoutes({ webServer: s, webRuntime: { trustedHosts: [] }, get: () => undefined }, rmDeps);
  const h = g();

  // Discover both key ids via config/get.
  const cfgReq = fakeReqRes("POST", `${API_PREFIX}/config/get`, {});
  await h(cfgReq.req, cfgReq.res);
  const cfg = JSON.parse(cfgReq.res.body).value;
  const tavily = cfg.providers.find((p) => p.name === "tavily");
  const ids = tavily.keys.map((k) => k.id);

  for (const keyId of ids) {
    const { req, res } = fakeReqRes("POST", `${API_PREFIX}/credentials/remove-key`, { provider: "tavily", keyId });
    await h(req, res);
    assert.equal(JSON.parse(res.body).ok, true);
  }
  assert.ok(written, "writer called on last removal");
  assert.equal(written.value, "", "last key removal hands an empty value (host unsets)");
  assert.equal(written.ref, "WEB_TOOLS_TAVILY");
});

test("search-mode/get returns the mode + availability and validation rejects a bad session", async () => {
  const { status, body } = await call("search-mode/get", { sessionId: "sess-1" });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.value, { mode: "auto", available: true });

  const missing = await call("search-mode/get", {});
  assert.equal(missing.status, 500);
  assert.equal(missing.body.ok, false);
});

test("search-mode/set toggles and persists, rejecting invalid modes", async () => {
  const on = await call("search-mode/set", { sessionId: "sess-2", mode: "required" });
  assert.equal(on.status, 200);
  assert.equal(on.body.value.mode, "required");
  // The same runtime reflects the new mode on read-back.
  const again = await call("search-mode/get", { sessionId: "sess-2" });
  assert.equal(again.body.value.mode, "required");

  const invalid = await call("search-mode/set", { sessionId: "sess-2", mode: "banana" });
  assert.equal(invalid.status, 500);
  assert.equal(invalid.body.ok, false);
});

test("fusion settings persist valid values and reject invalid patches without writes", async (t) => {
  const writes = [];
  t.mock.method(deps, "writeConfig", async (patch) => { writes.push(patch); });
  const patch = { searchAccessMode: "free-only", cacheTtlSeconds: 0, cacheMaxEntries: 1, publicPlatformLanguage: "en", providerOptions: { searxng: { instances: ["https://search.example.com/"] } } };
  const valid = await call("config/save", patch);
  assert.equal(valid.body.ok, true);
  assert.deepEqual(writes[0], { ...patch, providerOptions: { searxng: { instances: ["https://search.example.com"] } } });
  for (const invalid of [{ searchAccessMode: ["free-only"] }, { searchAccessMode: "free" }, { cacheTtlSeconds: -1 }, { cacheTtlSeconds: 301 }, { cacheMaxEntries: 0 }, { publicPlatformLanguage: "invalid" }, { providerOptions: [] }, { providerOptions: { searxng: { instances: ["file:///tmp"] } } }]) {
    assert.equal((await call("config/save", invalid)).body.ok, false);
  }
  assert.equal(writes.length, 1);
});

test("gateway identities protect shared settings and authorize only owned session controls", async () => {
  const { server, getHandler } = mockServer();
  const user = { source: "deployment", id: "2", username: "reader", role: "user" };
  const services = new Map();
  const writes = [];
  const sessionCalls = [];
  registerRoutes({ webServer: server, get: (name) => services.get(name) }, {
    ...deps,
    writeConfig: async (value) => { writes.push(value); },
    writeCredential: async (ref, value) => { writes.push({ ref, value }); },
    searchMode: {
      view: (id) => { sessionCalls.push(id); return { mode: "auto", available: true }; },
      set: (id, mode) => { sessionCalls.push(id); return { mode, available: true }; },
    },
  });
  const invoke = async (method, payload = {}, extraHeaders = {}) => {
    const { req, res } = fakeReqRes("POST", `${API_PREFIX}/${method}`, payload, "127.0.0.1:3080", {
      origin: "http://127.0.0.1:3080", ...extraHeaders,
    });
    await getHandler()(req, res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };

  // The deployment may publish these services after this plugin mounts.
  services.set("requestPrincipal", { authenticate: () => user });
  for (const endpoint of ["config/get", "config/save", "credentials/set", "credentials/add-key", "credentials/remove-key", "credentials/describe", "test/provider", "test/search", "quota/describe", "version/check", "provider-options/set", "provider-options/reset", "provider-options/batch", "routing/set", "platform/status", "platform/login", "platform/stop", "platform/reset", "remote-login/start", "remote-login/frame", "remote-login/input", "remote-login/close"]) {
    assert.equal((await invoke(endpoint, { provider: "tavily", value: "unused", defaultProvider: "bing" })).status, 403, endpoint);
  }
  assert.deepEqual(writes, []);
  assert.equal((await invoke("search-mode/get", { sessionId: "owned" })).status, 403);
  services.set("principalAccess", {
    resolve: async (principal, subjects) => {
      assert.equal(principal, user);
      return { readableSessionIds: new Set(subjects.sessionIds.filter((id) => id === "owned")) };
    },
  });
  for (const method of ["search-mode/get", "search-mode/set"]) {
    assert.equal((await invoke(method, { sessionId: "other", mode: "required" })).status, 403);
    for (const sessionId of [undefined, [], {}, ""]) {
      assert.equal((await invoke(method, { sessionId, mode: "required" })).status, 403);
    }
    assert.equal((await invoke(method, { sessionId: "owned", mode: "required" })).status, 200);
  }
  assert.deepEqual(sessionCalls, ["owned", "owned"]);

  services.set("requestPrincipal", { authenticate: () => undefined });
  assert.equal((await invoke("config/get", {}, { "x-dsh-principal": "forged-admin" })).status, 401);
  services.set("requestPrincipal", { authenticate: () => { throw new Error("invalid signature"); } });
  assert.equal((await invoke("config/get")).status, 403);
  services.delete("requestPrincipal");
  assert.equal((await invoke("config/get")).status, 403);

  services.set("requestPrincipal", { authenticate: async () => ({ ...user, role: "admin" }) });
  assert.equal((await invoke("config/save", { defaultProvider: "bing" })).status, 200);
  assert.deepEqual(writes, [{ defaultProvider: "bing" }]);
  assert.equal((await invoke("config/get")).status, 200);
  assert.equal((await invoke("config/get", {}, { "sec-fetch-site": "cross-site" })).status, 403);

  services.set("requestPrincipal", { authenticate: () => user });
  services.set("principalAccess", { resolve: async () => { throw new Error("authorization unavailable"); } });
  assert.equal((await invoke("search-mode/set", { sessionId: "owned", mode: "required" })).status, 403);
  assert.deepEqual(sessionCalls, ["owned", "owned"]);
});

test("social-posts/recent returns formatted recent social posts", async () => {
  const customDeps = {
    ...deps,
    getRecentSocialSearches: () => [
      {
        query: "西湖咖啡",
        time: 1731300000000,
        items: [
          {
            url: "https://www.xiaohongshu.com/discovery/item/note1",
            title: "西湖小院",
            platform: "xiaohongshu",
            author: { handle: "momo" },
            likes: 1200,
            collects: 200,
            coverImage: "https://sns-img.xhscdn.com/c1.jpg",
            snippet: "正文摘要",
            publishedAt: "2026-11-10",
          },
          {
            url: "https://example.com/general",
            title: "普通网页",
            platform: "general",
            snippet: "普通网页内容",
          },
        ],
      },
    ],
  };
  const { server, getHandler } = mockServer();
  registerRoutes({ webServer: server, get: () => undefined }, customDeps);
  const h = getHandler();
  const { req, res } = fakeReqRes("POST", `${API_PREFIX}/social-posts/recent`, {});
  await h(req, res);
  assert.equal(res.statusCode, 200);
  const json = JSON.parse(res.body);
  assert.equal(json.ok, true);
  assert.equal(json.value.recent.length, 1);
  assert.equal(json.value.recent[0].posts.length, 1, "filters out general web items");
  assert.equal(json.value.recent[0].posts[0].platform.label, "小红书");
  assert.equal(json.value.recent[0].posts[0].author, "momo");
  assert.equal(json.value.recent[0].posts[0].likes, 1200);
});

test("image-proxy validates domain and returns 400/403 appropriately", async () => {
  const { server, getHandler } = mockServer();
  let principal;
  registerRoutes({ webServer: server, get: (name) => name === "requestPrincipal" ? { authenticate: () => principal } : undefined }, deps);
  const h = getHandler();

  const r0 = fakeReqRes("GET", `${API_PREFIX}/image-proxy`);
  await h(r0.req, r0.res);
  assert.equal(r0.res.statusCode, 401);
  principal = { role: "user" };
  const denied = fakeReqRes("GET", `${API_PREFIX}/image-proxy`);
  await h(denied.req, denied.res);
  assert.equal(denied.res.statusCode, 403);
  principal = { role: "admin" };

  // 1. Missing URL
  const r1 = fakeReqRes("GET", `${API_PREFIX}/image-proxy`);
  await h(r1.req, r1.res);
  assert.equal(r1.res.statusCode, 400);

  // 2. Disallowed domain
  const r2 = fakeReqRes("GET", `${API_PREFIX}/image-proxy?url=https://evil.com/pic.jpg`);
  await h(r2.req, r2.res);
  assert.equal(r2.res.statusCode, 403);
});
