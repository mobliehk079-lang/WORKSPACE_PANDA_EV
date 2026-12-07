# PANDA EV WORKSPACE

ລະບົບບໍລິຫານວຽກພາຍໃນບໍລິສັດ: ວຽກ, ພາລະວຽກ, KPI ແລະ ນັດປະຊຸມ — Internal work management: tasks, workload, KPI and meetings.

- ພາສາຫຼັກ **ລາວ**, ສະຫຼັບເປັນ **English** ໄດ້ (ປຸ່ມ ລາວ / EN)
- ໃຊ້ໄດ້ທັງຄອມ, Mac, iPad (ແນວຕັ້ງ/ແນວນອນ) ແລະ ມືຖື
- Dark / Light mode

## Run

Requires **Node.js 22.13+** (24 recommended). No `npm install` needed — only Node built-ins (`node:sqlite`, `node:http`).

```bash
npm start          # http://localhost:3000   (other port: PORT=8080 npm start)
npm run reset      # wipe everything and start clean (super admin only)
npm run demo       # wipe everything and load demo data (all demo accounts use password demo1234)
```

## First start

The workspace starts **empty**: the 5 departments (IT, Finance, Marketing, Business Development, Administration) and one super admin.
Departments added in a newer version are created automatically in an existing database on start — no data is touched.

- Email: `superadmin@panda-ev.com` (or set `SUPERADMIN_EMAIL`)
- Password: set `SUPERADMIN_PASSWORD` before the first start, or a random one is generated, printed in the console and saved to `data/superadmin-password.txt`.

Log in, change the password (profile menu → Change password), delete that file, then add your team under **ຜູ້ໃຊ້ / Users**.

> Never run `npm run demo` on a server that is reachable from outside: the demo accounts share a public password.

## Deploy on Railway

1. **Add a Volume** to the service (right-click the service → *Attach volume*), mount path `/data`.
   Without it, the database and uploaded files are **erased on every deploy**. The app finds the volume automatically (`RAILWAY_VOLUME_MOUNT_PATH`); you can also set `DATA_DIR`.
2. **Variables** (service → Variables):
   - `SUPERADMIN_PASSWORD` — password for the first super admin (only used when the database is empty)
   - `SUPERADMIN_EMAIL` — optional, default `superadmin@panda-ev.com`
   - `REPORT_INGEST_TOKEN` — secret (≥32 characters) the weekly GKE report job sends to `POST /api/biz-report/ingest` to fill the **REPORT** menu. Same value as K8s secret `panda-weekly-report-secrets`. Without it the ingest endpoint refuses everything.
3. **Networking → Generate Domain** to get a public `https://…up.railway.app` URL.
4. Optional: *Settings → Healthcheck path* = `/health`.

Railway builds from the `Dockerfile` (Node 24 + **ffmpeg**). ffmpeg converts videos browsers cannot play — iPhone HEVC/H.265, 10-bit/HDR, `.mov` — to MP4/H.264 after upload (and once at start-up for older uploads). Running locally without ffmpeg is fine: videos are then kept as uploaded and a "cannot show this video" message with a download link replaces a black player.

`PORT` is provided by Railway. HTTPS cookies, real client IPs (login rate limit) and the proxy host are handled automatically. Back up the volume regularly (it holds `workspace.db` and `uploads/`).

## Users & registration

- **Super admin → ຜູ້ໃຊ້ / Users**: add users (a password is generated and copied for you), edit name/email/role/department, reset passwords, disable/enable accounts.
- **Register** on the login page creates a *pending* account. It cannot log in until a super admin approves it and sets the role.
- Safety rules: there is always at least one active super admin; you cannot remove your own super admin access; disabling a user, resetting a password or moving someone to another department logs them out everywhere. Moving departments also unassigns their open tasks there.

## Permissions (checked on the server for every request)

| | Super admin / Manager | Supervisor | Staff |
|---|---|---|---|
| See tasks & files | all departments | every task in own department | only tasks they are assigned to, created, or were added to as a coworker |
| Choose coworkers on a task (from any department) | ✓ | ✓ | if they are the assignee or creator |
| Assign tasks | anyone | own department | self only |
| Approve "Done" | ✓ | ✓ | ✗ (moves to "In review") |
| **ກວດວຽກ / Review work** page (approve or send back with a note) | all departments | own department | ✗ |
| Schedule meetings | anyone | own department | ✗ (can accept/decline) |
| KPI | everyone | own team | self |
| **ສະຫຼຸບວຽກປະຈຳອາທິດ / Weekly report** (Mon–Fri) | own work + every department, person by person | own work + own department, person by person | own work |
| **Monitor** — see chargers, update status, create a repair task | ✓ | ✓ (every department) | IT staff only |
| Monitor — add/edit/delete stations and chargers | ✓ | IT supervisor only | ✗ |
| Manage users | super admin only | ✗ | ✗ |

## Weekly report (Present)

Menu **ສະຫຼຸບວຽກປະຈຳອາທິດ / Weekly report**: the work week runs Monday → Friday, ready for the Saturday meeting. For each person it lists what was **done this week** (on time / late), what is **still in progress** (with overdue flags) and the **plan for next week**. Use ◀ ▶ to look at earlier weeks.

- **Present** — full-screen slides (← → keys, swipe, Esc to close). Choosing a single department adds one slide per person.
- **PDF / Print** — print layout; choose *Save as PDF* in the print dialog.
- **Excel** — downloads a CSV that opens in Excel (Lao text included).

## Monitor (charging stations)

Menu **Monitor** (under ທີມ ແລະ ຜົນງານ): every Panda EV station with its chargers — working / total (e.g. `5/6`), station status (active, coming soon, temporarily closed).

- Click a station to see its chargers; click a charger to set its status — **ໃຊ້ງານໄດ້ / Working**, **ມີບັນຫາ / Problem**, **ອອບລາຍ / Offline**, **ກຳລັງສ້ອມແປງ / Under repair** — with a note about the problem. Every change is kept in the charger's history and in *Latest updates*.
- A new problem notifies the IT team and managers; so does a charger working again.
- **ສ້າງວຽກສ້ອມແປງໃຫ້ IT / Create repair task** makes a task in the IT department linked to the charger; the reporter is added as a coworker to follow it.
- The page refreshes itself every 30 seconds.
- The first start after this update adds the 6 current stations. Chargers that were not working start as *Offline* — set their real status in Monitor.

## Planning boards (whiteboard)

Menu **ກະດານວາງແຜນ / Planning boards**: big shared boards to plan work together.

- **New board** → name, who can see it (**whole company** or one department) and a starting layout: blank, *To do / Doing / Done*, *Weekly plan (Mon–Fri)* or *Brainstorm*.
- Tools (left; along the bottom on phones): select, move the board, **rectangle**, **circle**, **triangle**, diamond, **sticky note**, **text**, **pen** (free drawing/handwriting), line, arrow, eraser. Keyboard: V H R O G D N T P L A E.
- Double-click a shape (or press Enter, or ✎ in the top panel) to **write inside it**; double-click empty space to write text anywhere.
- The top panel changes colour, fill, line width, text size/bold, and duplicates, brings to front/back or deletes the selection.
- Drag on empty space to select several items; Shift+drag draws squares/circles and straight 45° lines. Ctrl+Z / Ctrl+Y undo/redo, Ctrl+C / Ctrl+V, Ctrl+D duplicate, Delete, arrow keys to nudge.
- Zoom with the mouse wheel / pinch, pan with the hand tool, Space+drag or two fingers; the % button fits everything on screen. Full screen for meetings.
- **Live**: everyone who has the board open sees changes straight away (over the app's live stream) and their avatars show at the top. Everything is saved automatically.
- Everyone who can see a board can edit it; the creator, managers and the department supervisor can delete it.

## Minigame: Panda Jump (3D)

Menu **Minigame** (passcode) → **ແພນດ້າກະໂດດ / Panda Jump**: a 3D platformer with the Panda EV characters — floating islands, ~265 m long, 7 checkpoints, 70 lightning bolts, ending at the PANDA EV charging station.

- **Play alone**, or **Play with colleagues**: create a room (code like `JAB12`), invite people (they get a notification) or share the code. Up to 8 players in the same world.
- The host presses **Start race** → 3-2-1 countdown, everyone starts on the beach, the server times the race; results show time, knock-outs 💥 and bolts.
- **Push** (F / ✋): knock friends away — a fall within 5 s of being pushed counts as a knock-out for the pusher. Jump on a friend's head to bounce higher.
- Controls — computer: WASD/arrows, Space (twice = double jump), F push, drag to turn the camera; phone/iPad: left side joystick, ⤒ jump, ✋ push, drag on the right for the camera (goes full screen; landscape is best); gamepads work too.
- Rooms live only in memory (like the card games). Positions travel over a WebSocket at `/api/jump/ws` (built in, no npm packages); Railway supports WebSockets as is.
- Three.js r170 is vendored in `public/vendor/three/` (MIT); the models are in `public/models/panda/` (spec: `panda_ev_3d/README.md`).

## Languages

UI text is written in English in the code and translated in `public/js/lang-lo.js` (Lao, default). Server messages are translated in `src/i18n.js` based on the `X-Lang` header. To change a Lao wording, edit the value next to its English key.

## Layout

| Screen | Layout |
|---|---|
| Desktop / Mac ≥ 1181px | full sidebar |
| iPad landscape, small laptops 921–1180px | icon rail sidebar |
| iPad portrait, phones ≤ 920px | slide-out menu, bottom-sheet dialogs |
| Touch devices | larger tap targets, 16px inputs (no iOS zoom), press-and-hold to drag Kanban cards |

## Structure

```
server.js            HTTP server, API, permissions, uploads/streaming (Range support)
src/db.js            SQLite schema, password hashing (scrypt), file rules
src/logic.js         permissions, workload, KPI
src/i18n.js          server messages (Lao)
src/seed.js          demo data (Lao)
public/js/i18n.js    language switch, Lao dates
public/js/lang-lo.js Lao UI dictionary
public/js/views/report.js  weekly report, Present slides, CSV export
public/js/views/board.js   planning boards (whiteboard editor, live)
public/js/jump/      Panda Jump: engine.js (game, physics, multiplayer), level.js (course), rig.js (panda animation)
src/jump/rooms.js    Panda Jump rooms, races, pushes (memory only)
src/ws.js            minimal WebSocket server (no dependencies)
public/css/          style.css (glass UI) + responsive.css (devices)
data/                database + uploaded files (created automatically)
```
