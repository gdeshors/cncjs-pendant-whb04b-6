# WHB04B-6 CNC Pendant for CNCjs (WebHID or native sidecar)

A WebHID driver and CNCjs custom widget for the WHB04B-6 wireless USB pendant.
The widget reaches the pendant in one of two ways:

- **WebHID**: through `navigator.hid` in the browser tab. Nothing to install,
  but the browser drops the pendant when the window loses focus.
- **Sidecar** (Windows): through `Whb04bSidecar.exe`, a tray app that owns the
  USB receiver through the native Windows HID API and relays it to the widget
  over a loopback WebSocket. The pendant keeps working while CNCjs is unfocused,
  hidden, or minimized.

Either way the widget drives the machine through CNCjs's existing socket session;
all jog and macro logic lives in the widget.

## Requirements

- The WHB04B-6 pendant and its USB receiver (VID `0x10CE`, PID `0xEB93`).
- WebHID link: a Chromium-based browser (Chrome, Edge, or Opera) in a secure
  context (`https://` or `localhost`); on Linux, a udev/hidraw rule so the
  browser can open the device.
- Sidecar link: Windows x64. The `.exe` is self-contained; no .NET install needed.

Only grbl is wired up today. Other controllers are welcome as contributions.

## Layout

```
web/
  index.html          standalone tester page
  whb04b-webhid.js    dependency-free WebHID driver (ES module)
  whb04b-sidecar.js   same driver surface over the sidecar's WebSocket
  widget/
    index.html        CNCjs custom-widget page
    whb04b-widget.js  widget integration (creds from parent, grbl mapping)
    pendant-link.js   WebHID / Sidecar selection
sidecar/              Whb04bSidecar.exe (.NET 10 tray app), see sidecar/README.md
```

## Install from npm

```bash
npm install cncjs-pendant-whb04b-6
```

Import the dependency-free WebHID driver in a browser project:

```js
import {
  WHB04BWebHID,
  buildDisplayFrame,
  JogMode,
} from 'cncjs-pendant-whb04b-6';

const pendant = new WHB04BWebHID();
const frame = buildDisplayFrame({ jogMode: JogMode.Step, x: 12.345 });
```

## Use it as a CNCjs custom widget (recommended)

The widget runs in a same-origin iframe inside CNCjs, so `navigator.hid` works
without any CNCjs patch and the widget reuses the app's session — it never needs
the `~/.cncrc` secret.

1. Mount the widget folder from the CNCjs server:

   ```bash
   # installed package
   cncjs --mount /whb04b:/path/to/node_modules/cncjs-pendant-whb04b-6/web

   # local checkout: first run npm ci && npm run build in that checkout
   cncjs --mount /whb04b:/path/to/cncjs-pendant-whb04b-6/web
   ```

2. In the CNCjs UI: **Manage Widgets → add a custom widget**, set the URL to
   `/whb04b/widget/index.html`. Mount the whole `web` folder because the widget
   imports the driver from its parent directory.
3. Open the widget and click **Connect pendant** once to grant WebHID access,
   or switch to the sidecar link (next section).

The widget reads the CNCjs token and active serial port from the parent frame,
maps the pendant's keys, dials, and jog wheel to grbl commands, and mirrors the
machine coordinates to the pendant LCD.

### Sidecar link (Windows)

1. Download `Whb04bSidecar.exe` from the
   [GitHub release](https://github.com/pedropaulovc/cncjs-pendant-whb04b-6/releases)
   matching the widget version and run it. A tray icon shows the status: gray
   means no pendant, amber means pendant found but no widget connected, green
   means relaying. Its menu has **Start at login**, **Open log folder** and
   **Quit**.
2. In the widget, open **Pendant settings** and set **Pendant link** to
   **Sidecar**. The default URL `ws://127.0.0.1:17104/whb04b` matches the
   sidecar's default port. The choice is saved per browser and CNCjs address.
3. The widget connects on its own and reconnects if the sidecar restarts. The
   pendant pill says `sidecar not running`, `pendant not plugged in`, or
   `pendant ready (sidecar)`.

In Sidecar mode the widget keeps handling the pendant while its tab is hidden or
the window is minimized. In WebHID mode it suspends then, as before.

One widget owns the sidecar at a time; the newest connection takes over. The
widget it replaced shows `claimed by another widget` and does not reconnect on
its own; **Connect sidecar** takes the pendant back.

The sidecar listens on loopback only and accepts browser pages served from
`localhost`, `127.0.0.1` or `[::1]`. If you open CNCjs under another host name,
start it with `--allow-origin http://that-host:8000` or add the origin to
`allowedOrigins` in `%LOCALAPPDATA%\WHB04B-Sidecar\settings.json`. Flags,
logs, the wire protocol and build steps are in [sidecar/README.md](sidecar/README.md).

The compact operating view uses CNCjs-like light controls, with connection status
and one readout for mode, selected axis, rate/step selector, and wheel delta.
The pendant pill is always shown; the socket, token, and port pills appear only
while something is wrong. The **i** button beside **Mode** explains Step,
Continuous, MPG, and the Lead dial position: hover or focus previews it, a click
keeps it open, and a second click or Escape closes it. The help opens in the page
flow below the readout, so narrow widget columns do not clip it.
**Pendant settings** holds spindle increment and large steps.
**Macro buttons** is a separate top-level panel. **Diagnostics** holds
**Re-read creds & connect** (retries the CNCjs session using the parent frame's
credentials), raw keys, and a scroll-bounded log; all three panels start
collapsed. The latest log message also appears in the live status line, so
connection, jogging, and LCD errors are visible without opening Diagnostics.
The layout wraps to fit narrow widget columns.

The LCD shows work coordinates (`X1/Y1/Z1`) by default; Macro-10 switches to
machine coordinates (`X/Y/Z`). Numeric values follow the controller's active
G20 (inches) or G21 (millimetres) mode, converting GRBL's `$13` report units as
needed. Changing G20/G21 updates the displayed numbers and the units of later
Step detents without moving an axis. `$13` never selects jog units.
Feed and spindle fields show **override percentages**, matching CNCjs's override
controls even when the machine is stationary. They do not show actual feed or RPM.
The mode indicator follows MPG, Step, and Continuous. LCD write failures appear
in the widget log. Losing the CNCjs connection or selecting unsupported A/B/C
axes shows RESET with cleared values. Missing coordinates or override feedback
or unit information is logged once; no substitute live values are invented. A stalled HID transfer
disconnects the pendant after one second; reconnect it from the widget.

Open the machine port in CNCjs first. The widget joins the selected open port,
or the sole open port if CNCjs has not supplied a selection. With several open
ports it waits for an explicit selection. It reconnects after a network drop
and discards pendant commands while disconnected instead of queuing them.

Step distances and `$J` lines use the active G20/G21 units. Safe-Z reads the
shared **CNCjs Tool widget → Tool change position → Z** (`tool.toolChangeZ`,
stored in millimetres) and moves to that machine-coordinate Z in the
controller's active units. W-Home uses that move before travelling to X0 Y0 in
the active work coordinate system, with no final Z move. Verify that height
against your machine and workholding before using either key: CNCjs's unset
default is 0 mm, which is not a clearance guarantee.
Probe-Z travels up to 50 mm downward at 120 mm/min and uses **CNCjs Tool widget
→ Touch plate height** (`tool.touchPlateHeight`, millimetres, unset default 0)
to set the active WCS Z offset (`G10 L20 P0`) to plate height + 0.001 mm before
retracting 3 mm. This is the shared Tool setting, not the separate Probe
widget's browser-local setting.
All three keys fetch authenticated `GET /api/tool` on every press; there is no
pendant clearance or plate-height setting. A missing property or native empty
response uses CNCjs's default 0; malformed data, invalid numbers, negative plate
height, failed authentication, or a failed/timed-out read send no motion.
Stop, another key, disconnect, or controller/workflow/serial-write changes
while loading cancel the action. All three actions query live `$G` parser state
on every press and require known G20/G21 units and G90/G91 distance mode
(W-Home and Probe-Z also require a known WCS, and Probe-Z requires a known
G93/G94 feed mode). They convert CNCjs's metric values to inches when G20 is
active instead of switching to G21, leave the active work coordinate system
unchanged, and restore G90/G91 (plus G93 after Probe-Z's G94 move) on
completion. Because restoration is the trailing line, a failed or aborted
probe (`ALARM:4`/`ALARM:5` unlocked with `$X`) or a W-Home soft-limit error
skips it; verify distance and feed mode after an error (G20/G21 units are never
switched).

## Use the standalone tester

Useful for checking the device and protocol without CNCjs:

```bash
npm run serve   # serves web/ at http://localhost:8000
```

Open `http://localhost:8000/index.html`, click **Connect pendant**, then watch
the live key/dial/jog readout and push coordinates to the LCD.

## Pendant controls

The mappings follow [LinuxCNC's xhc-whb04b-6 driver](https://www.linuxcnc.org/docs/master/html/en/man/man1/xhc-whb04b-6.1.html)
with its feed and spindle wheel overrides enabled (`-f -s`). The widget starts
in **Step** mode, so the wheel jogs by distance. Press **Continuous** to jog
while turning the wheel. The current mode appears in the operating readout.

| Control | Action |
|---------|--------|
| Reset | GRBL soft reset |
| Stop | Cancel jogs/queued commands; hold a program and reset after motion stops |
| Start/Pause | Start the loaded CNCjs program, pause it, or resume it |
| Feed + / - | Feed override +1 / -1 percentage point |
| Spindle + / - | Spindle override +1 / -1 percentage point |
| M-Home | GRBL homing |
| Safe-Z | Machine Z from CNCjs Tool's tool-change position (unset 0) |
| W-Home | Shared Safe-Z, then active WCS X0 Y0; no final Z move |
| S on/off | Stop a running spindle or start it at its programmed S speed |
| Probe-Z | Z touch probe using CNCjs Tool's shared touch plate height |
| Continuous / Step | Select the jogging mode |
| Macro-10 | Toggle the pendant LCD between work and machine coordinates |
| Fn + Spindle + / - | Increase/decrease programmed S speed (100 RPM by default) |
| Fn + S on/off | Select the next spindle start direction; spindle must be stopped |
| Fn + Continuous / Step | Toggle flood / mist coolant |

Hold **Fn first**, then the other key. Each press executes once; holding a key
while wheel reports arrive does not repeat it. Fn combinations work with either
key-byte order reported by the receiver.

The remaining Fn combinations run operator-configured G-code macros. The widget
labels them with the macro number printed on each key; Reset, Stop, and
Start/Pause print none. Fn + Spindle + / - and Fn + S on/off (printed Macro-3,
Macro-4, and Macro-8) keep the built-in spindle functions above and cannot be
assigned. The stored slot numbers follow LinuxCNC and are unchanged:

| Label | Stored slot |
|-------|-------------|
| Macro-1 (Fn+Feed+) / Macro-2 (Fn+Feed-) | 1 / 2 |
| Macro-5 (Fn+M-Home) / Macro-6 (Fn+Safe-Z) / Macro-7 (Fn+W-Home) | 5 / 6 / 7 |
| Macro-9 (Fn+Probe-Z) | 9 |
| Macro-10 (Fn+Macro-10) | 14 |
| Fn+Reset / Fn+Stop / Fn+Start/Pause | 11 / 12 / 13 |

Configure these under **Macro buttons**. Only assigned combinations are listed.
Choose an **Unused Fn combination** and click **Add macro button** to add one row
at a time; combinations already listed cannot be added twice. A new row starts
**Disabled**. Each row can stay disabled, hold multiline custom G-code, or link to
a saved CNCjs macro. **Remove macro** removes the row. **Default button
reference**, collapsed inside **Macro buttons**, is a read-only summary of every
built-in button action and the G-code it sends.

Every change saves immediately in this browser; there is no Save button. A
Disabled row is saved as `{ "source": "disabled" }` and stays listed after a
reload; pressing it only logs that it is disabled. A removed row is deleted from
the saved configuration, and pressing an unassigned combination only logs that
it is not configured, for example `Macro-6 (Fn+Safe-Z) is not configured.` Custom
G-code that is empty or fails validation is not saved: the row shows why, and the
status line below the panels shows `Not saved:` until it is fixed or the row is
removed; the last valid configuration stays in effect. Bare Reset and Stop retain
their normal behavior.

Saved macros come from the same CNCjs Macro widget and remain linked by ID. The
list refreshes when CNCjs settings change; **Refresh CNCjs macros** reloads it
manually without discarding unsaved edits. Deleted macros remain visibly
unavailable until you replace, disable, or remove their assignments.

Each press fetches the current definition and sends that checked snapshot through
CNCjs's G-code feeder. Controller variables such as `posx` and `modal.units`, and
`%` assignments, use CNCjs's evaluator. Pending requests are discarded if you press
another button, change selectors, save settings, leave the page, or the controller
changes state. Failed requests never run a cached definition or retry motion.

The pendant does not invoke CNCjs's optional **Run Macro** event hooks. CNCjs also
does not expose its Visualizer bounds to custom widgets, so macros referencing or
assigning `xmin`, `xmax`, `ymin`, `ymax`, `zmin`, or `zmax` in expressions are refused
with an explanation. Run those macros from CNCjs's Macro widget.

The npm package includes the expression parser. For development from a Git
checkout, run `npm ci` and `npm run build` before serving the widget. `npm test`
and `npm pack` build the pinned parser automatically and include its license.

### Wheel and selector

- **MPG:** each wheel detent changes feed override by one percentage point.
- **Lead:** each detent changes spindle override by one percentage point. Both
  known Lead codes (`0x1c` and `0x9b`) are recognized. Lead never moves an axis.
  Leaving Lead returns to MPG.
- **Step:** each detent moves the selector's value in the controller's active
  units: inches under G20 or millimetres under G21. The modal G20/G21 state
  picks the units; `$13` never does. The same selector travels 25.4 times
  farther under G20: 0.1 is 0.1 in (2.54 mm) under G20 but 0.1 mm under G21.
  Selector 1 is allowed in either unit, so under G20 it moves 1 in (25.4 mm)
  per detent without the opt-in. The last two positions, 5 and 10 (the large
  steps), require **5/10 steps → Enabled** in either unit: the opt-in tests the
  numeric selector, not physical distance; under G20 those detents are 5 in
  (127 mm) and 10 in (254 mm). The pendant labels them `5/10 in steps (127/254 mm)`
  or `5/10 mm steps`, matching LinuxCNC's opt-in big-step option (`-B`). The
  option stays opt-in because Step runs at full axis velocity, and it affects Step
  only: Continuous, MPG, and Lead ignore it. The dial controls
  distance only: Step requests
  the selected axis's full GRBL maximum rate (`$110` for X, `$111` for Y, `$112`
  for Z), independent of program Feed %. This follows
  [LinuxCNC's Step distance scale](https://github.com/LinuxCNC/linuxcnc/blob/master/src/hal/user_comps/xhc-whb04b-6/pendant.cc#L1397-L1434)
  and [axis velocity limit](https://github.com/LinuxCNC/linuxcnc/blob/master/src/emc/motion/axis.c#L424-L489).
  **Warning: Step requests full axis velocity, even at a low Feed %; verify your
  machine's axis limits and clearance before turning the wheel, especially under
  G20, where the same selector is 25.4 times longer.** Acceleration
  and move length may prevent reaching that velocity. These remain cancellable
  `$J` jogs, not `G0` commands. A step finishes after the wheel stops.
  Only one Step line waits for the controller's `ok` at a time. Detents turned
  meanwhile are merged into a single line sent when that `ok` arrives, so a fast
  wheel cannot overrun the controller's serial or planner buffers. Every detent
  still travels its full distance, except as described below. Turning faster
  than the axis can move means motion continues after the wheel stops. Stop, or
  changing mode or axis, discards merged detents that were not yet sent. Only an
  unknown G20/G21 state retains merged detents: they stay in physical millimetres
  until a mode is known. While the state is unknown, the readouts show
  `waiting for G20/G21`, new Step wheel input is ignored and logged, and Continuous
  refuses to jog. Once a mode is known, a switch between G20 and G21 does not
  reinterpret merged detents: they go out with the same physical travel in the
  mode active when they are sent. If the active mode cannot write their distance
  or feed (for example, one that rounds to zero), they are discarded with a log
  message and never held for a retry. Detents that net to zero, such as a forward
  and a back detent, cancel without sending a line.
- **Continuous:** the selector chooses 2, 5, 10, 30, 60, or 100% of the selected
  axis's GRBL maximum rate (`$110`–`$112`). Motion is issued as one outstanding
  segment with 200 ms of travel at that feed; a 180 ms gap between wheel reports cancels
  the jog. Direction, axis, and mode changes also cancel it. New motion waits
  for fresh completion evidence after each segment, or two distinct fresh Idle
  reports after cancellation. Acceleration and status latency
  can produce pauses between segments; this bounds queued travel if the
  connection drops. Very low rates whose segments fall below position/step
  resolution are refused with a log message. Browser/serial latency and GRBL
  deceleration add to stopping time.
  Continuous's physical speed and 200 ms segment are the same under G20 or G21;
  only the `$J` line changes, written in inches and in/min under G20.

Step and Continuous observe native CNCjs motion updates while a jog is active
or canceling. A fresh changed position at the endpoint completes the jog without
an extra `statusreport` request; cached or parser-only state is not fresh
evidence. Normal motion adds no status requests. When Idle evidence is
ambiguous, the widget waits 750 ms, then requests status at 250 ms intervals,
at most five times. After an acknowledgement, two Idle reports can confirm a
tiny or out-and-back move; a clipped or zero-clipped move needs five. If the
outcome is unknown after two Idle reports, the widget leaves cancellation armed
instead of assuming completion. Fresh Jog or position progress resets the
confirmation burst; it does not request status while motion is progressing.

A trusted pending acknowledgement may wait behind a long dwell: merged detents
and the 50 ms backlog timer are preserved, with no acknowledgement deadline or
status queries while waiting. After acknowledgement, a three-second watchdog
for silence while native feedback shows motion can only leave cancellation
armed and report the missing feedback; it cannot declare the jog complete.
Cancellation remains blocked until two distinct raw Idle reports arrive. Its
confirmation burst also waits 750 ms; if it fails, the widget stays canceling
and sends no further timer-driven or subscription-driven queries unless fresh
progress arrives. Stop and feed/spindle override behavior
are unchanged.

In MPG or Continuous, moving the selector also sets the feed override to its
percentage. GRBL's 10–200% override range clamps the 2% and 5% selections to 10%
for **program feed override**; Continuous jogging still uses the selected 2% or
5% of axis maximum velocity. The initial selector report does not change feed
when the widget connects. GRBL feed overrides do not affect `$J` jogging.

Overrides wait for confirming GRBL `Ov` reports before sending the next realtime
byte, because GRBL can combine duplicate bytes received together. Pending changes
are discarded on reset, Stop, disconnect, or after three seconds without a
confirming report. Their result follows controller feedback, not a local counter.

### Settings and GRBL limits

**Pendant settings** provides spindle speed increment and the large-step option.
Spindle increment, large steps, and macro assignments save automatically in
browser localStorage under `whb04b-controls`, separately for each browser/profile
and CNCjs origin, and are restored on reload. An invalid value, such as an empty
spindle increment, is reported and not saved. Tool-change Z and touch plate
height are read from the CNCjs server instead of stored by the pendant.
Jogging waits for valid controller axis
maximum-rate settings and a known G20/G21 mode instead of guessing a machine
speed or unit.
If GRBL reports an error while the pendant owns a jog, the widget logs the error,
cancels queued jogging, and waits for two Idle reports before accepting another jog.

FluidNC keeps these limits in `config.yaml`, and its `$$` omits `$13` and
`$100`–`$112`. When a joined, idle controller lacks `$13` or `$110`–`$112`, the
widget sends `$I` once. If the reply identifies FluidNC, it reads
`$/report_inches`, `$/axes/{x,y,z}/steps_per_mm`, and
`$/axes/{x,y,z}/max_rate_mm_per_min`, and uses them as the matching GRBL
settings. These read-only queries appear in the CNCjs console. FluidNC spindle
speed maps are not translated to `$30`/`$31`, so Fn spindle-speed changes stay unavailable there.

Tiny Steps and out-and-back Steps can end at the same reported position. Their
completion requires the jog acknowledgement followed by two fresh Idle reports.
When joining an already-open controller, CNCjs does not identify replies to
commands sent before the widget joined. The widget then logs that completion
cannot be confirmed and keeps jog cancellation armed. Changing mode/axis or
pressing Stop cancels those jogs; a controller reset restores acknowledgement
tracking. Program activity also invalidates this tracking. Ordinary Steps with
a fresh, visibly changed endpoint still complete normally.
After two Idle reports, uncertain jogs stop polling and remain passively armed.
Mode/axis cancellation clears the feeder only while owned jog lines remain
unsent, preserving later CNCjs macros once all owned lines were written. Stop
continues to cancel all queued work explicitly.

Only XYZ axes are supported by stock GRBL; A/B/C and Off do not jog. Step and
Continuous `$J=` jogging also work during a paused CNCjs program (such as an
`M6` tool change) once CNCjs's sender is held and drained, its feeder is idle
and unheld, and GRBL reports `Idle` or `Jog`. Macros,
homing, spindle G-code, and coolant G-code require an idle controller with no
running or paused program. Feed/spindle realtime overrides remain usable during a program.
Programmed spindle speed changes are bounded by `$30`/`$31`; set a positive S
speed before turning the spindle on. Reversing direction requires stopping the
spindle first. Mist needs firmware compiled with M7 support. Unsupported commands
are reported by CNCjs.

LinuxCNC's HAL machine power, hardware E-stop, joint/teleop modes, and arbitrary
HAL pin wiring have no stock GRBL equivalents. Reset remains a software reset.
Macro-10 changes the pendant LCD only; it does not change the CNCjs or EL400 view.
USB removal, hiding the browser tab, and leaving the page cancel pendant jogging;
wheel/button input is ignored while the browser tab is hidden.
network loss can only be bounded by the already-issued finite jog segment.

Stop waits for GRBL 1.1 to report a completed hold (`Hold:0`) before resetting
programmed motion. It leaves an idle controller idle when no program is running
or paused; a program's dwell is canceled with hold and reset too. Pendant motion commands
stay blocked until the controller confirms the stop; inspect CNCjs if status
updates stop arriving. Reset remains available.
If a connection is interrupted during Stop, motion stays blocked after reconnect;
inspect CNCjs and press Stop or Reset to recover. Follow the controller's
unlock/homing procedure after a reset. With no active program, Stop at Idle or
during jogging does not switch off the spindle. These software controls depend on the
browser and serial connection and do not replace a wired emergency stop.
Stop aborts homing with a reset, which may require unlocking and homing again.
For a safety-door, sleep, or check state, inspect CNCjs; Reset remains available.

## How it works

- **Device** — `web/whb04b-webhid.js` opens the pendant over WebHID, parses its
  8-byte input reports (keys, dials, signed jog delta), and writes the 21-byte
  LCD frame as three `0x06` feature reports.
- **Credentials** — the widget pulls the CNCjs token from the parent frame: the
  `?token=` query param, the parent's `postMessage` (which also supplies the
  active port), or a same-origin read of `localStorage['cnc']`.
- **Commands** — it loads same-origin `socket.io` and emits
  `command` with the active port against the already-open serial port. CNCjs's
  `open` socket RPC joins that controller and supplies its initial state. The
  widget only requests ports reported as in use; it never sends a close command.
  The low-level `jog(axis, distance, feed)` in `web/widget/grbl.js` takes
  millimetres and mm/min. Only its `$J` line uses the active G20/G21 units, with
  six decimal places for distance and feed under G20 and four and three under
  G21. Feed is rounded down, so it never exceeds the requested or axis-maximum
  speed. A distance or feed that cannot be written in the active units, such as
  one that rounds to zero, is refused with a log message.

## Notes

- **Same origin.** Mounted on the CNCjs server the widget is same origin, so
  WebHID works without any CNCjs change (the `hid` permission policy defaults to
  `self`). Serving it from a different origin would need `allow="hid"` on the
  widget iframe in CNCjs's `Custom.jsx` — a one-line upstream patch.
- **No headless mode.** WebHID needs an open browser tab, so there is no
  headless/PM2 deployment. As a widget the pendant simply lives in the CNCjs
  tab the operator already has open.

## Reference implementation

The WHB04B-6 USB HID protocol used here — input report layout, key and dial
codes, and the 21-byte LCD frame — is documented in the companion C# reference
implementation: <https://github.com/pedropaulovc/whb04b-6>.

## Acknowledgments

This project descends from
[cncjs-pendant-gamepad](https://github.com/balthisar/cncjs-pendant-gamepad) by
Jim Derry, itself based on
[cncjs-pendant-ps3](https://github.com/cncjs/cncjs-pendant-ps3) by Austin St.
Aubin and [Chris Midgley's fork](https://github.com/cmidgley/cncjs-pendant-ps3).
The WHB04B-6 USB protocol was reverse-engineered with help from the LinuxCNC
`xhc-whb04b-6` component and a
[C# reference implementation](https://github.com/pedropaulovc/whb04b-6/).

Not associated with or endorsed by Chengdu Xinhecheng Technology Co., Ltd.

## License

MIT — see [LICENSE](LICENSE).
