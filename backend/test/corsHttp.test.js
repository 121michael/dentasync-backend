"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

const cors = require("cors");
const express = require("express");

const {
  createCorsOptions,
  PRODUCTION_FRONTEND_ORIGIN,
} = require("../lib/securityConfig");

const PREFLIGHT_PATHS = [
  "/api/auth/me",
  "/api/auth/login",
  "/api/admin/dashboard",
  "/api/admin/notifications",
];

function corsMiddlewareFromEnv(env) {
  const corsOptions = createCorsOptions(env);
  return cors({
    origin: corsOptions.origin,
    credentials: corsOptions.credentials,
    methods: corsOptions.methods,
    allowedHeaders: corsOptions.allowedHeaders,
    exposedHeaders: corsOptions.exposedHeaders,
    optionsSuccessStatus: corsOptions.optionsSuccessStatus,
    preflightContinue: corsOptions.preflightContinue,
  });
}

function createTestApp(env) {
  const app = express();
  const corsMiddleware = corsMiddlewareFromEnv(env);
  app.use(corsMiddleware);
  app.options(/.*/, corsMiddleware);

  app.get("/api/auth/me", (_req, res) => {
    res.status(401).json({ error: "unauthorized" });
  });
  app.post("/api/auth/login", (_req, res) => {
    res.status(401).json({ error: "invalid credentials" });
  });
  app.get("/api/admin/dashboard", (_req, res) => {
    res.status(401).json({ error: "unauthorized" });
  });
  app.get("/api/admin/notifications", (_req, res) => {
    res.status(401).json({ error: "unauthorized" });
  });

  return app;
}

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function allowOrigin(response) {
  return response.headers.get("access-control-allow-origin");
}

test("allowed origin OPTIONS preflight returns 204 for auth and admin routes", async (t) => {
  const env = {
    NODE_ENV: "production",
    FRONTEND_URL: "https://dentasync-hg2x.onrender.com",
  };
  const server = await startServer(createTestApp(env));
  t.after(server.close);

  for (const path of PREFLIGHT_PATHS) {
    const response = await fetch(`${server.baseUrl}${path}`, {
      method: "OPTIONS",
      headers: {
        Origin: PRODUCTION_FRONTEND_ORIGIN,
        "Access-Control-Request-Method": path === "/api/auth/login" ? "POST" : "GET",
        "Access-Control-Request-Headers": "Authorization, Content-Type",
      },
    });

    assert.equal(response.status, 204, `${path} preflight status`);
    assert.equal(allowOrigin(response), PRODUCTION_FRONTEND_ORIGIN, `${path} ACAO`);
  }
});

test("disallowed origin preflight has no Access-Control-Allow-Origin", async (t) => {
  const env = {
    NODE_ENV: "production",
    FRONTEND_URL: "https://dentasync-hg2x.onrender.com",
  };
  const server = await startServer(createTestApp(env));
  t.after(server.close);

  const response = await fetch(`${server.baseUrl}/api/auth/me`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://evil.example",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "Authorization",
    },
  });

  assert.equal(allowOrigin(response), null);
});

test("GET and POST error responses keep ACAO for the production web origin", async (t) => {
  const env = {
    NODE_ENV: "production",
    FRONTEND_URL: "https://dentasync-hg2x.onrender.com",
  };
  const server = await startServer(createTestApp(env));
  t.after(server.close);

  const getResponse = await fetch(`${server.baseUrl}/api/auth/me`, {
    method: "GET",
    headers: { Origin: PRODUCTION_FRONTEND_ORIGIN },
  });
  assert.equal(getResponse.status, 401);
  assert.equal(allowOrigin(getResponse), PRODUCTION_FRONTEND_ORIGIN);

  const postResponse = await fetch(`${server.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: {
      Origin: PRODUCTION_FRONTEND_ORIGIN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
  });
  assert.equal(postResponse.status, 401);
  assert.equal(allowOrigin(postResponse), PRODUCTION_FRONTEND_ORIGIN);
});
