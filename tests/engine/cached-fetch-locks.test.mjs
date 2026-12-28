// Copyright (C) 2026 Wrivy.
// SPDX-License-Identifier: AGPL-3.0-only
// Cold start: every engine worker asks for the same large asset at once. Only
// one download may hit the network; the others read the stored copy.
import test from "node:test";
import assert from "node:assert/strict";

function fakeEnvironment() {
  const store = new Map();
  const cache = {
    async match(url) {
      const r = store.get(url);
      return r ? r.clone() : undefined;
    },
    async put(url, r) {
      await new Promise((s) => setTimeout(s, 5));
      store.set(url, new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers }));
    },
  };
  const queues = new Map();
  const locks = {
    request(name, cb) {
      const prev = queues.get(name) ?? Promise.resolve();
      const run = prev.then(() => cb());
      queues.set(name, run.catch(() => {}));
      return run;
    },
  };
  const calls = [];
  let status = 200;
  const fetch = async (url, init) => {
    calls.push({ url: String(url), etag: init?.headers?.["If-None-Match"] });
    await new Promise((s) => setTimeout(s, 20));
    if (status !== 200) return new Response("down", { status });
    if (init?.headers?.["If-None-Match"] === '"v1"') return new Response(null, { status: 304 });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { etag: '"v1"' } });
  };
  return { caches: { open: async () => cache }, locks, fetch, calls, store, fail: (s) => (status = s) };
}

async function withEnvironment(env, fn, { locks = true } = {}) {
  const saved = { caches: globalThis.caches, fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
  globalThis.caches = env.caches;
  globalThis.fetch = env.fetch;
  Object.defineProperty(globalThis, "navigator", { value: locks ? { locks: env.locks } : {}, configurable: true, writable: true });
  try {
    const { cachedFetch } = await import(`../../runtime/engine/cached-fetch.mjs?t=${Math.random()}`);
    return await fn(cachedFetch);
  } finally {
    if (saved.caches === undefined) delete globalThis.caches;
    else globalThis.caches = saved.caches;
    globalThis.fetch = saved.fetch;
    if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
    else delete globalThis.navigator;
  }
}

const URL_ = "https://app.example/NotoSansSC.ttf";

test("three workers starting together download a cold asset once", async () => {
  const env = fakeEnvironment();
  await withEnvironment(env, async (cachedFetch) => {
    const rs = await Promise.all([cachedFetch(URL_), cachedFetch(URL_), cachedFetch(URL_)]);
    for (const r of rs) assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [1, 2, 3]);
    assert.equal(env.calls.length, 1);
    assert.equal(env.calls[0].etag, undefined);
  });
});

test("a warm asset is revalidated with its ETag and served from the stored copy", async () => {
  const env = fakeEnvironment();
  await withEnvironment(env, async (cachedFetch) => {
    await (await cachedFetch(URL_)).arrayBuffer();
    const r = await cachedFetch(URL_);
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [1, 2, 3]);
    assert.deepEqual(env.calls.map((c) => c.etag), [undefined, '"v1"']);
  });
});

test("a failed cold download reaches the caller and the next caller tries again", async () => {
  const env = fakeEnvironment();
  await withEnvironment(env, async (cachedFetch) => {
    env.fail(404);
    const bad = await cachedFetch(URL_);
    assert.equal(bad.status, 404);
    assert.equal(env.store.size, 0);
    env.fail(200);
    const good = await cachedFetch(URL_);
    assert.equal(good.status, 200);
    assert.equal(env.calls.length, 2);
  });
});

test("without Web Locks each caller still gets the asset", async () => {
  const env = fakeEnvironment();
  await withEnvironment(
    env,
    async (cachedFetch) => {
      const rs = await Promise.all([cachedFetch(URL_), cachedFetch(URL_)]);
      for (const r of rs) assert.equal(r.status, 200);
    },
    { locks: false },
  );
});
