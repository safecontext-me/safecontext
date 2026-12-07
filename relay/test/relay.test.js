// Run with `npm test` (Miniflare via @cloudflare/vitest-pool-workers). Nothing is deployed.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OFFLINE_MESSAGE, REFRESH_GRACE_S, REVOKED_DEVICE, callbackAllowed, cleanName, hostAllowed, route, s256 }
  from "../src/relay.js";
import { APPS, EVENTS, OUTCOMES, dataPoint, linkToken, sizeBucket, toolAllowed } from "../src/stats.js";

const ORIGIN = "https://relay.safecontext.me";
const REDIRECT = "https://grok.com/connectors/oauth/callback";
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

function rand() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// A stand-in for the SafeContext app: connects, answers MCP requests, approves sign-ins.
async function connectMac(link, secret = rand(), { answer = true } = {}) {
  const res = await SELF.fetch(`${ORIGIN}/g/${link}/connect`, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${secret}` },
  });
  if (res.status !== 101) return { status: res.status };
  const ws = res.webSocket;
  ws.accept();
  const inbox = [];
  const waiters = [];
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(e.data);
    if (msg.t === "http" && answer) {
      const req = JSON.parse(msg.body);
      const result = req.method === "tools/call"
        ? { content: [{ type: "text", text: `ran ${req.params.name}` }], isError: false }
        : { ok: true };
      ws.send(JSON.stringify({ t: "http_result", id: msg.id, status: 200, headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) }));
    }
    inbox.push(msg);
    for (const w of waiters.splice(0)) w();
  });
  const next = async (t) => {
    for (let i = 0; i < 100; i++) {
      const m = inbox.find((x) => x.t === t);
      if (m) { inbox.splice(inbox.indexOf(m), 1); return m; }
      await new Promise((r) => { waiters.push(r); setTimeout(r, 50); });
    }
    throw new Error(`mac never got ${t}`);
  };
  // The newest frame of type t (waiting for one), dropping the older ones of that type.
  const last = async (t) => {
    await next(t).then((m) => inbox.unshift(m));
    await new Promise((r) => setTimeout(r, 50));
    const all = inbox.filter((x) => x.t === t);
    for (const m of all) inbox.splice(inbox.indexOf(m), 1);
    return all[all.length - 1];
  };
  const drop = (t) => { for (const m of inbox.filter((x) => x.t === t)) inbox.splice(inbox.indexOf(m), 1); };
  return { status: 101, ws, inbox, next, last, drop, secret, send: (m) => ws.send(JSON.stringify(m)) };
}

async function signIn(link, mac, { name = "Grok", redirect: REDIRECT_ = REDIRECT, clientId = null } = {}) {
  const REDIRECT = REDIRECT_;
  let client_id = clientId;
  if (!client_id) {
    const reg = await SELF.fetch(`${ORIGIN}/g/${link}/register`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    ({ client_id } = await reg.json());
  }
  const verifier = rand() + rand();
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, state: "xyz",
    code_challenge: await s256(verifier), code_challenge_method: "S256", resource: `${ORIGIN}/g/${link}/mcp` });
  const page = await SELF.fetch(`${ORIGIN}/g/${link}/authorize?${q}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  const ask = await mac.next("approve");
  expect(html).toContain(ask.code);  // the browser and the Mac show the same number
  mac.lastAsk = ask;
  mac.lastHtml = html;
  const reqId = html.match(/wait\?req=([A-Za-z0-9_-]+)/)[1];
  let w = await (await SELF.fetch(`${ORIGIN}/g/${link}/authorize/wait?req=${reqId}`)).json();
  expect(w.status).toBe("pending");
  mac.send({ t: "approve_result", id: ask.id, ok: true });
  for (let i = 0; i < 20 && w.status === "pending"; i++) {
    await new Promise((r) => setTimeout(r, 20));
    w = await (await SELF.fetch(`${ORIGIN}/g/${link}/authorize/wait?req=${reqId}`)).json();
  }
  expect(w.status).toBe("approved");
  const back = new URL(w.redirect);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("xyz");
  const tok = await SELF.fetch(`${ORIGIN}/g/${link}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), client_id,
      redirect_uri: REDIRECT, code_verifier: verifier }),
  });
  expect(tok.status).toBe(200);
  const body = await tok.json();
  return { ...body, client_id, verifier, code: back.searchParams.get("code") };
}

const call = (link, token, msg, extra = {}) => SELF.fetch(`${ORIGIN}/g/${link}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
    ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra },
  body: typeof msg === "string" ? msg : JSON.stringify(msg),
});
const toolCall = (name, args = {}, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

const refresh = async (link, token, clientId) => (await SELF.fetch(`${ORIGIN}/g/${link}/token`, { method: "POST",
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, ...(clientId ? { client_id: clientId } : {}) }) })).json();

const linkStub = (link) => env.LINKS.get(env.LINKS.idFromName(link));
const storageOf = (link) => runInDurableObject(linkStub(link), async (_, state) => new Map(await state.storage.list()));

// Moves every stored time `seconds` into the past, as if that much time had passed.
async function age(link, seconds) {
  await runInDurableObject(linkStub(link), async (_, state) => {
    const out = {};
    for (const [k, v] of await state.storage.list()) {
      if (!v || typeof v !== "object") continue;
      const n = { ...v };
      const ms = k.startsWith("code:") || k.startsWith("ap:");
      if (typeof n.exp === "number") n.exp -= ms ? seconds * 1000 : seconds;
      if (typeof n.used === "number") n.used -= seconds;
      if (typeof n.created === "number") n.created -= seconds;
      if (typeof n.created_ms === "number") n.created_ms -= seconds * 1000;
      if (typeof n.last_used_ms === "number") n.last_used_ms -= seconds * 1000;
      out[k] = n;
    }
    if (Object.keys(out).length) await state.storage.put(out);
  });
}

describe("routing", () => {
  it("knows only link paths", async () => {
    expect((await SELF.fetch(`${ORIGIN}/`)).status).toBe(200);
    expect((await SELF.fetch(`${ORIGIN}/nope`)).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/g/short/mcp`)).status).toBe(404);
    const l = rand();
    expect(route(`/.well-known/oauth-protected-resource/g/${l}/mcp`)).toEqual({ link: l, sub: "wk:resource" });
    expect(route(`/g/${l}/mcp/.well-known/oauth-protected-resource`)).toEqual({ link: l, sub: "wk:resource" });
    expect(route(`/.well-known/oauth-authorization-server/g/${l}`)).toEqual({ link: l, sub: "wk:as" });
  });

  it("serves OAuth metadata", async () => {
    const l = rand();
    const pr = await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/g/${l}/mcp`)).json();
    expect(pr.resource).toBe(`${ORIGIN}/g/${l}/mcp`);
    expect(pr.authorization_servers).toEqual([`${ORIGIN}/g/${l}`]);
    const as = await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server/g/${l}`)).json();
    expect(as.issuer).toBe(`${ORIGIN}/g/${l}`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.registration_endpoint).toBe(`${ORIGIN}/g/${l}/register`);
  });
});

describe("the Mac's socket", () => {
  it("first secret owns the link; others are refused", async () => {
    const l = rand();
    const mac = await connectMac(l);
    expect(mac.status).toBe(101);
    expect((await mac.next("hello")).grants).toBe(0);
    expect((await connectMac(l, rand())).status).toBe(401);
    expect((await connectMac(l, "short")).status).toBe(401);
    expect((await connectMac(l, mac.secret)).status).toBe(101);  // the same Mac reconnecting
  });

  it("needs a WebSocket upgrade", async () => {
    expect((await SELF.fetch(`${ORIGIN}/g/${rand()}/connect`)).status).toBe(426);
  });
});

describe("OAuth", () => {
  it("challenges unauthenticated MCP requests", async () => {
    const l = rand();
    const res = await call(l, null, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/g/${l}/mcp"`);
    expect((await call(l, "made-up", toolCall("search"))).headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("signs an app in after Approve on the Mac, then forwards requests", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    expect(t.token_type).toBe("Bearer");
    expect((await mac.next("grants")).n).toBe(1);
    const res = await call(l, t.access_token, toolCall("search", { query: "dinner" }));
    expect(res.status).toBe(200);
    expect((await res.json()).result.content[0].text).toBe("ran search");
    const fwd = await mac.next("http");
    expect(fwd.headers["mcp-protocol-version"]).toBeUndefined();
    expect(fwd.headers.authorization).toBeUndefined();  // the app's token never reaches the Mac
  });

  it("codes work once and need the right verifier", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    const again = await SELF.fetch(`${ORIGIN}/g/${l}/token`, {
      method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: t.code,
        client_id: t.client_id, code_verifier: t.verifier }),
    });
    expect((await again.json()).error).toBe("invalid_grant");
  });

  it("rotates refresh tokens, with a short grace window for the old pair", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    const r1 = await refresh(l, t.refresh_token, t.client_id);
    expect(r1.access_token).toBeTruthy();
    expect(r1.refresh_token).not.toBe(t.refresh_token);
    // In the grace window the old access token still works and the old refresh token can be used again.
    expect((await call(l, t.access_token, toolCall("search", { query: "x" }))).status).toBe(200);
    const again = await refresh(l, t.refresh_token, t.client_id);
    expect(again.access_token).toBeTruthy();
    // After it, both are gone; the new pairs keep working.
    await age(l, REFRESH_GRACE_S + 1);
    expect((await call(l, t.access_token, toolCall("search", { query: "x" }))).status).toBe(401);
    expect((await refresh(l, t.refresh_token, t.client_id)).error).toBe("invalid_grant");
    expect((await call(l, r1.access_token, toolCall("search", { query: "x" }))).status).toBe(200);
    expect((await call(l, again.access_token, toolCall("search", { query: "x" }))).status).toBe(200);
    expect((await refresh(l, r1.refresh_token, t.client_id)).access_token).toBeTruthy();
  });

  it("survives two refreshes with the same token at once", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    const [a, b] = await Promise.all([refresh(l, t.refresh_token, t.client_id), refresh(l, t.refresh_token, t.client_id)]);
    expect(a.access_token).toBeTruthy();
    expect(b.access_token).toBeTruthy();
    expect((await call(l, a.access_token, toolCall("search", { query: "x" }))).status).toBe(200);
    expect((await call(l, b.access_token, toolCall("search", { query: "x" }))).status).toBe(200);
  });

  it("refreshes without client_id, with HTTP Basic client auth, and with a trailing-slash resource", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    const r1 = await refresh(l, t.refresh_token, null);
    expect(r1.access_token).toBeTruthy();
    const r2 = await (await SELF.fetch(`${ORIGIN}/g/${l}/token`, { method: "POST",
      headers: { Authorization: `Basic ${btoa(`${t.client_id}:`)}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: r1.refresh_token,
        resource: `${ORIGIN}/g/${l}/mcp/` }) })).json();
    expect(r2.access_token).toBeTruthy();
    // A different client still can't use someone else's refresh token.
    expect((await refresh(l, r2.refresh_token, "grok")).error).toBe("invalid_grant");
    const res = await SELF.fetch(`${ORIGIN}/g/${l}/token`, { method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: r2.refresh_token, client_id: "c_nope" }) });
    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("denied approval goes back to the app as access_denied", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const verifier = rand() + rand();
    const q = new URLSearchParams({ response_type: "code", client_id: "grok", redirect_uri: REDIRECT, state: "s",
      code_challenge: await s256(verifier), code_challenge_method: "S256" });
    const html = await (await SELF.fetch(`${ORIGIN}/g/${l}/authorize?${q}`)).text();
    const ask = await mac.next("approve");
    mac.send({ t: "approve_result", id: ask.id, ok: false });
    const reqId = html.match(/wait\?req=([A-Za-z0-9_-]+)/)[1];
    let w;
    for (let i = 0; i < 20; i++) {
      w = await (await SELF.fetch(`${ORIGIN}/g/${l}/authorize/wait?req=${reqId}`)).json();
      if (w.status !== "pending") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(new URL(w.redirect).searchParams.get("error")).toBe("access_denied");
  });

  it("signs Claude in with its documented callback and names it on the page and the Mac", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac, { name: "Claude", redirect: CLAUDE_REDIRECT });
    expect(t.access_token).toBeTruthy();
    expect(mac.lastAsk.client).toBe("Claude");
    expect(mac.lastHtml).toContain("Approved. Returning to Claude…");
    expect(mac.lastHtml).not.toContain("Grok");
  });

  it("falls back to a neutral name when the app gives none", async () => {
    const l = rand();
    const mac = await connectMac(l);
    await signIn(l, mac, { name: null, redirect: CLAUDE_REDIRECT });
    expect(mac.lastAsk.client).toBe("");
    expect(mac.lastHtml).toContain("Returning to your AI app…");
  });

  it("cleans and shortens registered names before showing them", async () => {
    const l = rand();
    const mac = await connectMac(l);
    await signIn(l, mac, { name: "Evil\u202e</script><b>\n" + "x".repeat(80), redirect: CLAUDE_REDIRECT });
    expect(mac.lastAsk.client).toBe("Evil</script><b> " + "x".repeat(23));
    expect(mac.lastHtml).not.toContain("</script><b>");
    expect(cleanName("  Claude\u200b  Desktop\u0000 ")).toBe("Claude Desktop");
    expect(cleanName(42)).toBe("");
  });

  it("keeps the static client grok working and adds safecontext", async () => {
    for (const clientId of ["grok", "safecontext"]) {
      const l = rand();
      const mac = await connectMac(l);
      const t = await signIn(l, mac, { clientId, redirect: clientId === "grok" ? REDIRECT : CLAUDE_REDIRECT });
      expect((await call(l, t.access_token, toolCall("search", { query: "x" }))).status).toBe(200);
      expect(mac.lastAsk.client).toBe(clientId === "grok" ? "Grok" : "");
      const r = await (await SELF.fetch(`${ORIGIN}/g/${l}/token`, { method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId }) })).json();
      expect(r.access_token).toBeTruthy();
    }
  });

  it("matches callback hosts exactly; wildcards only where listed", () => {
    const list = "grok.com,*.grok.com,x.ai,*.x.ai,claude.ai";
    const ok = (uri) => hostAllowed(new URL(uri), list);
    for (const uri of [CLAUDE_REDIRECT, REDIRECT, "https://x.ai/cb", "https://auth.x.ai/cb", "https://CLAUDE.AI/cb"]) {
      expect(ok(uri), uri).toBe(true);
    }
    for (const uri of ["https://claude.ai.evil.com/cb", "https://evilclaude.ai/cb", "https://www.claude.ai/cb",
      "https://claude.com/cb", "https://evilx.ai/cb", "https://claude.ai:8443/cb", "https://agent.meta.ai/cb"]) {
      expect(ok(uri), uri).toBe(false);
    }
  });

  it("keeps the allowed callbacks when Grok also sends Cursor ones", async () => {
    const l = rand();
    const sent = ["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback",
      REDIRECT, "http://localhost:8787/callback", "http://127.0.0.1:8787/callback"];
    const reg = await SELF.fetch(`${ORIGIN}/g/${l}/register`, { method: "POST",
      body: JSON.stringify({ client_name: "Grok", redirect_uris: sent, token_endpoint_auth_method: "none" }) });
    expect(reg.status).toBe(201);
    const { client_id, redirect_uris } = await reg.json();
    expect(redirect_uris).toEqual([REDIRECT, "http://localhost:8787/callback", "http://127.0.0.1:8787/callback"]);
    // A dropped callback can't be used to sign in.
    for (const redirect_uri of ["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback"]) {
      const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri,
        code_challenge: "a".repeat(43), code_challenge_method: "S256" });
      expect((await SELF.fetch(`${ORIGIN}/g/${l}/authorize?${q}`)).status).toBe(400);
    }
    // The kept one signs in end to end.
    const mac = await connectMac(l);
    const t = await signIn(l, mac, { clientId: client_id });
    expect(t.access_token).toBeTruthy();
  });

  it("signs the Grok Mac app in through its localhost callback", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac, { name: "Grok", redirect: "http://localhost:8787/callback" });
    expect(t.access_token).toBeTruthy();
    const t2 = await signIn(l, mac, { name: "Grok", redirect: "http://[::1]:53682/cb" });
    expect(t2.access_token).toBeTruthy();
  });

  it("allows loopback http only, never other http hosts", () => {
    const ok = (uri) => callbackAllowed(uri, "grok.com,claude.ai");
    for (const uri of ["http://localhost:8787/callback", "http://127.0.0.1/cb", "http://[::1]:9/cb"]) {
      expect(ok(uri), uri).toBe(true);
    }
    for (const uri of ["http://localhost.evil.com/cb", "http://127.0.0.1.evil.com/cb", "http://evil.example/cb",
      "http://0.0.0.0:8787/cb", "http://192.168.1.2/cb", "http://user@localhost/cb", "http://localhost/cb#x",
      "ftp://localhost/cb", "cursor://anysphere.cursor-mcp/oauth/callback"]) {
      expect(ok(uri), uri).toBe(false);
    }
  });

  it("names the refused callbacks when none is allowed", async () => {
    const res = await SELF.fetch(`${ORIGIN}/g/${rand()}/register`, { method: "POST",
      body: JSON.stringify({ redirect_uris: ["http://evil.example/cb", "cursor://x/cb\u202e"] }) });
    expect(res.status).toBe(400);
    const { error_description } = await res.json();
    expect(error_description).toContain("Refused: http://evil.example/cb, cursor://x/cb");
    expect(error_description).not.toContain("\u202e");
  });

  it("refuses look-alike, unlisted and plain-http callbacks", async () => {
    for (const uri of ["https://evil.example/cb", "http://grok.com/cb", "https://grok.com.evil.example/cb",
      "https://claude.ai.evil.com/api/mcp/auth_callback", "https://evilclaude.ai/api/mcp/auth_callback",
      "http://claude.ai/api/mcp/auth_callback", "https://sub.claude.ai/api/mcp/auth_callback",
      "https://claude.ai:444/api/mcp/auth_callback", "https://user@claude.ai/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback#frag", "javascript:alert(1)"]) {
      const res = await SELF.fetch(`${ORIGIN}/g/${rand()}/register`, { method: "POST",
        body: JSON.stringify({ redirect_uris: [uri] }) });
      expect(res.status).toBe(400);
    }
    for (const client_id of ["grok", "safecontext"]) {
      for (const redirect_uri of ["https://evil.example/cb", "https://claude.ai.evil.com/cb", "http://claude.ai/cb"]) {
        const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri,
          code_challenge: "a".repeat(43), code_challenge_method: "S256" });
        expect((await SELF.fetch(`${ORIGIN}/g/${rand()}/authorize?${q}`)).status).toBe(400);
      }
    }
  });

  it("asks the user to open the app when the Mac is offline", async () => {
    const q = new URLSearchParams({ response_type: "code", client_id: "grok", redirect_uri: REDIRECT,
      code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    const res = await SELF.fetch(`${ORIGIN}/g/${rand()}/authorize?${q}`);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("Open SafeContext");
  });
});

describe("grants (one per sign-in)", () => {
  const ok = (l, token) => call(l, token, toolCall("search", { query: "x" })).then((r) => r.status);

  it("lists sign-ins in hello and in a grants frame, and tells the Mac when one is created", async () => {
    const l = rand();
    const mac = await connectMac(l);
    expect(await mac.next("hello")).toEqual({ t: "hello", grants: 0, list: [] });
    const before = Date.now();
    await signIn(l, mac);
    const ev = await mac.next("grant_event");
    expect(ev).toEqual({ t: "grant_event", kind: "created", id: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), client: "Grok" });
    const g = await mac.last("grants");
    expect(g.n).toBe(1);
    expect(g.list).toEqual([{ id: ev.id, client: "Grok", created_ms: expect.any(Number), last_used_ms: null }]);
    expect(g.list[0].created_ms).toBeGreaterThanOrEqual(before - 1000);
    // A reconnecting Mac gets the same list in hello, with `grants` kept for older apps.
    const again = await connectMac(l, mac.secret);
    expect(await again.next("hello")).toEqual({ t: "hello", grants: 1, list: g.list });
  });

  it("names the app and the grant on every http frame, and records when it was last used", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac, { name: "Claude", redirect: CLAUDE_REDIRECT });
    const { id } = await mac.next("grant_event");
    expect(await ok(l, t.access_token)).toBe(200);
    const fwd = await mac.next("http");
    expect(fwd.client).toBe("Claude");
    expect(fwd.grant).toBe(id);
    // An unknown revoke id just answers with the current list.
    mac.drop("grants");
    mac.send({ t: "revoke", id: "A".repeat(22) });
    const g = await mac.last("grants");
    expect(g.list).toHaveLength(1);
    expect(g.list[0].last_used_ms).toBeGreaterThan(0);
    expect(await ok(l, t.access_token)).toBe(200);
  });

  it("falls back to the app's name from its callback, and to no grant for link-only requests", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac, { name: null, redirect: CLAUDE_REDIRECT });
    expect((await mac.next("grant_event")).client).toBe("Claude");
    await ok(l, t.access_token);
    expect((await mac.next("http")).client).toBe("Claude");
    mac.send({ t: "settings", link_only: true });
    await new Promise((r) => setTimeout(r, 50));
    await ok(l, null);
    const fwd = await mac.next("http");
    expect(fwd.client).toBe("");
    expect(fwd.grant).toBeNull();
  });

  it("keeps the same grant id across refresh rotation", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    const { id } = await mac.next("grant_event");
    let rt = t.refresh_token;
    for (let i = 0; i < 3; i++) {
      const r = await refresh(l, rt, t.client_id);
      const ev = await mac.next("grant_event");
      expect(ev).toEqual({ t: "grant_event", kind: "refreshed", id, client: "Grok" });
      await ok(l, r.access_token);
      expect((await mac.next("http")).grant).toBe(id);
      rt = r.refresh_token;
    }
    await age(l, REFRESH_GRACE_S + 1);
    mac.drop("grants");
    mac.send({ t: "revoke", id: "B".repeat(22) });
    const g = await mac.last("grants");
    expect(g.list.map((x) => x.id)).toEqual([id]);  // still one sign-in, not four
  });

  it("revokes one sign-in at once, access and refresh tokens alike, and leaves the others", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const a = await signIn(l, mac);
    const { id: ida } = await mac.next("grant_event");
    const b = await signIn(l, mac, { name: "Claude", redirect: CLAUDE_REDIRECT });
    const { id: idb } = await mac.next("grant_event");
    const a2 = await refresh(l, a.refresh_token, a.client_id);  // the old pair is in its grace window
    await mac.next("grant_event");
    expect((await mac.last("grants")).n).toBe(2);
    mac.send({ t: "revoke", id: ida });
    expect(await mac.next("grant_event")).toEqual({ t: "grant_event", kind: "revoked", id: ida, client: "Grok" });
    const g = await mac.last("grants");
    expect(g).toEqual({ t: "grants", n: 1, list: [expect.objectContaining({ id: idb, client: "Claude" })] });
    for (const token of [a.access_token, a2.access_token]) expect(await ok(l, token)).toBe(401);
    for (const token of [a.refresh_token, a2.refresh_token]) expect((await refresh(l, token, a.client_id)).error).toBe("invalid_grant");
    expect(await ok(l, b.access_token)).toBe(200);
    const keys = [...(await storageOf(l)).entries()];
    expect(keys.some(([k, v]) => k.includes(ida) || (v && v.gid === ida))).toBe(false);
  });

  it("drops expired sign-ins and tells the Mac", { timeout: 20_000 }, async () => {
    const l = rand();
    const mac = await connectMac(l);
    await signIn(l, mac);
    const { id } = await mac.next("grant_event");
    await age(l, 181 * 86_400);
    mac.drop("grants");
    await signIn(l, mac, { name: "Claude", redirect: CLAUDE_REDIRECT });  // any token issue cleans up
    const events = [await mac.next("grant_event"), await mac.next("grant_event")];
    expect(events).toContainEqual({ t: "grant_event", kind: "expired", id, client: "Grok" });
    const g = await mac.last("grants");
    expect(g.n).toBe(1);
    expect(g.list[0].client).toBe("Claude");
    expect([...(await storageOf(l)).keys()]).not.toContain(`grant:${id}`);
  });

  it("gives tokens from before grant ids a grant, and keeps it across refresh", async () => {
    const l = rand();
    const mac = await connectMac(l);
    await mac.next("hello");
    // Tokens as the previous relay stored them: no gid, no grant record.
    const access = rand(), refreshTok = rand();
    const hash = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    const atH = await hash(access), rtH = await hash(refreshTok);
    const t = Math.floor(Date.now() / 1000);
    await runInDurableObject(linkStub(l), async (_, state) => state.storage.put({
      [`at:${atH}`]: { client_id: "grok", app: "grok", exp: t + 86_400 },
      [`rt:${rtH}`]: { client_id: "grok", app: "grok", at: atH, exp: t + 170 * 86_400 },
    }));
    const again = await connectMac(l, mac.secret);
    const hello = await again.next("hello");
    expect(hello.grants).toBe(1);
    expect(hello.list).toEqual([{ id: expect.any(String), client: "Grok", created_ms: (t - 10 * 86_400) * 1000, last_used_ms: null }]);
    const id = hello.list[0].id;
    expect(await ok(l, access)).toBe(200);
    expect((await again.next("http")).grant).toBe(id);
    const r = await refresh(l, refreshTok, "grok");
    expect((await again.next("grant_event")).id).toBe(id);
    await ok(l, r.access_token);
    expect((await again.next("http")).grant).toBe(id);
  });

  it("still counts sign-ins for older apps", async () => {
    const l = rand();
    const mac = await connectMac(l);
    await signIn(l, mac);
    await signIn(l, mac, { clientId: "grok" });
    expect((await mac.last("grants")).n).toBe(2);
  });
});

describe("client registration", () => {
  it("replaces an idle registered client when the link is full, never one with a sign-in", { timeout: 30_000 }, async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac, { name: "Claude", redirect: CLAUDE_REDIRECT });  // client 1 holds a sign-in
    const reg = () => SELF.fetch(`${ORIGIN}/g/${l}/register`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Grok", redirect_uris: [REDIRECT] }) });
    const unlimit = () => runInDurableObject(linkStub(l), async (instance) => instance.buckets.clear());
    await unlimit();
    for (let i = 0; i < 19; i++) expect((await reg()).status).toBe(201);
    expect((await reg()).status).toBe(400);  // full, and every client is new
    await age(l, 3601);
    await unlimit();
    for (let i = 0; i < 19; i++) expect((await reg()).status).toBe(201);  // replaces the 19 idle ones
    expect((await reg()).status).toBe(400);
    const clients = [...(await storageOf(l)).keys()].filter((k) => k.startsWith("client:"));
    expect(clients).toHaveLength(20);
    expect(clients).toContain(`client:${t.client_id}`);
    expect((await refresh(l, t.refresh_token, t.client_id)).access_token).toBeTruthy();
  });
});

describe("MCP forwarding rules", () => {
  it("allows only the read-only tools and MCP basics", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    for (const name of ["search_mail", "delete_everything", "list_items_x"]) {
      expect((await (await call(l, t.access_token, toolCall(name))).json()).error.code).toBe(-32602);
    }
    const r = await (await call(l, t.access_token, { jsonrpc: "2.0", id: 2, method: "resources/read", params: {} })).json();
    expect(r.error.code).toBe(-32601);
    expect(mac.inbox.filter((m) => m.t === "http")).toEqual([]);  // none of these reached the Mac
    for (const name of ["search_email", "read_email_thread"]) {
      const ok = await (await call(l, t.access_token, toolCall(name, { query: "rent", thread_id: "t1" }))).json();
      expect(ok.result.content[0].text).toBe(`ran ${name}`);
    }
  });

  it("returns a clean error when SafeContext isn't running", { timeout: 40_000 }, async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    mac.ws.close(1000, "bye");
    await new Promise((r) => setTimeout(r, 200));
    const r = await (await call(l, t.access_token, toolCall("search", { query: "x" }))).json();
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toBe(OFFLINE_MESSAGE);
    const init = await (await call(l, t.access_token, { jsonrpc: "2.0", id: 3, method: "initialize", params: {} })).json();
    expect(init.error.message).toContain("SafeContext isn't running on your Mac");
    expect((await call(l, t.access_token, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  });

  it("limits size and rate", { timeout: 30_000 }, async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    const big = JSON.stringify(toolCall("search", { query: "x".repeat(70 * 1024) }));
    expect((await call(l, t.access_token, big)).status).toBe(413);
    expect((await SELF.fetch(`${ORIGIN}/g/${l}/mcp`, { headers: { Authorization: `Bearer ${t.access_token}` } })).status).toBe(405);
    let limited = false;
    for (let i = 0; i < 400 && !limited; i++) {
      limited = (await call(l, t.access_token, { jsonrpc: "2.0", id: i, method: "ping" })).status === 429;
    }
    expect(limited).toBe(true);
  });

  it("times out a Mac that never answers", { timeout: 40_000 }, async () => {
    const l = rand();
    const mac = await connectMac(l, rand(), { answer: false });
    mac.send({ t: "settings", link_only: true });
    await new Promise((r) => setTimeout(r, 50));
    const r = await (await call(l, null, toolCall("search", { query: "x" }))).json();
    expect(r.result.content[0].text).toContain("didn't answer in time");
  });

  it("link-only mode lets a URL-only connector in, and only when the Mac says so", async () => {
    const l = rand();
    const mac = await connectMac(l);
    expect((await call(l, null, toolCall("list_sources"))).status).toBe(401);
    mac.send({ t: "settings", link_only: true });
    await new Promise((r) => setTimeout(r, 50));
    expect((await (await call(l, null, toolCall("list_sources"))).json()).result.content[0].text).toBe("ran list_sources");
    mac.send({ t: "settings", link_only: false });
    await new Promise((r) => setTimeout(r, 50));
    expect((await call(l, null, toolCall("list_sources"))).status).toBe(401);
  });

  it("regenerating the link on the Mac revokes everything", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    mac.send({ t: "revoke_all" });
    await new Promise((r) => setTimeout(r, 50));
    expect((await call(l, t.access_token, toolCall("search", { query: "x" }))).status).toBe(404);
    // Everything the link held is gone; only the tombstone that keeps it from being claimed again is left.
    const left = await runInDurableObject(env.LINKS.get(env.LINKS.idFromName(l)), async (_, state) =>
      [...(await state.storage.list())]);
    expect(left).toEqual([["device", REVOKED_DEVICE]]);
  });

  it("a regenerated link can't be claimed again by anyone holding the old link", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    mac.send({ t: "revoke_all" });
    await new Promise((r) => setTimeout(r, 50));
    // Someone with the old link and a fresh secret tries to become "the Mac": refused, and nothing is stored.
    const thief = await connectMac(l, rand());
    expect(thief.status).toBe(404);
    // The old secret is refused too (the Mac forgot it, but it may have leaked).
    expect((await connectMac(l, mac.secret)).status).toBe(404);
    expect(await storageOf(l)).toEqual(new Map([["device", REVOKED_DEVICE]]));
    // A connector still holding the old link can't start a new sign-in or use its old tokens.
    const reg = await SELF.fetch(`${ORIGIN}/g/${l}/register`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Grok", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/g/${l}/authorize?response_type=code`)).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/g/${l}/.well-known/oauth-authorization-server`)).status).toBe(404);
    expect((await call(l, t.access_token, toolCall("search", { query: "x" }))).status).toBe(404);
    expect((await call(l, null, toolCall("list_sources"))).status).toBe(404);
    expect(await storageOf(l)).toEqual(new Map([["device", REVOKED_DEVICE]]));
  });

  it("stores no request or response content", async () => {
    const l = rand();
    const mac = await connectMac(l);
    const t = await signIn(l, mac);
    await call(l, t.access_token, toolCall("search", { query: "very-private-words" }));
    const dump = await runInDurableObject(env.LINKS.get(env.LINKS.idFromName(l)), async (_, state) =>
      JSON.stringify([...(await state.storage.list())]));
    expect(dump).not.toContain("very-private-words");
    expect(dump).not.toContain("ran search");
    expect(dump).not.toContain(t.access_token);   // tokens are stored hashed
    expect(dump).not.toContain(mac.secret);
  });
});

// --- usage stats ------------------------------------------------------------------------------
// Swaps the link's Durable Object env for one with a recording STATS binding (and STATS_KEY).
async function recordStats(link, { key = "test-stats-key", binding = "record" } = {}) {
  const points = [];
  const fake = binding === "record" ? { writeDataPoint: (p) => points.push(structuredClone(p)) }
    : binding === "throw" ? { writeDataPoint: () => { throw new Error("boom"); } }
    : undefined;  // "none": no binding
  await runInDurableObject(env.LINKS.get(env.LINKS.idFromName(link)), async (instance) => {
    const e = { ...instance.env };
    if (key === "none") delete e.STATS_KEY; else e.STATS_KEY = key;
    if (fake === undefined) delete e.STATS; else e.STATS = fake;
    instance.env = e;
  });
  return points;
}

// Every point must have exactly the allowlisted shape. Anything more fails the test.
async function checkShape(points, link, key) {
  const token = await linkToken(key, link);
  for (const p of points) {
    expect(Object.keys(p).sort()).toEqual(["blobs", "doubles", "indexes"]);
    expect(p.indexes).toEqual([token]);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(p.blobs).toHaveLength(4);
    expect(p.blobs.every((b) => typeof b === "string")).toBe(true);
    expect(EVENTS.has(p.blobs[0])).toBe(true);
    expect(toolAllowed(p.blobs[1])).toBe(true);
    expect(APPS.has(p.blobs[2])).toBe(true);
    expect(OUTCOMES.has(p.blobs[3])).toBe(true);
    expect(p.doubles).toHaveLength(3);
    expect(p.doubles.every((d) => typeof d === "number" && Number.isFinite(d) && d >= 0)).toBe(true);
    expect(p.doubles[0]).toBe(1);
    expect([0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024]).toContain(p.doubles[2]);
  }
}

const summary = (points) => points.map((p) => p.blobs.join("/"));

describe("usage stats", () => {
  it("writes only allowlisted, anonymous fields, keyed by an HMAC of the link", { timeout: 20_000 }, async () => {
    const l = rand();
    const points = await recordStats(l);
    const mac = await connectMac(l);
    const t = await signIn(l, mac, { name: "Grok (my-secret-name)" });
    const spy = { "user-agent": "Spy-Agent/9.9", "cf-connecting-ip": "203.0.113.77", "cf-ipcountry": "ZZ" };
    await call(l, t.access_token, toolCall("search", { query: "very-private-words" }), spy);
    await call(l, t.access_token, { jsonrpc: "2.0", id: 2, method: "initialize", params: {} }, spy);
    await call(l, t.access_token, toolCall("evil_tool_name"), spy);
    await call(l, t.access_token, { jsonrpc: "2.0", id: 3, method: "secret/method", params: {} }, spy);
    await call(l, t.access_token, "{not json", spy);
    await call(l, "wrong-token", toolCall("search"), spy);
    mac.ws.close(1000, "bye");
    await new Promise((r) => setTimeout(r, 200));
    await call(l, t.access_token, toolCall("read", { id: "private-id-123" }), spy);

    expect(summary(points)).toEqual([
      "oauth_connect//grok/ok",
      "mcp_request/search/grok/ok",
      "mcp_request/initialize/grok/ok",
      "mcp_request/tools/call/grok/refused",
      "mcp_request//grok/refused",
      "mcp_request//grok/parse_error",
      "mcp_request//other/unauthorized",
      "mac_offline/read/grok/offline",
    ]);
    await checkShape(points, l, "test-stats-key");
    const all = JSON.stringify(points);
    for (const bad of [l, t.access_token, t.refresh_token, t.client_id, mac.secret, "very-private-words", "ran search",
      "private-id-123", "evil_tool_name", "secret/method", "my-secret-name", "Spy-Agent", "203.0.113.77", "ZZ"]) {
      expect(all).not.toContain(bad);
    }
    expect(points[1].doubles[2]).toBe(1);  // a tiny answer is in the 1 KiB bucket
  });

  it("tells Claude, Grok and other apps apart, and counts rate limits", { timeout: 30_000 }, async () => {
    const l = rand();
    const points = await recordStats(l);
    const mac = await connectMac(l);
    await signIn(l, mac, { name: "Claude", redirect: CLAUDE_REDIRECT });
    await signIn(l, mac, { name: "", redirect: "http://127.0.0.1:5555/cb" });
    const t = await signIn(l, mac, { name: "", clientId: "grok" });
    for (let i = 0; i < 400; i++) {
      if ((await call(l, t.access_token, { jsonrpc: "2.0", id: i, method: "ping" })).status === 429) break;
    }
    const s = summary(points);
    expect(s.slice(0, 3)).toEqual(["oauth_connect//claude/ok", "oauth_connect//other/ok", "oauth_connect//grok/ok"]);
    expect(s.at(-1)).toBe("rate_limited//grok/rate_limited");  // refused before the body is read
    await checkShape(points, l, "test-stats-key");
  });

  it("is a silent no-op without the key or the binding, and never breaks the relay", async () => {
    for (const opts of [{ key: "none" }, { key: "" }, { binding: "none" }, { binding: "throw" }]) {
      const l = rand();
      const points = await recordStats(l, opts);
      const mac = await connectMac(l);
      const t = await signIn(l, mac);
      const r = await (await call(l, t.access_token, toolCall("search", { query: "x" }))).json();
      expect(r.result.content[0].text).toBe("ran search");
      expect(points).toEqual([]);
    }
  });

  it("replaces anything off the lists instead of passing it through", () => {
    const p = dataPoint("t", { event: "query: hello", tool: "evil", app: "Grok 2", outcome: "error: details", latencyMs: -5, bytes: 3000 });
    expect(p).toEqual({ indexes: ["t"], blobs: ["", "", "other", ""], doubles: [1, 0, 4] });
    expect([0, 1, 1024, 1025, 900 * 1024].map(sizeBucket)).toEqual([0, 1, 1, 2, 1024]);
  });

  it("gives each link a different, stable token", async () => {
    const a = await linkToken("k", "link-a");
    expect(await linkToken("k", "link-a")).toBe(a);
    expect(await linkToken("k", "link-b")).not.toBe(a);
    expect(await linkToken("other-key", "link-a")).not.toBe(a);
  });
});
