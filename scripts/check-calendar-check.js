#!/usr/bin/env node
/*
 * check-calendars.js decides whether a deploy is undone, so its exit code has to
 * tell a broken wall (1) from a feed that is down (3). Mixing them up restarted
 * the wall twice during an outage and emptied its calendar both times.
 */

"use strict";

const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const server = http.createServer((request, response) => {
  response.statusCode = request.url === "/down.ics" ? 502 : 200;
  response.end("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n");
});

/**
 * @param {string[]} urls the calendars in the config
 * @returns {Promise<number>} the exit code
 */
function exitFor (urls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "calendar-check-"));
  const file = path.join(dir, "config.js");
  const calendars = urls.map((url, i) => ({ name: `c${i}`, url }));
  fs.writeFileSync(file, `module.exports = ${JSON.stringify({ modules: [{ module: "calendar", config: { calendars } }] })};`);

  return new Promise((resolve) => {
    /* No journal here, so no server start is found and only urls and feeds count. */
    const env = { ...process.env, PATH: dir };
    spawn(process.execPath, [path.join(__dirname, "check-calendars.js"), file], { env, stdio: "ignore" })
      .on("exit", (code) => {
        fs.rmSync(dir, { recursive: true });
        resolve(code);
      });
  });
}

server.listen(0, "127.0.0.1", async () => {
  const base = `http://127.0.0.1:${server.address().port}`;

  assert.strictEqual(await exitFor([`${base}/ok.ics`]), 0, "every feed answers");
  assert.strictEqual(await exitFor([`${base}/ok.ics`, `${base}/down.ics`]), 3, "a feed is down");
  assert.strictEqual(await exitFor([`${base}/REDACTED_PRIVATE_PATH`]), 1, "a placeholder url is the wall's fault");
  assert.strictEqual(await exitFor([`${base}/down.ics`, `${base}/REDACTED_PRIVATE_PATH`]), 1, "the wall's fault outranks a feed's");
  assert.strictEqual(await exitFor([]), 1, "no calendars at all");

  console.log("calendar check: 5 checks pass");
  server.close();
});
