# Architecture

## The whole system in one picture

```
   Gmail IMAP ─┐
  Proton Bridge ┼─► lib/sources.js ──► node_helper.js ──socket──► MMM-SecondBrain.js
  Transmission ─┘      (polling,          (schedule,               (render)
                        parsing,           sanitise)
                        merging)
                           │
                           ▼
              /var/lib/magicmirror-secondbrain/
                    package_state.json
```

MagicMirror splits every module in two. `node_helper.js` runs in the server
process and may touch the network and disk. `MMM-SecondBrain.js` runs in the
kiosk browser and may not. They talk over socket notifications.

## The poll cycle

1. The browser sends `SECOND_BRAIN_CONFIG` on load, retrying every 10s until the
   backend answers.
2. `node_helper` clamps the interval to a **60s floor** and starts its timer. It
   owns the schedule — a `SECOND_BRAIN_REFRESH` from the browser is a hint that
   gets ignored if the last poll was recent.
3. Before polling anything, `cachedItems()` reads `package_state.json` and
   publishes the remembered shipments. See
   [Why the panel renders twice](#why-the-panel-renders-twice).
4. Each tick calls `pollAll(configDir, options, log)`, which runs the three
   sources concurrently, each under its own **120s deadline** — neither a dead
   source nor a hung one can take down the others. See
   [Why each source has a deadline](#why-each-source-has-a-deadline).
5. Package results are merged with persisted state, stale ones pruned.
6. Items are sorted by priority, then recency, and capped **per category** so a
   busy inbox cannot crowd out a shipment or a download. `pollAll` and the
   cached render share this step (`present()`), so the early paint is exactly
   what the poll will produce.
7. `SECOND_BRAIN_UPDATE` goes to the browser, which diffs against the last
   payload and skips the DOM update when nothing changed. Without that the wall
   visibly flashes on every poll.

### Why the panel renders twice

The frontend hides itself until its first update, and the first poll takes as
long as its slowest source. Measured against the journal that window ran from 18
seconds to **over four minutes** — during which the panel is invisible, nothing
is logged, and a slow Gmail is indistinguishable from a module that failed to
start. It has been mistaken for a broken deploy.

So the cached render goes up first. It reads only — no network, no write — so it
cannot disturb the state the real poll is about to merge, and it is published
**only before the first poll of a process**: the browser re-sends its config on
resume, and only packages are cached, so a later cached publish would knock
mail, Voice and downloads off the wall until the next poll.

Every publish now logs how long its poll took, because a four-minute poll and a
two-second one used to log the same line.

### Why each source has a deadline

`pollNow()` returns immediately while a poll is in flight, so a source that never
answers does not just lose its own results — it stops the wall publishing
**anything**, and logs nothing while it does. On 2026-08-07 that cost 23.8
minutes of silence between two publishes, and the only clue in the journal was
the gap itself.

Texts pay for this and packages do not. A shipment is remembered in
`package_state.json` and loses nothing to a stall; a Google Voice card lives 60
minutes from the moment the message arrives, so a long enough blackout means a
text is never seen at all. The wall keeps publishing its unchanged package count
throughout, which is why the symptom reads as "texts stopped working".

So each source races a deadline (`DEFAULT_SOURCE_TIMEOUT_MS`, 120s, floored at
30s). It bounds a hang; it is not a latency target — a normal poll takes about
45s and the slow tail reaches three minutes, so a tighter deadline would spend
its time abandoning sources that were about to succeed.

Three consequences worth knowing:

- A source that misses the deadline is **abandoned, not cancelled** — ImapFlow
  has no abort hook. Its own `finally` closes the session whenever it finishes,
  and only `pollAll` writes state, so a straggler has nowhere to put its results.
- Because abandoned sessions can break with nobody awaiting them, both IMAP
  clients get an `error` listener (`survivesAsyncErrors`). Node turns an `error`
  event with no listener into an uncaught exception, which would kill the helper.
- Voice, mail and downloads have no persistence anywhere, so a timed-out source
  **replays its last answer** for up to 5 minutes rather than letting its cards
  blink off the wall and back on. Packages are excluded from that replay: they
  already survive a missing source, and replaying them would refresh
  `lastSeenAt` as though the mail had been seen again.

The one network call that runs *only* when a text exists — the Nextcloud contacts
lookup — sits inside this same path, so `loadContacts` backs off on failure as
well as on success. Without that, `expiresAt` stayed in the past and every voice
message in the scan retried the full CardDAV discovery.

### Why the 60s floor exists

Every poll opens a fresh IMAP session per account: connect, list, search, fetch,
logout. The config previously asked for 3000ms *and* the frontend ran its own
timer on top, giving roughly a poll every 1.5s. That is a reliable way to get an
account throttled or temporarily locked. The floor is enforced in
`node_helper.js`, not trusted to config.

The browser's config message does not count as a request to poll. MagicMirror
calls `resume()` on every `show()`, and the frontend shows itself on every update
that changes a card. Its `resume()` then sends the config again. Until 2026-09-26
that config started a poll on the spot, so every poll that changed a card
started the next one straight away. A download's rate changes on every poll. On
the wall, from midnight to 07:06 that morning, this meant a Gmail and Proton
login every seven seconds. Now a config inside the interval gets the last
answer re-sent instead, and the poll timer is only restarted when the interval
itself changes.

Nothing pushed to the wall polls either. `POST /secondbrain/webhook` and its
`DELETE` used to call `pollNow()` to get the card up at once, so every request
was a full set of mailbox logins and a script posting every few seconds walked
straight past the floor. Now the route swaps the webhook cards into what the
last full poll published (`refreshWebhooksNow`), sends that only if it
changed, and leaves the poll time and status as the poll left them, the way the
backup refresh does. Before the first full poll there is nothing to swap into,
and that poll picks the cards up. `check-webhook.js` counts IMAP logins across
a run of posts and deletes and fails on one. The route needs the token in
`webhook.json`, because like the page it answers the whole LAN; see
`lib/webhook.js`.

## Priorities

Higher wins. Ties break toward the more recent item.

| Priority | Kind | Source |
|---|---|---|
| 100 | `voice` | Google Voice — calls, texts, voicemail; ito texts from a person, for 2 h |
| 98 | `nextcloud` | Talk, for an hour |
| 96 | `voice` | ito texts from a short code or a named sender, for 2 h |
| 95 | `package` | shipments |
| 90 | `warning` | Transmission errors; backup problems and silence, for as long as they last |
| 85 | `nextcloud` | calendar and task reminders, for 30 min |
| 85 | `warning` | a backup holding a big delete for your OK, while the sender reports it |
| 80 | `nextcloud` | shares, comment mentions, Deck, announcements, for 12 h |
| 78 | `email` | Proton wall label, for 12 h from a person or 30 min from a machine |
| 75 | `email` | Gmail important mailbox, the same |
| 60 | `nextcloud` | anything else the server says, for 30 min |
| 60 | `warning` | other backup notices (skipped files, moved to trash, a check), while reported |
| 45 | `download` | active torrents |
| 44 | `download` | a backup backlog uploading |
| 40 | `download` | backup backlogs waiting their turn |
| 35 | `download` | recently finished |

Each category has its own display limit (`maxItems`, `maxPackageItems`,
`maxDownloadItems`), so these priorities order *within* a section rather than
competing for one shared list.

## Sources

**Gmail** (`pollGmail`) — three separate scans per account: unread mail in a
dedicated label (default `Wall-Display`), Google Voice notifications in the
inbox, and package mail in All Mail.

A configured mailbox name is resolved first and IMAP special-use is the
fallback, not the other way round — special-use still covers Gmail localising
its visible folder names, but resolving it first meant an explicit
`packageMailbox` was silently ignored.

Google Voice cards expire on `voiceDisplayMinutes` (default 60) regardless of
which of the two scans found them. `voiceMaxAgeMinutes` only sets how far back
the inbox scan looks, and is raised to the display window if it is shorter. A
text picked up from the important mailbox previously had no age limit at all
and sat on the wall until it was read for real.

**Proton** (`pollProton`) — talks to the local Proton Mail Bridge on
`127.0.0.1:1143`, not to Proton directly. The bridge must be running. Two
scans per account: unread mail in a dedicated label (`importantMailbox`,
default `Labels/Wall-Display`, which is how Bridge shows a Proton label called
Wall-Display), and package mail in All Mail (`packageMailbox`). With no such
label, Proton puts shipments on the wall and no other mail, and says so once
in the journal. Until 2026-10-23 the mail cards read All Mail, so every unread
mail went up: 158 cards in a fortnight, all newsletters, receipts and notices.

**How long a mail stays.** Unread is necessary but not enough. Every mail card,
from Proton's wall label or Gmail's, comes down a set time after the mail
arrived, and that time depends on who sent it. `sortMail` reads the sender, the
subject and a handful of headers (`Auto-Submitted`, `Precedence`, `List-*`,
`Feedback-ID`, the marks of SES, SendGrid, Mailgun and Mandrill). A person's mail
stays 12 hours (`personMailMinutes`). A machine's mail stays 30 minutes
(`automatedMailMinutes`). That covers confirmations, receipts, reminders, codes,
invitations and newsletters. Opening a mail still takes it down at the next
poll. When unsure, the sort calls it a machine, because the two mistakes cost
different amounts: a person taken for a machine loses the rest of their half
day, and a machine taken for a person is an appointment confirmation left up
all day. Each card writes one journal line when it first goes up: the sender's
domain, what the sort took it for, and when it comes down. The subject is never
logged. Before 2026-09-26, unread was the only rule, and a Proton appointment
confirmation stayed on the wall for a day.

Proton's wall label fetches only those header fields, never a body. It reads the
25 newest unread mails so that expired ones give their places to older live ones. Gmail's
wall label already fetches whole messages for the preview line, and its headers
come from those.

**Transmission** (`pollTransmission`) — RPC, including the 409 session-id
handshake the protocol requires on first contact.

**Nextcloud** (`pollNextcloud`) — the notifications app's OCS endpoint
(`/ocs/v2.php/apps/notifications/api/v2/notifications`), with the same base
URL, user and app password as the contacts lookup, from
`nextcloud-notifications.json`. Reading notifications dismisses nothing; one
goes when it is dismissed in Nextcloud, and its card goes at the next poll.

How long a notification stays, and where it ranks, comes from the app that
raised it, never its wording, because Nextcloud translates every subject. Talk
(`spreed`) gets a text's hour. A person's doing — `files_sharing`, `comments`,
`deck`, `announcementcenter` and the like — gets a person's mail's 12 hours.
A `dav` reminder fires when it is time to go and the event is already on the
rail, so it gets 30 minutes, and so does anything else — including
`admin_notifications`, which is what `occ notification:generate` and the push
self-test post as. Until 2026-10-25 that counted as a person, and a test
notification stayed up for 12 hours. `conversationMinutes`,
`personMinutes`, `reminderMinutes` and `machineMinutes` override them. Nextcloud's
own news feed, the welcome and survey prompts, and Nextcloud Mail never go up
(mail reaches the wall only through a wall label); `ignoreApps` adds more.
Several notifications about one thing, such as three mentions in one Talk
conversation, make one card showing the newest. The card id is a digest,
because an object id can be a Talk room token, which is a public room's join
link. While the server reports the user as Do Not Disturb, no Nextcloud card
goes up, and the journal says so once when it starts and once when it ends.

**Backups** (`pollBackups`, `lib/backups.js`) — the only source the wall does
not fetch. A backup server pushes a JSON report over SSH every few minutes to
`secondbrain-backup`, an account whose every login sshd forces into
`system/backup-report/secondbrain-backup-receive`, which caps the size and
replaces `/var/lib/secondbrain-backup/report/report.json` whole. The poll reads
that file, keeps only the fields it knows, and cuts every string to length.
The wall holds no credential for the backup server and opens no port for it;
`enable-backup-report` sets the account up from an address and a public key
given on the command line, so neither is in this repo.

More than one sender can report. By default the wall reads two files: cloud's,
above, and `/var/lib/protonmusic/report/report.json`, which this machine's
music sync (proton-music, not in this repo) writes locally. `reportPaths` in
`backups.json` replaces that list (`[{ "path": ..., "name": ... }]` or plain
paths); the older `reportPath` still moves only the first. Each file is read,
judged for staleness and sanitized on its own, then their jobs are shown
together, so one outage on both machines is still one card. A file never
written is no sender yet, not a problem; one that is there but can't be read
counts as a failure and shows no card. A sender gone silent gets its own card
("No word from the music backup"); cloud's keeps its old id and title, and with
the music report absent the wall shows exactly what it did with one report.
Jobs on different machines upload at the same time, so each running job gets
its own Transfers card.

Nothing goes up while the backups are caught up, or for a run that finds
nothing to send. A backup uploading is a Transfers card at any size, even six
files, whose bar is the whole backlog's progress, not the current run's, so it
survives the sender splitting a days-long upload into turns. Its rate and ETA
wait until the backlog has uploaded something, because the sender's last rate
belongs to the previous backlog. Big backlogs waiting their turn (over 1 GB or
1,000 files, `showFromGB` and `showFromFiles`) share one card; a few files left
between runs are not worth one. A backlog that finishes shows nothing: the card
goes at the next refresh, because a backup that worked is the expected state,
not news. The backup cards are re-read every 3 seconds (`refreshBackups`, run
by `node_helper.js`), not once per full poll: the report is a local file, one
photo uploads in ten or twenty seconds, and a minute-long poll would look
while nothing was happening. That refresh polls no mailbox: it swaps the backup
cards into what the last full poll found, publishes only if they changed, and
leaves the poll time and the status line as that poll left them. A problem the sender reports, or
pending files with nothing uploaded for 6 hours, is a warning that stays for as
long as it is true: one card per kind of problem, naming every job that has it,
so a network outage is one card rather than four. When no report has arrived
for 20 minutes the wall says so and shows nothing older, because a bar frozen at
41% reads as an upload in progress. Staleness goes by when the file arrived, on
the wall's clock, not by the sender's timestamp. `backups.json` changes any of
these thresholds or the report path; without it the source is on, and off until
the first report arrives. The status line reads `BACKUP OK`, `BACKUP 3/4` when
one of four jobs has a problem, or `BACKUP DOWN` when the reports stop.

A job can also carry `notices`: what the sender wants seen that isn't a
failure. `held` (a big delete waiting for an OK), `skipped` (files it can't
back up), `trashed` (a big delete moved to Drive's trash), `checked` (what a
check fixed) and `listing` (it can't see everything); other kinds are dropped,
as are repeats and any past four per job. Each is a quieter warning card, shown
for as long as the sender keeps it in its report, even beside a problem on the
same job, and none counts against the status line.

**ito** (`pollIto`, `lib/ito.js`) — texts from an Android phone running
[ito](https://github.com/bouliehaan/ito), and the other source the wall does
not fetch. The phone POSTs its whole list of unanswered conversations to
`/secondbrain/ito` on the wall's own port whenever it changes and every ten
minutes: who, how many, when, and the ito group, never the text itself. A
report replaces the last one, so a text read or answered on the phone or the
Mac is simply missing from the next report and its card goes. Each report is
signed with HMAC-SHA256 under a 32-byte key that `enable-ito` writes to
`ito.json` and prints for the phone; the route refuses anything unsigned, more
than five minutes off the wall's clock, or no newer than the last report it
took, answers 403 with the reason, and reads the key on every report, so
setting it up needs no restart. The report is kept in memory only: after a
restart the cards are back with the phone's next report. Accepting one swaps
the ito cards into what the last full poll found and publishes at once
(`refreshIto`, the same swap the backup refresh does), so a text never costs a
mailbox login. A person's text stays two hours from when it arrived
(`textMinutes`), and so does a short code's or a named sender's
(`machineMinutes`), ranked above every mail, notification and warning, below
only a person's text and Talk. Until 2026-11-21 that was half an hour at 70,
below mail, and an office's appointment cancellation lost its place on a full
wall to a day-old shipping notice.

All mailboxes are opened `readOnly: true`. Without it, fetching sets `\Seen` and
the mirror marks real mail as read merely by displaying it.

### Gmail's SEARCH problem

Gmail has been observed returning no UIDs for a time-based `SEARCH` even when
matching messages plainly exist. `fetchRecentSummaries` works around it by
scanning a bounded window of the newest sequence numbers and filtering by
timestamp locally. This also bounds the work per poll, which an open-ended
search does not.

## Package tracking

The part with the most subtlety, because retail email is adversarial by
accident.

**Finding candidates.** `fetchPackageEmails` scans the newest slice of All Mail
and keeps messages whose sender or subject suggests an order. Envelope-only at
first; bodies are fetched for survivors only.

**Parsing.** `extractPackageInfo` tries three shapes in order — storefront order
mail, Amazon, then a bare carrier notification — and returns `null` for refunds,
cancellations and digital receipts.

**Amazon mail is judged by its footer and its identity, never its subject.**
Amazon's marketing uses delivery language on purpose ("Have your medication
delivered, just like everything else" went up as a delivered package), so no
phrase list can tell an advert from a shipment. Two structural rules do it
instead. Any Amazon mail with an unsubscribe link, a `List-Unsubscribe` header,
or "Did you find this information helpful?" in either its plain or its HTML
part is not a shipment. Every other one needs an Amazon order number or a
carrier tracking number, or it makes no card, however good its subject sounds.
After a successful scan, legacy `package:amazon:unknown-*` entries from the
old subject-only parser are discarded so a previously stored advert disappears
on the next poll.

### Every status has to be earned

The status shown on a card is read from the subject line, which is a blunt
instrument, so the design question is not how often it is right but **how it is
wrong**. Two rules, both bought with real mistakes:

**Nothing is assumed.** `Ordered` used to be the fallback in `deliveryStatus()`,
which made it the one status nobody had to earn: any subject the phrase lists
did not recognise became a confident claim that a purchase had been made. Telling
someone they bought something they did not is the most alarming way for this to
be wrong — worse than showing no status at all. Every stage in `DELIVERY_STAGES`
must now be stated outright, and anything else reports `UNKNOWN_STATUS`
("Update"), which claims nothing and invites a look at the inbox.

**Negation is honoured.** `includes("delivered")` also fires on "will be
delivered tomorrow" and on "undelivered", and `includes("shipped")` on "has not
shipped yet". Phrases are matched on word boundaries, and a match is discarded
if a negator sits within two words in front of it — enough for "will *be*
delivered" and "has not *yet been* delivered", not enough to reach across
punctuation, so "Do not reply — your package has shipped" still reads as
shipped.

The stage table is still a list of strings somebody wrote, and Amazon will
invent new ones. The point of these two rules is that the failure mode when that
happens is a card reading "Update" rather than a card telling you something
untrue.

**Tracking numbers are matched twice, never against raw MIME.** Matching the raw
source means matching base64 attachment payloads, which will happily yield a
UPS-shaped string that appears nowhere a human can see. So both passes run over
the *decoded* body:

- a **strict** pass over readable text, requiring punctuation or a string edge
  on both sides
- a **relaxed** pass over the whitespace-stripped copy, which is the only way to
  catch a number the sending client wrapped across two lines — guarded so it
  cannot match inside a longer digit run

A bare 12- or 15-digit run is only treated as FedEx if the message actually says
"FedEx". Account numbers are the same shape.

**Identity must be stable.** A message with no order number is keyed by a digest
of sender, subject and date. Keying it randomly — as an earlier version did —
mints a new id every poll, which means duplicate cards and a state file that
grows forever.

**Merging.** One shipment is announced several times (ordered → shipped → out
for delivery), often under different identifiers. `deduplicate` collapses them
by id, tracking number, or order number, keeping the newest status while
inheriting the best title and any identifiers the other messages carried.

**Persistence.** Retailers stop mentioning a shipment once delivered, so state
outlives the mail. `package_state.json` lives in `stateDir`
(`/var/lib/magicmirror-secondbrain`) — *not* beside the module, which the
service user cannot write. An unwritable directory degrades to in-memory with
one warning rather than one per poll.

**State must expire.** Every cached package carries a `lastSeenAt`, refreshed
whenever a message in the current scan still describes it. An entry is dropped
when it is delivered and older than 48h, when nothing has mentioned it for 6h,
or when it is 10 days old whatever its status. Without the middle rule an order
that never produced a delivery mail — most of them — stayed cached forever and
was republished on every poll, which is why archiving the mail never cleared
the card.

The forget-pass only runs if some account actually read its package mailbox.
`fetchPackageEmails` returns `null` on failure rather than `[]` precisely so
that "the mailbox is empty" and "the mailbox could not be read" stay
distinguishable; otherwise one outage longer than 6h would erase every shipment.

`lastSeenAt` is stripped before the payload reaches the browser. It changes
every poll, and the frontend skips its DOM update by comparing the serialised
payload against the previous one — a field that always differs would defeat
that and flash the wall once a minute.

**Two different expiries, and only one of them ends up mattering.** Bounding the
state file stops a card outliving its *mail*. It does nothing about a card
outliving its *usefulness*, because while the mail is still inside the scan
window every poll simply rebuilds the card from that same message and refreshes
its `lastSeenAt`. Expiring the cached entry is futile in that window.

So the rule that actually retires a shipment is a display filter.
`deduplicate` keeps the newest message for a shipment, so `timestamp` is the
age of the latest news about it and `status` is what that news said, and
`pruneStalePackages` gives each status its own window (`PACKAGE_DISPLAY_HOURS`):

| Latest news | Stays |
|---|---|
| Delivered | 2 h |
| Delivery attempted | 24 h |
| Out for delivery | 12 h, and never past midnight |
| Delayed | 12 h |
| Shipped | 6 h |
| Ordered, Update | 1 h |

A delivery is a thing to go and fetch. A failed attempt needs somebody to act.
"Shipped" only says something is coming, and the out-for-delivery mail puts the
card back up. Until 2026-10-24 every status got the same 36 hours
(`packageStaleAfterHours`), and Delivered was also kept to midnight, so a parcel
delivered at nine in the morning was on the wall all day. `packageStaleAfterHours`
is now only a ceiling: it can shorten these windows, never lengthen one.

**Archiving.** The default package mailbox is All Mail, which by definition
still holds archived mail, so archiving an order does not remove it from the
scan and is not a way to dismiss a card. Point `packageMailbox` at `INBOX` if
you want it to be — that setting is honoured now that a configured name beats
special-use.

## Configuration

| Where | What |
|---|---|
| `config/config.js` | dashboard layout, module list — deployed whole |
| `config/secondbrain/*.example.json` | credential templates |
| `/etc/magicmirror-secondbrain/` | the real credentials, on the mirror only |
| `/etc/magicmirror-secondbrain/samo.json` | samo API token; absent means Now Playing is off |
| `/etc/magicmirror-secondbrain/nextcloud-notifications.json` | Nextcloud app password; absent means no Nextcloud cards |
| `/var/lib/magicmirror-secondbrain/` | runtime state, owned by `calendar-display` |

Real credentials are gitignored and never leave the mirror.

## Now Playing

```
  samo-server ──► NowPlaying/lib/samo-client.js ──► node_helper.js ──socket──► NowPlaying.js
  (loopback)          (fetch, artwork,               (10s schedule,              (render)
  BBC / Composer ──►   caching)                       change detection)
  (schedules)               │
                            ├──► lib/now-playing.js   (pure: snapshot → card)
                            └──► lib/up-next.js       (pure: card + programme → the rows under it,
                                                       obligations → the covers of what is due)
```

A separate module from `MMM-SecondBrain`, deliberately. The two share a wall and
nothing else:

- **Different cadence.** Now Playing polls every 10s; the mail sources are
  floored at 60s because each poll opens a fresh IMAP session. Folding this in
  would either show finished tracks or get the mail accounts throttled.
- **Different blast radius.** They are separate node helpers with separate
  timers, so a stalled IMAP source cannot freeze the radio card, and a stopped
  samo-server cannot delay a text message. The failure this avoids is documented
  above under [Why each source has a deadline](#why-each-source-has-a-deadline).
- **Different lifecycle.** A notification is an event with an expiry. Now Playing
  is a status: it has no age, no priority, and no place in the per-category caps.

### Why the helper does not wait for the browser

The helper starts polling the moment the server starts, on its defaults; the
browser's `NOW_PLAYING_CONFIG` adjusts it rather than starting it. The browser
sends that message once, when its page loads, and a helper that waited for it
came back from any server restart idle — no poll, no error, and a wall holding
the last card it was sent. `needrestart` bounces the service after
`apt upgrade`; on 2026-09-10 that left the same song up for twelve hours.

The same message is also answered even when the answer has not changed. The
identical-payload check that keeps cover art off the socket between polls would
otherwise leave a freshly loaded page showing nothing until the next track.

### Where the answer comes from

samo-radio is a headless player daemon holding the sound card open, tuned to a
Samo channel or an internet station, and falling back to that station when a
cast queue runs out. It reports a complete status snapshot — never a delta — and
samo-server passes it through at `GET /api/v1/samo-radio/devices`, state
included, so one request answers everything.

The daemon refreshes its own channel metadata every 10 seconds by asking
samo-server (`/api/v1/channels/{id}/now` for a channel, the station record's ICY
`nowPlaying` for internet radio). That is why the wall polls at 10s: it is
exactly as fresh as the answer can be, and faster returns the same bytes.

### What the card decides

`lib/now-playing.js` is a pure function from snapshot to card and holds every
judgement worth testing. The rules it encodes:

| Situation | Headline | Why |
|---|---|---|
| Channel with a track | the track | the station is what you set; the track is what you cannot know |
| Channel between items | the channel name | better than an empty card for the few seconds it lasts |
| Station with a programme | the programme | real information the stream volunteered |
| Station echoing its own name | the station | that is not a track, and saying so beats inventing one |
| Cast queue | the item | already resolved by the API layer |

Two behaviours are ported from the samo client's own
`mobile-radio-metadata.ts`, so the wall and the phone disagree as little as
possible: the redundant-station-label test, and preferring a parsed artist over
a split of the raw ICY line.

### Artwork, and why it is fetched server-side

The picture is samo's decision, not the wall's. Samo resolves it for every kind
of item before it reaches the device — the song's cover, the show's, the cover
of the track a relayed station is playing, or failing all of that the station's
own logo — and the device state carries the URL as `channel.artworkUrl`. The
wall's only job is to turn that URL into bytes, at `?width=256` for samo's own
paths and untouched for anything hosted elsewhere. The one lookup that still
walks the channel's `itemRef` into the catalog is for the album line and, for
an episode, when the feed published it (`publishedAt`, kept as one ISO instant
whatever offset the feed wrote), neither of which exists anywhere else; it only
supplies a picture when samo named none, which a current samo never does. An
episode cast from a phone gets the same lookup for the date alone. The browser
decides how to write it — the time when that was today, the date otherwise —
and redraws the card at midnight so that "today" stays true through an
episode that crosses it.

Samo spells its own URLs two ways, and both are recognised by the `/api/v1/`
prefix rather than by origin: a channel item carries a bare path, and a
station's uploaded cover arrives absolute, built from whatever address the radio
daemon paired through — the LAN address, typically, while the wall talks over
loopback. Matching on origin would fetch samo's own cover without the token and
get a 401 for it.

The one item samo names no picture for is a station or channel cast to the
device as a queue item rather than tuned: it arrives as a one-item queue
carrying a name and a stream URL and nothing else, and the daemon refreshes
live metadata only for a source it *tuned*. For that item the wall works out
the source from the item's ref (or, for an item that arrived with none, from
its stream URL) and asks samo-server about it on every poll: a channel's
now-playing endpoint gives what it is airing, picture included; a station's
record gives the probe's last line and the station's per-track picture,
uploaded cover or directory logo, in that order. The card is then built
exactly as it would be had the source been tuned. The device's own report
stays "Elvis Radio" for the afternoon; samo's does not.

Results are cached by now-playing identity, because a three-minute track would
otherwise pay for the fetch eighteen times. A fetch that *failed* is cached
only for a minute: a station with no track information keeps one key for as
long as it stays tuned, and one slow answer from its CDN must not cost the logo
for the afternoon. A picture samo named that does not arrive is logged, with
the reason, once per retry.

The bytes are fetched by the node helper and served by it, from memory, at
`/nowplaying/artwork/<hash of the picture>` on MagicMirror's own express app;
the card carries that URL. Signing an `<img src>` would mean putting a samo
credential in a page served to the whole LAN — samo has a `stream_token`
parameter for exactly that, and it is still the wrong trade when this process
already holds the token and can hand over finished pixels. The id being a
hash of the picture means the route can only ever answer with something the
helper already fetched on samo's say-so; nothing on the LAN can name a URL
and have the helper go and get it.

They used to travel inline instead, as a base64 data URI in the card, and
that put a half-megabyte ceiling on a picture, since every byte of it rode in
every notification and sat in the DOM. Two of House Channel's shows had no
artwork on the wall for a fortnight because of what that design believed: a
cover samo had saved as `.bin` (the feed said `image/jpg`) came back as
`application/octet-stream`, and the helper trusted the header over the
bytes; a cover too big for samo's own 5 MB download cap is one samo never
kept, so its cover route redirects to the feed's CDN — where `?width=` means
nothing — and the 7.8 MB original tripped the ceiling. Now the helper reads
the picture's type off its first bytes (JPEG, PNG, GIF, WebP, AVIF, SVG; a
page with a picture's header is still refused, with the header named in the
journal), and the ceiling is sixteen megabytes and guards memory alone: the
store behind the route is bounded by bytes, oldest out, and a cache that
still remembers a URL the store has let go of treats that as a miss rather
than send the browser to a 404. In the browser, a picture that fails to load
becomes no frame on the card and initials in the due row, never a broken
image. Following a redirect off the box is safe: Node's fetch drops the
Authorization header at the origin boundary, and the checks pin that down
against a fake CDN that refuses any request carrying a token.

### What comes next, and why not the next track

The rows under the card (`lib/up-next.js`, pure like the card) only ever name a
boundary the station will keep. For a channel that is the plan: the next
hard-anchored block and its start, the end of the anchored block on air, the
end of a long item. The one thing a listener might expect and does not get is
the next *track*, and that is samo's doing, not an omission: the streamer asks
the scheduler for the next item only when the current one ends
(`internal/channels/streamer.go`), and the scheduler's choice is a weighted
draw among candidates within an epsilon of the top score, seeded by the second
of the decision (`decisionSeed` in `scheduler.go`). `POST /channels/{id}/preview`
answers "what would play *now*", which is a different question with a
different seed, so a row built from it would change every poll and be wrong
when the moment came. If samo ever committed to a next item ahead of time the
row would be a one-line addition here.

The block's end is worked out from the plan's clock — `exit.at` is a bare
minute of the day in the channel's own zone — against the midnight that
`schedule/status` implies (`now` less `minuteOfDay`), so the wall never has to
know what "America/Denver" means; samo did the zone arithmetic. A clock that
has already passed today means the block crossed midnight.

The one "coming up" fact a channel *does* know is what it owes. A new episode
is an obligation, not a candidate (`internal/channels/obligations.go`), and
`GET /channels/{id}/obligations` returns the pending ones in the order the
scheduler will offer them — the same urgency the scoring uses, which the code
insists cannot disagree with the queue. That order is the `DUE` row of covers:
tier first, newest first within a tier, the nearly-expired lifted — except
that a decision filters through its hard rules before it scores, so an episode
a rule holds back is not next however urgent. The wall does not re-state those
rules; that was tried for an afternoon and stopped, because a second copy of
the separation arithmetic on the wall would drift the first time a window was
tuned in samo. Instead samo answers the question where the rules live:
`Engine.JudgeOwed` runs the decision's own enumeration, constraint environment
and `applyConstraints` over the owed set alone, fitted to the same library the
decision would fit to, and `GET /channels/{id}/obligations` carries the result
as `held: { rule, reason }` on each pending item. The wall orders free-then-held
and draws held tiles faint. The same peek names a show whose source has no
label, from the feed's own title, so the wall never looks that up either.

The obligations are read once a minute; each cover is looked up through the
channel's sources (an obligation names its source, the source names its
podcast) and kept for a day, because a show's cover is one picture for every
episode it owes. An owed episode from a show the remembered sources do not
list means a show subscribed since they were read, and is the cue to read them
again rather than show a coverless tile for a quarter of an hour.

For a cast queue the device state says it all: `queue[queueIndex + 1]`, and
when the queue runs out `defaultStation`, because that is what the daemon
tunes back to (`fallbackLocked` in samo-radio's `player.go`). An audiobook's
row is therefore the station returning, at the time the book ends, computed
from the reported position and held still across polls (`steadyUpNext`) so
the last minute of a book does not read 6:40, 6:41, 6:40.

For an internet station the source is whoever publishes a schedule. Two
providers, in `up-next.js`: the BBC's `rms.api.bbc.co.uk/v2/broadcasts/poll/{service}`,
which answers anonymously with the broadcast on air and the ones after it and
whose service id is in every BBC stream URL; and NPR Composer's
`/v1/widget/{ucs}/now`, whose station id cannot be discovered from anything
samo holds and so is configured, in `samo.json` or as a widget link in the
station's samo record. A station's own website is never scraped: the one that
matters here, WXYZ's, is a server-rendered page behind a bot check, and the
wall would be the bot. Both providers are asked without samo's token, from the
helper, at most every few minutes and sooner only when the programme on air is
about to end.

Everything the rows are built from is remembered in a second detail cache
keyed by what it is — the channel's now-playing by item identity, its status
and obligations for a minute, its plan, sources and a station's record for
fifteen, a schedule until its programme ends — and the show covers in a third,
for a day. The ten-second poll therefore costs one request while nothing
changes, which is the same promise the artwork cache makes.

### Publishing

The helper compares each payload against the last and stays quiet when nothing
changed. The frontend does the same check, but it has to happen on both sides:
pushing an unchanged card down the socket every ten seconds for the browser to
discard is work nobody needs done.

## Freeze Watch

```
  Weather (current)  ─┐
                      ├─ WEATHER_UPDATED ─► FreezeWatch.js ──► lib/freeze-watch.js
  Weather (forecast) ─┘      (browser)        (merge, render)     (pure: readings → card)
```

No node helper and no fetch of its own. The two weather cards already
poll Open-Meteo every fifteen minutes and broadcast the result to every module
on the page, so this one reads that. A second fetch would be a second set of
numbers, free to disagree with the ones the wall is showing two cards further
down the same rail.

`lib/freeze-watch.js` is a pure function from readings to card and holds every
judgement worth testing. `scripts/check-freeze-watch.js` exercises it with no
weather provider, no browser and no mirror.

### The two broadcasts must be merged, not assigned

`config.js` runs two weather instances — one `type: "current"`, one
`type: "forecast"` — and **both** send `WEATHER_UPDATED`. Neither payload
carries both halves: the forecast instance sends no current conditions, and the
current instance sends an empty `forecastArray`.

So the frontend accumulates. Assigning the whole reading would have each
broadcast wipe out what the other had just supplied, and the module would flip
between knowing the current temperature and knowing the forecast every fifteen
minutes — showing a watch when it should show a warning, and losing the
overnight low from the warning's detail line.

`readWeatherPayload` returns `null` rather than `[]` for an absent forecast
precisely so "there is no forecast in *this* payload" stays distinguishable from
"the forecast is empty", which is the same distinction `fetchPackageEmails`
draws next door and for the same reason.

### What the card decides

| Situation | Level | Why |
|---|---|---|
| below the threshold right now | warning | the cold is here; the forecast is no longer the headline |
| forecast low below it, within 36h | watch | a chore to do before bed |
| forecast low below it, further out | nothing | a card up since Tuesday stops being read |
| a low that already happened this morning | nothing | that weather finished twelve hours ago |
| nothing fresh for over six hours | nothing | a dead feed must not keep insisting it is cold |

Three details that are each a specific way of being wrong:

**A daily low lands before dawn.** open-meteo reports one low against the whole
day, dated local midnight. Read naively, a 6am low of 11° is still "today's low"
at six in the evening, and the wall spends a mild evening advising a chore over
weather that is long gone. `lowArrivesAt` treats a daily low as arriving at 7am
local, which is both roughly true and enough to retire it once it has passed.

**Thresholds need hysteresis.** It takes `thresholdF` to raise the card and
`thresholdF + clearMarginF` to let it go. Without that, a temperature parked on
15° flips the card on and off on every provider update, which on a wall is a
light blinking in the corner of a room all night.

**The card must agree with itself.** The wall runs `roundTemp: true`, so
comparisons are made on the *rounded* value. Comparing the raw one would put a
card up reading "Forecast low 15°" under a rule that says "below 15", which
reads as a bug rather than as a rounding choice. It costs half a degree against
a threshold that is a rule of thumb anyway.

### Two units traps, both already sprung upstream

`WEATHER_UPDATED` is in the weather cards' units, which on this wall are
imperial: `modules/Weather` asks Open-Meteo for Fahrenheit, so everything
downstream is Fahrenheit and no conversion happens in this module.

The stock weather module this replaced converted with `value * 1.8 + 32` and
no null check, so a provider reporting no temperature arrived as a confident
**32**. There is no way to tell
that from a real 32° reading, and no need to: 32 is above any sane freeze
threshold, so a missing reading fails safe as "not cold enough to alert" rather
than as a false alarm. `undefined` becomes `NaN` and is rejected outright.

The second trap is the timestamps. Open-Meteo answers in epoch *seconds*
(`timeformat=unixtime`); `modules/Weather` sends milliseconds, as the stock
module did after `WeatherObject.simpleClone()`. A seconds value arriving where milliseconds are expected does not
throw — it silently places every forecast low in 1970, where it is neither ahead
of us nor inside the lookahead window, and the module goes quiet for an entire
winter with nothing in the log. `toEpochMs` normalises by magnitude.

### Stale readings keep their card

The two ways to be wrong are not symmetric. Dripping the faucets on a mild night
wastes a little water; not dripping them on a cold one costs a plumber. So a
reading older than `staleAfterMinutes` keeps its card and says how old it is,
rather than silently taking the advice down.

That only holds so far. Past `giveUpAfterHours` the module stops claiming to
know the weather at all — a card that goes on insisting on a finished cold snap
is the failure this dashboard has already been burned by twice elsewhere, where
a dead feed kept displaying confident stale information and nothing logged it.

## Other modules

`MMM-SolarTheme` switches light/dark on sun position — it reads the same
`WEATHER_UPDATED` broadcast as `FreezeWatch`, for `sunrise` and `sunset` — and
hands the native clock its ink colours and the next sun event through
`/tmp/magicmirror-clock-state`, which the clock reads on every tick.
Light mode starts at sunrise, with a 300 ms transition. Solar timestamps from
another day use the configured clock fallback until fresh weather arrives;
yesterday's sunset must not hold the screen dark through the next morning.
`MMM-CalendarLiveHeader` writes the NOW / NEXT status, the ISO week and day of
year into the month title, and the ISO week number into each row of the grid.
`StatusLine` draws the line under the grid and probes the calendar feeds (see
`docs/MODULES.md`). `Rail` fits the right-hand column: it measures the rail
after every change and hides whole rows, cards, days, events and, when it
comes to it, whole blocks, so the rest of today is always listed whole and
nothing is clipped mid-row; today is the floor and only the clock never moves
for it. The decision is a pure function in `modules/Rail/lib/rail.js` (see
`docs/MODULES.md`).
`Weather` fetches and draws the two weather cards (see `docs/MODULES.md`). `MMM-CalendarExt3` and `MMM-CalendarExt3Agenda` are upstream,
pinned in `config/third-party-modules.json` and installed from there.

The wall's look is one stylesheet, `config/custom.css`: a `--sb-*` token set
(black and white chrome, inverted for daylight; colour only in the calendar
events and the cover art), Rajdhani vendored in `config/fonts/`, and the
layout geometry. Module stylesheets consume the tokens with the dark
values as fallbacks and carry no light rules of their own. Every label sits
in the same slanted tag, and the tag is a lamp: unlit (`--sb-c`, a chip a
shade above the ground) for structure such as section headers, lit
(`--sb-f`) only for what is happening -- TODAY, NOW, NOW PLAYING, a freeze
warning, a warning card. The fill is a step down from the ink at night so a
block of it does not glow on the wall; type stays in the ink.
