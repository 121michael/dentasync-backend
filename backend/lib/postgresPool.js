"use strict";

function errorMessage(error) {
  if (!error) return "unknown error";
  if (error.message) return error.message;
  return String(error);
}

function attachPostgresPoolErrorHandlers(pool, log = console) {
  if (!pool || typeof pool.on !== "function") return pool;
  if (pool.__dentasyncPoolErrorsAttached) return pool;
  pool.__dentasyncPoolErrorsAttached = true;

  pool.on("error", (error) => {
    log.error("PostgreSQL pool error (idle client discarded):", errorMessage(error));
  });

  pool.on("connect", (client) => {
    if (!client || typeof client.on !== "function") return;
    if (client.__dentasyncClientErrorsAttached) return;
    client.__dentasyncClientErrorsAttached = true;
    client.on("error", (error) => {
      log.error("PostgreSQL client error (connection discarded):", errorMessage(error));
    });
  });

  return pool;
}

module.exports = {
  attachPostgresPoolErrorHandlers,
};
