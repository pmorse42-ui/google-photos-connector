import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { authorizedGet } from "../src/google.js";
import { clearEnvAccessCache, createRepository } from "../src/token-store.js";

const secretRefresh = "refresh-upstash-secret-value";

describe("token repository", () => {
  afterEach(() => {
    clearEnvAccessCache();
  });

  it("encrypts the refresh token in Upstash", async () => {
    const box: { stored: string | null } = { stored: null };
    let authorization = "";
    const fetchImpl: typeof fetch = async (_input, init) => {
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      const command = JSON.parse(String(init?.body)) as unknown[];
      if (command[0] === "SET") {
        box.stored = String(command[2]);
        return Response.json({ result: "OK" });
      }
      return Response.json({ result: box.stored });
    };
    const env = {
      UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "upstash-rest-token",
      TOKEN_ENCRYPTION_KEY: "test-encryption-key-0123456789",
    };
    const repo = createRepository(env, fetchImpl);
    const where = await repo.save({
      refreshToken: secretRefresh,
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    assert.equal(where, "upstash");
    assert.equal(authorization, "Bearer upstash-rest-token");
    const ciphertext = box.stored ?? "";
    assert.ok(ciphertext);
    assert.equal(ciphertext.includes(secretRefresh), false);
    const loaded = await createRepository(env, fetchImpl).load();
    assert.equal(loaded?.refreshToken, secretRefresh);
  });

  it("encrypts the refresh token in the local file and does not use that file on Vercel", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "photos-token-"));
    try {
      const env = {
        TOKEN_STORE_PATH: path.join(dir, "nested", "token.json"),
        TOKEN_ENCRYPTION_KEY: "test-encryption-key-0123456789",
      };
      const repo = createRepository(env, fetch);
      assert.equal(
        await repo.save({ refreshToken: secretRefresh, updatedAt: "2026-12-09T00:00:00.000Z" }),
        "file",
      );
      const raw = await readFile(env.TOKEN_STORE_PATH, "utf8");
      assert.equal(raw.includes(secretRefresh), false);
      assert.equal((await createRepository(env, fetch).load())?.refreshToken, secretRefresh);

      const vercel = createRepository({ ...env, VERCEL: "1", GOOGLE_REFRESH_TOKEN: "env-refresh-token" }, fetch);
      assert.equal((await vercel.load())?.refreshToken, "env-refresh-token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a refreshed access token in memory when the refresh token comes from the environment", async () => {
    const env = { VERCEL: "1", GOOGLE_REFRESH_TOKEN: "env-refresh-token" };
    const repo = createRepository(env, fetch);
    assert.equal(
      await repo.save({
        refreshToken: "env-refresh-token",
        accessToken: "access-1",
        accessTokenExpiresAt: 999,
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
      "memory",
    );
    const loaded = await createRepository(env, fetch).load();
    assert.equal(loaded?.accessToken, "access-1");
    assert.equal(JSON.stringify(loaded).includes("upstash"), false);
  });
});

describe("media download guard", () => {
  it("does not follow a redirect off Google", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
    };
    await assert.rejects(
      () => authorizedGet("https://lh3.googleusercontent.com/photo", "access-token", fetchImpl, true),
      /unexpected host/i,
    );
    assert.deepEqual(calls, ["https://lh3.googleusercontent.com/photo"]);
  });

  it("keeps the OAuth bearer header when Google redirects inside googleusercontent", async () => {
    const authorizations: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
      const url = String(input);
      if (url.endsWith("=d") && !url.includes("final")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://lh3.googleusercontent.com/final=d" },
        });
      }
      return new Response(Buffer.from("jpeg"), { status: 200, headers: { "content-type": "image/jpeg" } });
    };
    const response = await authorizedGet(
      "https://lh3.googleusercontent.com/photo=d",
      "access-token",
      fetchImpl,
      true,
    );
    assert.equal(await response.text(), "jpeg");
    assert.deepEqual(authorizations, ["Bearer access-token", "Bearer access-token"]);
  });
});
