#!/usr/bin/env node
/*
 * Is the wall's calendar actually syncing?
 *
 * Runs on the mirror. Answers the question that took a missed appointment to
 * notice, because both ways this has failed were silent:
 *
 *   1. A deploy overwrote config.js with the repo's redacted copy, pointing the
 *      Nextcloud and Jane calendars at a 404. Nothing in the log said so.
 *   2. The stock calendar module registers its fetchers when the *page* loads.
 *      Restarting magicmirror without reloading the kiosk browser leaves a
 *      server with no fetchers at all -- no fetches, no errors, no clue, and a
 *      month grid frozen at whatever it last drew.
 *
 * Checked here in that order: the urls are real, they fetch, and something is
 * actually fetching them.
 *
 * Usage: node check-calendars.js [--feeds] [--show-urls] [config.js]
 *
 * Exits 1 when the wall is at fault, and 3 when all that is wrong is a feed
 * that is not answering. The two need opposite things from a deploy: the first
 * is worth undoing, the second is not, and undoing it restarts the wall a
 * second time while the feed is still down. --feeds stops after asking the
 * feeds, for use before a deploy, and gives a slow or restarting one three tries.
 *
 * The config argument is for checking a candidate before installing it; by
 * default it reads the one the mirror is running.
 */

"use strict";

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

const DEFAULT_CONFIG = "/opt/MagicMirror/config/config.js";
const NODE_ICAL = "/opt/MagicMirror/node_modules/node-ical";
const KIOSK_LAUNCHER = "/usr/local/bin/calendar-kiosk";
const KIOSK_DEFAULTS = "/etc/default/secondbrain";

const CONFIG = process.argv.slice(2).find((arg) => !arg.startsWith("--") && arg !== "-")
  ?? DEFAULT_CONFIG;
const UNIT = "magicmirror";
const PLACEHOLDER = /REDACTED_PRIVATE_PATH|CHANGEME/;
const FETCH_TIMEOUT_MS = 60000;

const FEED_DOWN = 3;

const showUrls = process.argv.includes("--show-urls");
const feedsOnly = process.argv.includes("--feeds");
const TRIES = feedsOnly ? 3 : 1;
const RETRY_AFTER_MS = 10000;

// Optional: without it the fetch check still works, it just cannot say what is
// in the feed.
let ical = null;
try {
  ical = require(NODE_ICAL);
} catch {
  ical = null;
}

/**
 * Hide the path of a private calendar url unless --show-urls was passed.
 * @param {string} url the calendar url
 * @returns {string} the url, with its path masked
 */
function display (url) {
  if (showUrls) return url;

  try {
    const parsed = new URL(url);
    return `${parsed.origin}/…`;
  } catch {
    return url;
  }
}

/**
 * Mask every url inside a line of free text, so journal lines can be printed.
 * @param {string} line arbitrary text
 * @returns {string} the text with its urls masked
 */
function maskUrls (line) {
  if (showUrls) return line;
  return line.replace(/https?:\/\/\S+/g, (url) => display(url));
}

/**
 * One feed, asked up to TRIES times.
 * @param {string} url the calendar url
 * @returns {Promise<{status: string, text: string|null}>} what it said; text is null when it is down
 */
async function ask (url) {
  let status = "";

  for (let i = 1; i <= TRIES; i += 1) {
    if (i > 1) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));

    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });

      status = `HTTP ${response.status}`;
      if (response.ok) return { status, text: await response.text() };
    } catch (error) {
      status = `failed — ${error.message}`;
    }
  }

  return { status, text: null };
}

/**
 * @param {string[]} args extra arguments to journalctl
 * @returns {string[]} matching lines, oldest first
 */
function journal (args) {
  try {
    return execFileSync("journalctl", ["-u", UNIT, "--no-pager", "-o", "short-iso", ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * @param {string[]} lines journal lines in short-iso form
 * @param {string} needle substring to match
 * @returns {Date|null} timestamp of the last matching line
 */
function lastTimestamp (lines, needle) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].includes(needle)) continue;

    const when = new Date(lines[i].split(" ")[0]);
    if (!Number.isNaN(when.getTime())) return when;
  }

  return null;
}

/**
 * The timezone the wall renders in.
 *
 * Not the machine's: the box is Etc/UTC, and only calendar-kiosk's `export TZ`
 * makes the display show Mountain time. Read it from there, or every time
 * printed below is six hours out from what is actually on the wall.
 *
 * @returns {string} an IANA timezone name
 */
function wallTimezone () {
  try {
    const match = fs.readFileSync(KIOSK_LAUNCHER, "utf8").match(/^\s*export\s+TZ=["']?([^"'\s]+)/m);
    if (match) return expandDefault(match[1]);
  } catch {
    // Not on the mirror, or the launcher moved.
  }

  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * A shell word the way the launcher's bash expands it.
 *
 * The launcher says `${SECONDBRAIN_TZ:-America/Denver}`: the defaults file's
 * setting when it makes one, the fallback when it does not. Taken literally,
 * that is no timezone at all, and every date below throws.
 *
 * @param {string} word the right-hand side of the launcher's `export TZ=`
 * @returns {string} the value bash would export
 */
function expandDefault (word) {
  const expansion = word.match(/^\$\{(\w+):-([^}]*)\}$/);
  if (!expansion) return word;

  const [, name, fallback] = expansion;
  try {
    const setting = fs.readFileSync(KIOSK_DEFAULTS, "utf8")
      .match(new RegExp(`^\\s*${name}=["']?([^"'\\s]+)`, "m"));
    if (setting) return setting[1];
  } catch {
    // No defaults file: the launcher's fallback is what it exports.
  }

  return fallback;
}

const TZ = wallTimezone();

/**
 * The wall's date for an instant, as YYYY-MM-DD.
 * @param {Date|string|number} at the instant
 * @returns {string} the calendar date on the wall
 */
function localDate (at) {
  return new Date(at).toLocaleDateString("en-CA", { timeZone: TZ });
}

/**
 * @param {Date|string|number} at the instant
 * @returns {string} time of day on the wall, e.g. "11:00 AM"
 */
function localTime (at) {
  return new Date(at).toLocaleTimeString("en-US", {
    timeZone: TZ,
    hour: "numeric",
    minute: "2-digit"
  });
}

/**
 * Everything in an ics feed that lands on today, in the mirror's timezone.
 *
 * Times here are nothing like plain: today's 11am entry arrives as
 * DTSTART;TZID=US/Eastern:20260806T130000, and half the day is RRULE
 * occurrences whose VEVENT starts months ago. Both are why this uses
 * MagicMirror's own ics parser rather than reading DTSTART digits.
 *
 * All-day events are the exception. DTSTART;VALUE=DATE:20261106 is a date,
 * not an instant. node-ical puts it at midnight in *this* process's timezone,
 * and this process runs on the box's UTC, not the wall's Denver time. Read
 * through the wall's timezone, every holiday showed up the evening before,
 * at 5:00 PM. Its date is the one written in the feed.
 *
 * @param {string} text the raw ics
 * @returns {{at: Date, summary: string, recurring: boolean, allDay: boolean}[]} today's events
 */
function eventsToday (text) {
  const today = localDate(Date.now());
  const isAllDay = (event, start) => start?.dateOnly === true || event.datetype === "date";
  const pad = (n) => String(n).padStart(2, "0");
  const writtenDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dateOf = (event, at) => (isAllDay(event, event.start) ? writtenDate(new Date(at)) : localDate(at));

  // A window either side of now, so an occurrence cannot fall off a timezone
  // edge. Occurrences are filtered to the local date afterwards.
  const from = new Date(Date.now() - 36 * 3600 * 1000);
  const to = new Date(Date.now() + 36 * 3600 * 1000);

  const found = [];
  const parsed = ical.sync.parseICS(text);

  for (const key of Object.keys(parsed)) {
    const event = parsed[key];
    if (event?.type !== "VEVENT") continue;

    const summary = String(event.summary ?? "(no title)").slice(0, 55);

    if (event.rrule) {
      const excluded = new Set(Object.values(event.exdate ?? {}).map(localDate));

      let occurrences = [];
      try {
        occurrences = event.rrule.between(from, to, true);
      } catch {
        continue;
      }

      for (const occurrence of occurrences) {
        if (dateOf(event, occurrence) !== today) continue;
        if (excluded.has(localDate(occurrence))) continue;
        found.push({ at: new Date(occurrence), summary, recurring: true, allDay: isAllDay(event, event.start) });
      }

      continue;
    }

    if (event.start && dateOf(event, event.start) === today) {
      found.push({ at: new Date(event.start), summary, recurring: false, allDay: isAllDay(event, event.start) });
    }
  }

  return found;
}

/**
 * @param {Date} when a moment in the past
 * @returns {string} e.g. "6d 2h ago"
 */
function ago (when) {
  const seconds = Math.max(0, Math.round((Date.now() - when.getTime()) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h ago`;
  if (hours > 0) return `${hours}h ${minutes}m ago`;
  return `${minutes}m ago`;
}

/**
 * @returns {Promise<number>} process exit code
 */
async function main () {
  /* What the wall got wrong, and what somebody else's server did. */
  const problems = [];
  const feedsDown = [];

  // -------------------------------------------------------------------------
  // 1. The urls the mirror is actually configured with
  // -------------------------------------------------------------------------
  if (!fs.existsSync(CONFIG)) {
    console.error(`No config at ${CONFIG}`);
    return 1;
  }

  const config = require(CONFIG);

  const calendars = (config?.modules ?? [])
    .filter((mod) => mod?.module === "calendar")
    .flatMap((mod) => mod?.config?.calendars ?? []);

  if (calendars.length === 0) {
    console.error("The config declares no calendars at all.");
    return 1;
  }

  console.log("Calendars in the deployed config:");

  for (const cal of calendars) {
    const url = cal.url ?? "";
    const name = String(cal.name ?? "(unnamed)").padEnd(14);

    if (!url) {
      console.log(`  ${name} NO URL`);
      problems.push(`${cal.name}: no url`);
    } else if (PLACEHOLDER.test(url)) {
      console.log(`  ${name} REDACTED PLACEHOLDER — ${display(url)}`);
      problems.push(`${cal.name}: url is a placeholder, so it can only 404`);
    } else {
      console.log(`  ${name} ${display(url)}`);
    }
  }

  // -------------------------------------------------------------------------
  // 2. Do they fetch?
  // -------------------------------------------------------------------------
  console.log("\nFetching each one:");

  const today = [];

  for (const cal of calendars) {
    if (!cal.url) continue;

    let { status, text } = await ask(cal.url);

    if (text === null) {
      feedsDown.push(`${cal.name}: ${status}`);
    } else if (ical) {
      try {
        const events = eventsToday(text);
        status += `, ${events.length} event(s) today`;
        today.push(...events.map((event) => ({ ...event, calendar: cal.name })));
      } catch (error) {
        status += `, not a calendar — ${error.message}`;
        feedsDown.push(`${cal.name}: ${status}`);
      }
    }

    console.log(`  ${String(cal.name).padEnd(14)} ${status}`);
  }

  if (feedsOnly) return problems.length > 0 ? 1 : feedsDown.length > 0 ? FEED_DOWN : 0;

  // What the wall ought to be showing right now. Comparing this against the
  // wall is the whole point: everything above can pass while the display sits
  // on week-old data.
  if (ical) {
    console.log(`\nToday (${localDate(Date.now())}, ${TZ}), from those feeds:`);

    if (today.length === 0) {
      console.log("  nothing");
    } else {
      today
        .sort((a, b) => (b.allDay - a.allDay) || (a.at - b.at))
        .forEach((event) => {
          const mark = event.recurring ? " (recurring)" : "";
          const when = event.allDay ? "all day" : localTime(event.at);
          console.log(
            `  ${when.padStart(8)}  ${event.calendar.padEnd(13)} ${event.summary}${mark}`
          );
        });
    }
  }

  // -------------------------------------------------------------------------
  // 3. Is anything fetching them? Fetchers are registered by the browser at
  //    page load, so a server that restarted after the kiosk did has none.
  // -------------------------------------------------------------------------
  const lines = journal([]);
  const lastStart = lastTimestamp(lines, "Starting MagicMirror: v");
  const lastFetcher = lastTimestamp(lines, "Create new calendarfetcher");

  console.log("\nFetcher registration:");

  if (!lastStart) {
    console.log("  magicmirror has not started within the journal's retention");
  } else {
    console.log(`  server started            ${ago(lastStart)}`);
    console.log(`  fetchers last registered  ${lastFetcher ? ago(lastFetcher) : "never"}`);

    if (!lastFetcher || lastFetcher < lastStart) {
      console.log("  → no fetchers on this server process: nothing is being fetched");
      problems.push(
        "the kiosk browser predates the running server, so the calendar module "
        + "never registered its fetchers — reload the browser"
      );
    }
  }

  // Only the running server's errors describe the wall now. deploy.sh restarts
  // magicmirror right before this runs, so an error from the process it
  // replaced is history: printed as such, never as the current state.
  const hourOfErrors = journal(["--since", "-1h"]).filter((line) => line.includes("Calendar Error"));
  const sinceStart = (line) => {
    const when = new Date(line.split(" ")[0]);
    return !lastStart || Number.isNaN(when.getTime()) || when >= lastStart;
  };
  const currentErrors = hourOfErrors.filter(sinceStart);
  const earlierErrors = hourOfErrors.filter((line) => !sinceStart(line));

  if (currentErrors.length > 0) {
    console.log(`\n${currentErrors.length} calendar error(s) since the server started, most recent:`);
    console.log(`  ${maskUrls(currentErrors.at(-1))}`);
  }

  if (earlierErrors.length > 0) {
    console.log(`\n${earlierErrors.length} calendar error(s) earlier in the hour, before this server started, most recent:`);
    console.log(`  ${maskUrls(earlierErrors.at(-1))}`);
  }

  // -------------------------------------------------------------------------
  console.log("");

  if (problems.length > 0) {
    console.log("NOT SYNCING:");
    for (const problem of problems) console.log(`  - ${problem}`);
    return 1;
  }

  if (feedsDown.length > 0) {
    console.log("The wall is fine; these feeds are not answering it:");
    for (const feed of feedsDown) console.log(`  - ${feed}`);
    console.log("It keeps showing the last copy of each and picks them up when they return.");
    return FEED_DOWN;
  }

  console.log("Calendar sync looks healthy.");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
