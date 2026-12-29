/*
 * The last good copy of each calendar feed.
 *
 * MagicMirror keeps a feed's events in memory and nowhere else. While both the
 * server and the page stay up, a feed that stops answering costs nothing: the
 * grid keeps what it last fetched. Restart either one during the outage -- an
 * upgrade, a power cut -- and that calendar was simply gone, month grid and
 * schedule both, until the feed came back. Feeds here have been down for days.
 *
 * So the wall's browser keeps the last answer from each feed and gives it back
 * to the stock calendar module when the page loads. It goes in where a fetched
 * answer would, which means everything downstream (grid, schedule, live header)
 * sees one ordinary list, and the feed's own next answer replaces it whole. The
 * status line goes on saying the feed is down: that is still true.
 *
 * Only the wall's own browser does this. The page is open to the whole LAN,
 * and somebody else's laptop has no business keeping the household's calendar
 * after the tab is closed.
 *
 * `calendarData` and `broadcastEvents` belong to MagicMirror's calendar
 * module. If an upgrade renames them this does nothing, and the wall is back to
 * how it was; check-calendar-memory.js runs it against the shape in use.
 */

const CalendarMemory = {

  KEY: "secondbrain.calendars",
  VERSION: 1,

  isWall (hostname) {
    return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
  },

  /* A feed's url carries its private token, so copies are filed under a hash of it. */
  id (url) {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;

    for (let i = 0; i < url.length; i++) {
      const c = url.charCodeAt(i);
      a = Math.imul(a ^ c, 2654435761);
      b = Math.imul(b ^ c, 1597334677);
    }

    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);

    return (b >>> 0).toString(16).padStart(8, "0") + (a >>> 0).toString(16).padStart(8, "0");
  },

  /* What is stored, or an empty store for anything missing, damaged or newer. */
  read (storage) {
    try {
      const stored = JSON.parse(storage.getItem(this.KEY));

      if (stored?.version === this.VERSION && stored.feeds && typeof stored.feeds === "object") {
        return stored.feeds;
      }
    } catch {
      /* Damaged, or storage switched off. Either way there is no copy. */
    }

    return {};
  },

  urls (calendar) {
    return (Array.isArray(calendar?.config?.calendars) ? calendar.config.calendars : [])
      .map((feed) => feed?.url)
      .filter((url) => typeof url === "string" && url.length > 0);
  },

  /*
   * Give the calendar module the copy of every feed that has not answered yet.
   * The checksum stays null, as it is before a first answer, so that answer is
   * always taken and save() never mistakes a copy for one. Returns how many
   * feeds were filled in.
   */
  restore (calendar, storage) {
    if (!calendar?.calendarData || typeof calendar.broadcastEvents !== "function") {
      return 0;
    }

    const feeds = this.read(storage);
    let restored = 0;

    for (const url of this.urls(calendar)) {
      const events = feeds[this.id(url)]?.events;

      if (calendar.calendarData[url]?.events || !Array.isArray(events) || events.length === 0) {
        continue;
      }

      calendar.calendarData[url] = { events, checksum: null };
      restored += 1;
    }

    if (restored > 0) {
      calendar.broadcastEvents();
    }

    return restored;
  },

  /*
   * Keep every feed that has answered since the page loaded. One that has not
   * keeps the copy it had, and one no longer in the config is dropped, which is
   * why this takes every calendar module at once. Writes only when an answer
   * changed. Returns whether it wrote.
   */
  save (calendars, storage) {
    const before = this.read(storage);
    const after = {};
    let changed = false;

    for (const [calendar, url] of calendars.flatMap((c) => this.urls(c).map((u) => [c, u]))) {
      const id = this.id(url);
      const { events, checksum } = calendar.calendarData?.[url] || {};
      const answered = Array.isArray(events) && checksum !== null && checksum !== undefined;

      if (answered && before[id]?.checksum !== checksum) {
        /* Nothing on the wall shows a description, and they are most of the bytes. */
        after[id] = { checksum, events: events.map((event) => ({ ...event, description: "" })) };
        changed = true;
      } else if (before[id]) {
        after[id] = before[id];
      }
    }

    if (!changed && Object.keys(before).every((id) => after[id])) {
      return false;
    }

    try {
      storage.setItem(this.KEY, JSON.stringify({ version: this.VERSION, feeds: after }));
      return true;
    } catch {
      /* Full or switched off: the previous copy is still there. */
      return false;
    }
  }
};

/*************** DO NOT EDIT THE LINE BELOW ***************/
if (typeof module !== "undefined") {
  module.exports = CalendarMemory;
}
