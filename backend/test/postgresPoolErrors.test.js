"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { attachPostgresPoolErrorHandlers } = require("../lib/postgresPool");

test("pool and client disconnect errors are logged instead of crashing the process", () => {
  const pool = new EventEmitter();
  const logs = [];
  attachPostgresPoolErrorHandlers(pool, {
    error(message, detail) {
      logs.push(`${message} ${detail}`);
    },
  });

  assert.doesNotThrow(() => {
    pool.emit("error", new Error("Connection terminated unexpectedly"));
  });

  const client = new EventEmitter();
  pool.emit("connect", client);
  assert.doesNotThrow(() => {
    client.emit("error", new Error("Connection terminated unexpectedly"));
  });

  assert.equal(logs.length, 2);
  assert.match(logs[0], /pool error/i);
  assert.match(logs[1], /client error/i);
  assert.match(logs[0], /Connection terminated unexpectedly/);
});

test("attaching pool error handlers twice does not duplicate listeners", () => {
  const pool = new EventEmitter();
  attachPostgresPoolErrorHandlers(pool, { error() {} });
  attachPostgresPoolErrorHandlers(pool, { error() {} });
  assert.equal(pool.listenerCount("error"), 1);
  assert.equal(pool.listenerCount("connect"), 1);
});
