#!/usr/bin/env node
"use strict";

/*
 * Offline checks for the last good copy of each calendar feed.
 *
 * They run against a stand-in with the parts of MagicMirror's calendar module
 * the copy relies on, answering in the same order: events in, broadcast, and
 * only then the checksum. The cases worth guarding are the ones that would
 * lose a calendar or make one up: a feed that is down wiping its own copy, a
 * copy outliving a real answer, a copy saved as though it were one.
 *
 *   node scripts/check-calendar-memory.js
 */

const fs = require("node:fs");
const path = require("node:path");

const CalendarMemory = require("../modules/StatusLine/lib/calendar-memory.js");

let failures = 0;

function check (name, condition, detail = "") {
  if (condition) {
    console.log(`  ok    ${name}`);
    return;
  }

  failures += 1;
  console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ""}`);
}

const HOME = "https://cloud.example.com/home?token=not-a-real-token";
const WORK = "https://booking.example.com/work";

function storage (initial = null, { full = false } = {}) {
  let value = initial;

  return {
    writes: 0,
    getItem () { return value; },
    setItem (key, next) {
      if (full) {
        throw new Error("QuotaExceededError");
      }
      value = next;
      this.writes += 1;
    }
  };
}

function calendar (...urls) {
  return {
    config: { calendars: urls.map((url) => ({ url })) },
    calendarData: {},
    broadcasts: [],
    broadcastEvents () {
      this.broadcasts.push(Object.values(this.calendarData).flatMap((feed) => (feed.events || []).map((e) => e.title)));
    },
    answer (url, titles, checksum) {
      this.calendarData[url] ||= { events: null, checksum: null };
      this.calendarData[url].events = titles.map((title) => ({ title, startDate: "1", endDate: "2", description: "long" }));
      this.broadcastEvents();
      this.calendarData[url].checksum = checksum;
    }
  };
}

function run () {
  console.log("\nCalendar memory checks\n");

  const store = storage();
  const before = calendar(HOME, WORK);
  before.answer(HOME, ["Piano lesson"], 11);
  before.answer(WORK, ["Intro call"], 22);
  CalendarMemory.save([before], store);

  {
    const after = calendar(HOME, WORK);
    const restored = CalendarMemory.restore(after, store);

    check(
      "after a restart every feed is drawn from its copy, in one broadcast",
      restored === 2 && JSON.stringify(after.broadcasts) === '[["Piano lesson","Intro call"]]',
      JSON.stringify(after.broadcasts)
    );

    after.answer(HOME, ["Dentist"], 33);
    check(
      "a feed's own answer replaces its copy; the one still down keeps its events",
      JSON.stringify(after.broadcasts.at(-1)) === '["Dentist","Intro call"]',
      JSON.stringify(after.broadcasts)
    );

    CalendarMemory.save([after], store);
    const again = calendar(HOME, WORK);
    CalendarMemory.restore(again, store);
    check(
      "a feed down across two restarts is still there after the second",
      JSON.stringify(again.broadcasts) === '[["Dentist","Intro call"]]',
      JSON.stringify(again.broadcasts)
    );
  }

  {
    const late = calendar(HOME, WORK);
    late.answer(HOME, ["Fresh"], 44);
    CalendarMemory.restore(late, store);
    check("a feed that has already answered is not overwritten by its copy", late.calendarData[HOME].events[0].title === "Fresh");
  }

  {
    const s = storage();
    const cal = calendar(HOME);
    cal.answer(HOME, ["Only one"], 1);
    CalendarMemory.save([cal], s);
    cal.answer(HOME, [], 2);
    CalendarMemory.save([cal], s);
    const after = calendar(HOME);
    check("a feed emptied on purpose stays empty", CalendarMemory.restore(after, s) === 0);
  }

  {
    const s = storage();
    const cal = calendar(HOME);
    cal.answer(HOME, ["Same"], 5);
    CalendarMemory.save([cal], s);
    CalendarMemory.save([cal], s);
    check("an unchanged answer is not written again", s.writes === 1, `writes=${s.writes}`);
    check("neither a url nor a description is stored", !/example\.com|token|long/.test(s.getItem()), s.getItem());

    const other = calendar(WORK);
    other.answer(WORK, ["Call"], 6);
    CalendarMemory.save([cal, other], s);
    check("two calendar modules keep both their feeds", CalendarMemory.restore(calendar(HOME, WORK), s) === 2);

    CalendarMemory.save([calendar(WORK)], s);
    check("a feed taken out of the config is forgotten", CalendarMemory.restore(calendar(HOME), s) === 0);
    check("and the one still configured is kept", CalendarMemory.restore(calendar(WORK), s) === 1);
  }

  {
    const kept = store.getItem();
    const full = storage(kept, { full: true });
    const cal = calendar(HOME, WORK);
    cal.answer(HOME, ["Too big"], 99);
    check("full storage keeps the copy it had and does not throw", CalendarMemory.save([cal], full) === false && full.getItem() === kept);
  }

  for (const [what, value] of [["nothing", null], ["damaged", "{\"version\":1,"], ["a newer format", "{\"version\":2,\"feeds\":{}}"], ["null feeds", "{\"version\":1,\"feeds\":null}"]]) {
    const cal = calendar(HOME);
    check(`${what} stored restores nothing and breaks nothing`, CalendarMemory.restore(cal, storage(value)) === 0 && cal.broadcasts.length === 0);
  }

  check("a calendar module without these internals is left alone", CalendarMemory.restore({ config: { calendars: [{ url: HOME }] } }, store) === 0);

  check(
    "only the wall's own browser keeps copies",
    CalendarMemory.isWall("127.0.0.1") && CalendarMemory.isWall("localhost") && !CalendarMemory.isWall("192.0.2.10") && !CalendarMemory.isWall("wall.example.com")
  );

  /* The kiosk opens loopback; if that ever changes, the copies stop silently. */
  const kiosk = fs.readFileSync(path.join(__dirname, "../system/bin/calendar-kiosk"), "utf8");
  const host = /^URL="http:\/\/([^:"]+)/m.exec(kiosk)?.[1];
  check("the kiosk's address counts as the wall", CalendarMemory.isWall(host), `host=${host}`);
}

run();

console.log(
  `\n${failures === 0 ? "All checks passed." : `${failures} check(s) failed.`}\n`
);

process.exit(failures === 0 ? 0 : 1);
