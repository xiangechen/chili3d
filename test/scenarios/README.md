# Scenarios

A scenario is a committed script for the real app in a real browser
(`npm run test:scenarios`, see `scripts/scenario.mjs`). Steps address things rather than
pixels — a command by name, a point in model millimetres — and by default every step waits
for the app to report itself settled (`__chiliTest.settled()`), so a scenario says nothing
about timing except where timing is the thing under test.

```jsonc
{
    "//": "What this scenario is for, in a sentence or two.",
    "start": "document", // optional: open a document (and its viewport) first
    "steps": [
        { "kind": "runCommand", "name": "edit.undo" },
        { "kind": "clickWorld", "x": 20, "y": 15 },
        { "kind": "dragWorld", "from": [0, 0], "to": [40, 20] },
        { "kind": "clickEval", "point": "globalThis.clickPoint" },
        { "kind": "moveEval", "point": "globalThis.movePoint" },
        { "kind": "wheelEval", "point": "globalThis.wheelPoint", "deltaY": -240 },
        { "kind": "dragEval", "from": "globalThis.dragStart", "to": "globalThis.dragEnd" },
        { "kind": "key", "text": "Escape" },
        { "kind": "type", "text": "40" },
        { "kind": "waitFor", "selector": "canvas" },
        { "kind": "eval", "expression": "...", "log": true },
        { "kind": "screenshot", "name": "01-before" }
    ]
}
```

Notes worth knowing before writing one:

- **WebGPU scenarios need the Metal flag, and should pin the renderer**: a bare URL picks
  WebGPU (Ginger) when an adapter resolves and WebGL (Three) otherwise, so browser default
  flags decide. Run Ginger scenarios with `CHILI3D_WEBGPU=1` and set `CHILI3D_URL` to
  `http://127.0.0.1:8080/?renderer=ginger`; Three stays available through
  `?renderer=three`, on Chrome's default SwiftShader WebGL path (no `CHILI3D_WEBGPU`).
  Ginger's assembly settings are not URL
  parameters; a scripted run injects them before the page starts with
  `CHILI3D_INIT_SCRIPT`, which writes the non-production `globalThis.__chiliTestBootstrap`
  (the dev page reads `__chiliTestBootstrap.ginger` and hands it to the renderer). The
  runner attaches to a blank tab and installs the script with
  `Page.addScriptToEvaluateOnNewDocument` before navigating, so the settings apply to the
  very first frame. For `ginger-assembly-native-streaming` that is
  `CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyStreaming:"native",assemblyBudgetBytes:4096}}'`;
  the scenario exercises the native v3 chunk path, while the other Assembly scenario keeps
  the application-residency path.
- **A command that opens a dialog never settles** until the dialog is answered. That is
  the signal working, not a bug: the scenario has to click the dialog's button (or
  `waitFor` its appearance) before the next step. `create.box` and the sketch commands
  are dialog-driven; `edit.undo`, `edit.redo` and `doc.new` are not.
- **`eval` steps are the escape hatch** and the honest place to assert: they run in the
  page with `globalThis.app`, `globalThis.activeDocument` and `globalThis.__chiliTest`
  available, and a thrown error fails the step. `"log": true` prints the value.
- **`clickEval` evaluates `point`, `moveEval` evaluates `point`, and `dragEval` evaluates `from`
  and `to`, to viewport-pixel coordinates**, then performs real Chrome mouse input. `dragEval` also takes `button` (`"middle"` for camera gestures) and `modifiers` (`["Shift"]` selects the orbit in the Chili3d navigation profile), and `wheelEval` dispatches one real wheel notch at `point` (`deltaY` negative scrolls up). Use them for
  handles whose coordinates are computed at runtime; unlike calling an event handler directly,
  dragging also exercises pointer capture. `moveEval` is a plain `mouseMoved` with no button,
  which is how a hover-driven preview is exercised without picking anything.
- **A step that opens an interactive tool never settles.** A pick session or a drag
  handle holds work in flight for as long as it is up, which is the settle signal telling
  the truth — and it means the default wait after that step runs its full 30 s and fails
  the run. Answer the tool before the step ends when possible. To inspect a persistent
  tool mid-session, set `"settle": false` on the affected steps and synchronize their
  own DOM or rendering state explicitly; close the tool before returning to ordinary
  settled steps. Leaving a sketch _drawing_ tool takes two Escapes; the first closes the
  chain it is drawing, the second leaves the tool, and until the second the sketch is
  still picking with that tool rather than selecting.
- **`clickWorld` is measured from the view's element, not from the window.**
  `ThreeView.worldToScreen` measures against the view's own element, while the step hands
  the answer to the browser as a cursor position in the window — `Input.dispatchMouseEvent`
  takes viewport pixels, so no scroll correction is involved in it. The click therefore
  misses by wherever the app's viewport sits in the window (the project/attribute panel
  alone is a few hundred pixels). A step that has to land on geometry adds the element's
  own box:

  ```js
  const at = view.worldToScreen({ x, y, z: 0 });
  const box = view.dom.getBoundingClientRect(); // the view's own element
  return { x: box.left + at.x, y: box.top + at.y };
  ```

- **Requires a running dev server** (`npm run dev`) — the runner does not start one.
- **Screenshots land in `test/scenario-results/<name>/`** and are gitignored; they are for
  looking at, not for asserting on.

## Renamed from milestone numbers (2026-12-08)

The scenario files used to be named after their milestone (`ginger-m1a`,
`ginger-m3p0`, …). They now say what they exercise. Historical logs and `target/`
evidence still carry the old names; the reporting and acceptance tooling lives in the
external Ginger repository, which reads those old `target/` directories and expects the
new `ok <new name>` lines. Regenerate that log instead of mixing an old one in.

| Old                        | New                                                        |
| -------------------------- | ---------------------------------------------------------- |
| `ginger-m1a`               | `ginger-solid-pick-undo-recover`                           |
| `ginger-m1b`               | `ginger-solid-transient-and-texture`                       |
| `ginger-m2a`               | `ginger-shared-geometry-instances`                         |
| `ginger-m2b`               | `ginger-layered-picking`                                   |
| `ginger-m2c`               | `ginger-shared-views`                                      |
| `ginger-m2d` / `three-m2d` | `ginger-incremental-edit` / `three-incremental-edit`       |
| `ginger-m2e` / `three-m2e` | `ginger-incremental-reclaim` / `three-incremental-reclaim` |
| `ginger-m3b`               | `ginger-assembly-residency-lru`                            |
| `ginger-m3c`               | `ginger-assembly-native-streaming`                         |
| `ginger-m3-real-step`      | `ginger-assembly-real-step`                                |
| `ginger-m3p0`              | `ginger-assembly-large-scale`                              |
| `ginger-m3p1b`             | `ginger-assembly-directory-writer`                         |
| `ginger-m3p1-edit`         | `ginger-assembly-topology-edit`                            |
| `ginger-m4-section`        | `ginger-section-planes`                                    |

## Running `ginger-assembly-residency-lru` (application residency LRU)

`ginger-assembly-residency-lru` exercises the application-level `AssemblyResidencyManager`: lazy meshing,
IndexedDB reload, LRU swap, capacity deferral and device recovery. Its swap and reload
steps assert `evictions`, so the residency budget has to be small enough that a second
part does not fit: the 40×30×20 box part's payload is about 1,488 B, and two of them
exceed 2,048 B. **Run it by name with the `assemblyBudgetBytes` option set to 2048**
(injected through `CHILI3D_INIT_SCRIPT`) — under the default 256 MiB budget
`loadVisible`/`makeRoom` never evict, and the run fails at the LRU step for input
reasons, not a rendering defect.

```sh
mkdir -p target/m3b
CHILI3D_WEBGPU=1 \
CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyBudgetBytes:2048}}' \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/m3b/results \
node scripts/scenario.mjs ginger-assembly-residency-lru > target/m3b/run.log 2>&1
```

## Running `ginger-msaa-capacity` (MSAA in the capacity plan)

`ginger-msaa-capacity` checks that the 4× display targets are part of the shared capacity
plan rather than only the allocation ledger: `setMsaa(4)` must report
`capacity.config.msaaSamples === 4` and add exactly 68 B per pixel (4× color/depth 32 +
1× resolve 4 + 4× Overlay base color/depth 32), and `setMsaa(1)` must fall back to the 1× plan. Run it with the
Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/msaa-capacity/results \
node scripts/scenario.mjs ginger-msaa-capacity
```

## Running `ginger-pick-coalesce` (CPU pick readiness and render coalescing)

`ginger-pick-coalesce` guards the cost of hover picking. A completed render prepares the
CPU picking BVH, so stable `detectVisual` / `detectShapes` calls do not enqueue another GPU
frame. Geometry changes invalidate that preparation; concurrent picks while it is stale
must still share exactly one queued render rather than backing up the shared queue. The
scenario checks both paths and verifies every pick returns a hit. Run it with the Ginger
renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/pick-coalesce/results \
node scripts/scenario.mjs ginger-pick-coalesce
```

## Running `ginger-line-preview` (straight-line preview keeps its frame)

`ginger-line-preview` draws a line with `create.line` and watches the preview across the
gesture. `SnapEventHandler.pointerMove` used to take the preview down before awaiting the
snap, and the snap can take several frames when it has to mesh a body; every frame in
between drew the scene without the preview, which is the line flickering. The preview now
stays up until the new snap arrives. The scenario counts, per redraw, how many transient
meshes the document holds, and fails if any frame after the first preview draws none; it
then finishes the line and fails if the transient meshes are not gone or the line node is
missing. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/line-preview/results \
node scripts/scenario.mjs ginger-line-preview
```

## Running `ginger-axis-tracking` (polar tracking line keeps its frame)

`ginger-axis-tracking` picks a point with `create.line` and then moves along the world X
axis projected through that point, which engages snap tracking. `SnapEventHandler` used to
call `removeDynamicObject()` at the top of `pointerMove` — before awaiting the snap — so
every frame in between drew the scene without the tracking line, and the X/Y/Z axis line
flickered the same way the preview did. Clearing now happens in `findSnapPoint` after the
pick returns, in the same synchronous stretch that draws the new line. The scenario counts
the document's transient meshes per redraw: with tracking on a frame carries four (snap
marker + the preview's two meshes + the axis line), and it fails if the count falls back
below four once it has reached it. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/axis-tracking/results \
node scripts/scenario.mjs ginger-axis-tracking
```

## Running `ginger-axis-both-sides` (polar tracking line for either cursor direction)

`ginger-axis-both-sides` covers what the tracking line looks like, not just whether it
survives a frame. `TrackingSnap` draws a one-way ray from the reference point toward the
cursor, with length 1e10 world units. The line shader's dash phase is a world distance, so
at that length f32 interpolation turns it into noise near the reference point: depending on
where the segment's far end landed, the visible stretch could sit entirely inside a gap, so
the dashed line showed for one cursor direction and not the other. A segment that long also
ends behind the camera, where the old line shader skipped the screen-space quad expansion
and the whole line vanished. The ray now keeps its one-way direction (as in Three) but its
length comes from the viewport pixel size (`ViewUtils.viewPixelSize` × the viewport diagonal
× 2), and the engine trims a segment that crosses the camera plane at the near plane the way
Three's `LineMaterial` does. The scenario draws a line from a point on a box face, moves
150 px along the world X axis in the positive direction and samples the rendered pixels
90–250 px to either side of the reference point: the cursor's side must show the dashed line
(coverage 25%–95%, a solid line is rejected) and the opposite side must show none. It then
moves to the negative direction and asserts the mirror image. Run it with the Ginger
renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/axis-both-sides/results \
node scripts/scenario.mjs ginger-axis-both-sides
```

## Running `ginger-box-height-axis` (the height step shows its axis line)

`ginger-box-height-axis` covers the third point of `create.box`. That step is a
`LengthAtAxisStep`, whose `SnapLengthAtAxisHandler` carries only `ObjectSnap` and
`AxisSnap` — the dashed line along the height axis comes from `AxisSnap.showTempLine`,
which used to run for `1e15 × dot` world units. The line shader's dash phase is a world
distance, so at that length f32 interpolation turns it into noise and the visible stretch
can sit entirely inside a gap: the height step showed no axis line at all. The line now
uses the same viewport-based length as the polar tracking line. The scenario starts
`create.box`, clicks the base and the second corner, moves the cursor onto the height axis,
and asserts the snap type is `axis` and the rendered pixels 120–300 px along the axis show
the dashed line (coverage 25%–95%) with nothing on the opposite side. Run it with the
Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/box-height-axis/results \
node scripts/scenario.mjs ginger-box-height-axis
```

## Running `ginger-sketch-on-top` (sketch session can enter)

`ginger-sketch-on-top` covers two things the adapter owed the sketch editor. A sketch
session calls `setNodeOnTop([node], true)` to stay visible through the solids it is drawn
over; the Ginger adapter threw `Ginger does not support: onTop/isolate` there, which aborted
`SketchEditor.enter` and made creating a sketch fail outright. The adapter now maps the
call onto the engine's per-instance on-top flag (surface pushed to the near plane, the
object's own edges still writing `z = w`). The scenario first proves the render path with
nested solids — a red box fully inside a grey one is invisible, must appear over it after
`setNodeOnTop(..., true)` (max redness in a 21×21 pixel window goes from 0 to >60), and
must be gone again after the call is undone — then runs the real `sketch.create` flow and
asserts the session handler is live and the sketch visual carries flag `64`, and that
`sketch.exit` clears it. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-on-top/results \
node scripts/scenario.mjs ginger-sketch-on-top
```

## Running `camera-gesture-parity` (zoom / pan / orbit match Three)

`camera-gesture-parity` asserts the three mouse gestures as backend-independent properties
rather than as screenshots, so the same file runs against both renderers: the wheel notch
must keep the world point under the cursor on the same pixel (ray/plane anchor), a middle
drag must move the camera by `0.002 × distance` per pixel with no component along the view
direction, and Shift+middle must orbit without changing the camera-to-target distance. Run
it once per backend and compare the logged numbers — they are identical to the last digit:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/camera-parity/ginger \
node scripts/scenario.mjs camera-gesture-parity
CHILI3D_URL='http://127.0.0.1:8080/?renderer=three' \
SCENARIO_OUT=target/camera-parity/three \
node scripts/scenario.mjs camera-gesture-parity
```

The scenario picks its wheel pixel at 20% width, 50% height of the canvas: the dev page's
own panels can overlay parts of the viewport, and a point that lands on one of them would
make the gesture assertions fail for layout reasons rather than camera ones.

## Running `ginger-assembly-large-scale` (large assembly, WebGPU)

`ginger-assembly-large-scale` builds 128 unique OCCT box parts with 512 instances through the native v3
streaming directory, then checks directory reuse and a single-part rebuild. It needs
WebGPU and its own injected renderer settings, so **run it by name** — a bare
`npm run test:scenarios` enumerates it together with the other scenarios and would use the
default settings instead.

```sh
mkdir -p target/m3p0-large-assembly
CHILI3D_WEBGPU=1 \
CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyStreaming:"native",assemblyBudgetBytes:268435456,assemblyWorkers:1}}' \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/m3p0-large-assembly/results-1 \
node scripts/scenario.mjs ginger-assembly-large-scale > target/m3p0-large-assembly/workers-1.log 2>&1

CHILI3D_WEBGPU=1 \
CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyStreaming:"native",assemblyBudgetBytes:268435456,assemblyWorkers:4}}' \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/m3p0-large-assembly/results-4 \
node scripts/scenario.mjs ginger-assembly-large-scale > target/m3p0-large-assembly/workers-4.log 2>&1
```

The log file name must match the `assemblyWorkers` value in the injected options
(`workers-1.log`, `workers-4.log`), because the report tooling in the external Ginger repository re-reads
both logs and requires both to describe the same frozen input; differing `directoryHash`,
instance/triangle counts, chunk counts or budget abort the report instead of producing a
comparison. The `directoryCacheHits === 0` assertion relies on each run using a fresh
temporary Chrome profile; manually reusing a profile makes that assertion fail. Timing wall clocks
(`firstDisplayWallMs`, `rebuildDisplayWallMs`) include directory preprocessing and frame
waits, not pure CPU time. The reported `workerPoolSize` is the configured pool size from
the injected options, not the number of Worker slots actually created during the run; the cumulative
`workerMeshSumMs` / `loadSumMs` are sums of per-load timings, not end-to-end wall clocks.

## Running `ginger-assembly-directory-writer` (incremental vs batch directory)

`ginger-assembly-directory-writer` runs the same 128-part / 512-instance assembly twice: once with
`assemblyWriter` set to `"incremental"` (per-part v3 streaming directory) and once without
it (batch `exportCadBinaryStreamDirectory`). The scenario reads the writer mode from the
injected bootstrap and asserts `stats.directoryWriter` matches, so each run needs its own
`CHILI3D_INIT_SCRIPT`. Write the
logs as `incremental.log` and `batch.log` under `target/m3p1b/` — the external Ginger
repository's report tooling reads both, requires the same input signature (instances,
triangles, parts, resident parts, and `directoryCadIdEntities`), and deliberately does
**not** require equal directory hashes
or chunk partitions. Since P1e the incremental directory preserves stable topology IDs and
`CadIdMap`, so `directoryCadIdEntities` must be positive and equal across modes; the
directory fingerprint is v3, so old v1/v2 caches are not reused. The P1e evidence is under
`target/m3p1e/`. Since P1f the incremental writer spills the `CadIdMap` as per-part
fragments and the controller merges them back into the v3 manifest header; the report
requires `directoryCadIdFragments`/`directoryCadIdFragmentBytes` to be positive for the
incremental mode and zero for the batch mode. The P1f evidence is under `target/m3p1f/`.
Since P1g the incremental writer also externalizes instances and `meshEntries`; the
controller stores per-part metadata fragments in IndexedDB `stream-metadata-v1` with a
build nonce and assembles the v3 manifest at finish. The report requires
`directoryMetadataFragments`/`directoryMetadataFragmentBytes` to be positive for the
incremental mode and zero for the batch mode. The P1g evidence is under `target/m3p1g/`.

```sh
mkdir -p target/m3p1b

CHILI3D_WEBGPU=1 \
CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyStreaming:"native",assemblyBudgetBytes:268435456,assemblyWorkers:4,assemblyWriter:"incremental"}}' \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/m3p1b/results-incremental \
node scripts/scenario.mjs ginger-assembly-directory-writer > target/m3p1b/incremental.log 2>&1

CHILI3D_WEBGPU=1 \
CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyStreaming:"native",assemblyBudgetBytes:268435456,assemblyWorkers:4}}' \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/m3p1b/results-batch \
node scripts/scenario.mjs ginger-assembly-directory-writer > target/m3p1b/batch.log 2>&1
```

Both runs need a fresh temporary Chrome profile for the same `directoryCacheHits === 0`
reason as `ginger-assembly-large-scale`. The incremental path reports `directoryChunkWrites`,
`directoryWriteMs` and the writer's retained-payload peak; the batch path reports
`writerPeakRetainedChunkPayloadBytes === 0` because it has no incremental writer but now
also measures `directoryWriteMs`. The payload bound in the scenario (8× the directory
chunk capacity) is a loose "is it bounded" check, not a performance threshold. Both modes
measure `directoryWriteMs` on the same basis (IndexedDB chunk puts) and the report requires
it to be positive; a zero is rejected as invalid evidence, not silently skipped or compared
as a real duration.

Incremental mode (`assemblyWriter: "incremental"`) calls `StreamPartsPlan` / `StreamPartsWriter`
from the `ginger-web` package. It therefore depends on `ginger-web` being built from the
same ginger revision (`wasm-pack build ginger-web --target web --release`) and loaded by the
dev server; before running, confirm the built `pkg` exports both `StreamPartsPlan` and
`StreamPartsWriter`. A stale package fails instead of silently falling back to the batch
path. Directory reuse across sessions also relies on the index `partKeys` written by the
current build; entries created before that field existed fall back to re-deriving keys from
the live id map.

## Running `ginger-assembly-real-step` (real STEP assembly)

`ginger-assembly-real-step` imports a real AP203 STEP assembly through the app's own OCCT
converter, flattens the imported `ShapeNode`s into an `AssemblyNode`, and runs the native
v3 incremental directory with stable CAD IDs and externalized metadata. A bare
`npm run test:scenarios` does enumerate it, but it needs an uncommitted input, its own
injected renderer settings and the `?url=` parameter, so **run it by name** — a bare sweep
fails at the import step.

Place the STEP file at `public/as1_pe_203.stp` (the checked-in scenario expects that path)
and keep the dev server running, then:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyStreaming:"native",assemblyWriter:"incremental",assemblyBudgetBytes:268435456,assemblyWorkers:4}}' \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger&url=/as1_pe_203.stp' \
SCENARIO_OUT=target/m3-real-step \
node scripts/scenario.mjs ginger-assembly-real-step > target/m3-real-step/run.log 2>&1
```

The scenario has no `start` step: a `doc.new` after `?url=` would discard the imported
document. `headless` Chrome's default panel layout leaves a very narrow viewport; the
scenario hides the side panels for framing only and does not change the app layout. The
external Ginger repository's report tooling re-checks the input signature (50 shapes /
160 faces / 386 edges / 9168 mesh triangles), the directory/CAD-ID invariants, face/edge
picks, directory reuse,
single-part rebuild and device recovery. A single-part revision still rewrites all
directory chunks at the application default 1 KiB chunk capacity; that is recorded, not
claimed as chunk-level incremental editing.

## Running `ginger-assembly-topology-edit` (incremental topology editing)

`ginger-assembly-topology-edit` builds eight OCCT box parts with two instances each, edits one part to
a blind-hole topology, adds and removes a part, and undoes both edits. The scenario also
picks the hole floor after each undo, covering the directory-reuse path that used to leave
CPU-picking entities empty; the initial/topology steps additionally pick the hole rim.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{assemblyStreaming:"native",assemblyWriter:"incremental",assemblyBudgetBytes:268435456}}' \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/m3p1-edit/scenario-results \
node scripts/scenario.mjs ginger-assembly-topology-edit > target/m3p1-edit/scenario.log 2>&1
```

True incremental behavior here is per-part Worker meshing plus mesh/directory caching.
Any part set, BREP or revision change still gets a new directory hash and rewrites all
chunks (`chunkWriteDelta == totalChunks`); there is no chunk-level patch yet. Failure
logs under `target/m3p1-edit/` are kept rather than overwritten.

## Running `ginger-section-planes` (multi-plane section parity)

`ginger-section-planes` creates a box and two `SectionPlaneNode`s, checks the Ginger view
forwards both planes (up to three), enables capping when the device supports it, and
counts the CPU cut-edge segments. It then moves one plane, deletes the other, and clears
both, asserting the segment checksum/count changes.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/m4-section \
node scripts/scenario.mjs ginger-section-planes > target/m4-section/scenario.log 2>&1
```

The screenshots are recorded for manual inspection (the scenario does not assert image
content); the current engine only publishes `statsJson().sectionPixels` at
creation/full validation, so the scenario does not assert it after `redrawView`. CPU picking is not clipped against section planes, and the section
frame/label visual is not rendered by the Ginger backend yet.

## Running `ginger-delete-last-frame` (deleting the last object does not freeze the viewport)

`ginger-delete-last-frame` covers what happens when the document becomes empty. An empty
document must still draw a frame: the origin coordinate frame lives in the transient layer,
and the adapter adds a hidden anchor instance so the engine accepts a scene with no
renderable document instance. The renderer therefore stays alive instead of being freed
(which would leave the last presented frame frozen on the swapchain), the canvas is not
replaced, and CPU picking works against the empty document. The scenario creates a box,
deletes it through `modify.deleteNode`, and asserts the renderer still exists, the canvas is
the same attached one of unchanged size, the view's DOM still carries exactly the view
canvas and the gizmo canvas, and picking returns an empty array instead of throwing;
re-creating a box reuses the same canvas and picking works. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/delete-last-frame/results \
node scripts/scenario.mjs ginger-delete-last-frame
```

## Running `ginger-sketch-lines` (a sketch chain draws without errors)

`ginger-sketch-lines` covers the second segment of a sketch line chain. While the sketch
editor is open, `SketchNode.edgeColors` colours each edge by constraint state and stamps a
`lineWidth` on the edge mesh; the Ginger adapter used to reject both at `addEdges`
("per-segment colors or per-object line width"), so every scene rebuild after the first
segment threw, and the error surfaced both as a failed redraw and as "Async snap pick
failed" in the snap pick. The adapter now writes exactly one line mesh per entity (the
engine permits one line mesh per
CAD id), filters degenerate segments, and carries the mesh's `lineWidth` on that line
geometry, so a per-object width is honoured. The single line mesh has one colour: it uses
the run colour when every run agrees, otherwise the scene-wide uniform edge colour, with
the per-run colours drawn on top by the transient layer (see `ginger-sketch-color`). The
scenario enters a sketch on a box face, draws two chained segments with `sketch.line`, and
asserts no render/pick errors, two edges in the sketch mesh and the extra edge segments in
the renderer input; after `sketch.exit` it rebuilds again and asserts the same plus a
cleared on-top flag. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-lines/results \
node scripts/scenario.mjs ginger-sketch-lines
```

Per-object line width is honoured on the entity's single line mesh; the constraint-state
colour is carried separately — see `ginger-sketch-color` for how.

## Running `ginger-sketch-color` (constraint-state colours on sketch edges)

Three draws a sketch's edges with per-vertex colours: `VisualConfig.sketchFreeColor` for
entities whose constraints do not pin them, the default edge colour for fully constrained
ones. The engine's line geometry has one colour, and each entity can have only one line
mesh, so the adapter writes a single line mesh per entity: it uses that colour when every
run agrees, otherwise the scene-wide uniform edge colour. The per-segment colours are drawn
by the transient layer (`edgeOverlays`): for any visual whose edge mesh carries more than
one colour run, it overlays co-located coloured segments (at equal depth the later draw
wins), keeping each run's dash and the mesh's line width. Edges without per-run colours
(for example MDI / assembly edges) keep the scene-wide colour. The scenario draws a free
line inside a sketch
and samples the rendered pixels around its midpoint: the line must come out blue
(`B − max(R,G) > 60`), and after `sketch.exit` the same line must be back to the default
edge colour. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-color/results \
node scripts/scenario.mjs ginger-sketch-color
```

## Running `ginger-sketch-rectangle` (degenerate preview segments and profile faces)

`ginger-sketch-rectangle` covers two blockers after the sketch line chain. The rectangle
preview builds one single-segment line object per side; when the cursor is aligned with the
first corner (same u or v — what axis snapping produces), two of those sides have identical
endpoints and the engine rejects a line object with no non-degenerate segment ("独立线对象至少
需要一条非退化线段", the engine's "a standalone line object needs at least one non-degenerate
segment"), failing the whole rebuild. The adapter now filters degenerate segments in
both the document and the transient path (`segments.ts`) and skips the line object when nothing
is left. Separately, a closed sketch profile adds a merged face mesh whose ranges all carry the
merge matrix (`MeshUtils.combineFaceMeshData` bakes it into the positions and records it); the
adapter rejected any range with a transform, so a closed sketch could not rebuild after
`sketch.exit`. That check is gone — the baked positions are what gets rendered, and the matrix
is only metadata for sub-shape maths (as in Three). The scenario draws a rectangle, sweeps the
cursor over the aligned position, commits, and asserts no render/pick errors at any step, four
edges in the sketch, the extra edge segments in the renderer input, and a clean rebuild after
`sketch.exit`. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-rectangle/results \
node scripts/scenario.mjs ginger-sketch-rectangle
```

## Running `sketch-create-from-behind` (entering a sketch from the far side of its plane)

The sketch session flies the camera onto the plane's front. When the camera started behind the
picked plane (the ZX datum seen from -Y in this scenario), the flight interpolated the eye along
the straight line between the two eyes — a line that runs through the target. The eye coincided
with the target for a frame, and the Ginger engine rejected the pose ("外部相机目标与 up 不能退化",
the engine's "the camera target and up must not degenerate"), aborting the flight; every later
frame repeated the error. The flight now interpolates the eye on the sphere around the
interpolated target (so the eye-to-target distance stays between two positive distances), turns
the up vector with that orbit and rolls only the leftover — keeping up perpendicular to the view
direction on every frame — and
`fitContent` frames a zero-sized box at Three's empty-content size (800) instead of putting the
eye on the target — an unexpanded empty sketch reports that zero box; once expanded it reports no
bounds and the fit leaves the camera where it is. The scenario puts the camera in the front view,
creates a sketch on the ZX datum from that side, samples the eye-to-target distance on every
flight frame, and asserts the session opens with no errors, the camera ends on the plane's +Y
side, and no sampled frame puts the eye on the target. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-from-behind/results \
node scripts/scenario.mjs sketch-create-from-behind
```

## Running `ginger-point-marker` (point markers are round dots)

Three draws `VertexMeshData` as screen-space points (`PointsMaterial`, no attenuation); the
Ginger adapter used to expand every point into two world-space line segments (one horizontal,
one vertical), so snap points, tracking points, sketch handles and step markers looked like
crosses. The engine has no point sprite, so the transient renderer now draws each marker as a
small sphere: one unit-sphere geometry (`points.ts`, an icosphere with 80 triangles) shared by
every marker, plus one scale/translate instance per point. A sphere reads as a round outline
from any direction; a camera-facing disc would only be round while the camera held still,
because the scene is rebuilt on structural changes, not on orbit. The scenario displays an
8 px red vertex marker on a box's top face, captures a 400×400 still, and measures the red
mask around the projected point: it must form a near-circular blob (fill ratio above 0.5 —
a cross fills about a third of its bounding box — with the bounding-box corners unlit, which
also rejects a square) and the marker must stay visible above the face (`onTop`). Run it with
the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/point-marker/results \
node scripts/scenario.mjs ginger-point-marker
```

The marker keeps the old size convention (the `size` field is a pixel diameter, converted
with `worldPerPixel` at scene-build time), so a zoom without a scene rebuild leaves the
marker's pixel size stale — the same limitation the cross had. The marker colour goes through
the transient unlit material (emissive only), so tone mapping applies, as with other unlit
transient faces.

## Running `ginger-fillet-preview` (the fillet preview is not hidden by the body)

`PreviewVisualOptions.ghost` marks the original body with a whole-shape `faceTransparent`
state while the command previews the result. Three swaps the faces to a 10% material, so the
recessed fillet/chamfer surface stays visible. The Ginger highlighter did not know the state:
it turned it into a whole-entity selection highlight, the body stayed opaque, and the preview
was hidden behind it. The engine has no per-object opacity (a BLEND material would turn on
WBOIT for the whole scene, drop the display to 1× MSAA, and still z-fight the coplanar faces
the preview shares with the body), so the state now hides the body's **surface** instances
(flag bit 4) and leaves the edge instances alone — the preview shows, the body's edges stay
visible, and CPU picking keeps working because it walks geometry BVHs and never looks at
instance flags. A per-face `faceTransparent` (shell/split/boolean face picks) still renders
as a selection. The scenario starts `modify.fillet`, picks the top-front edge, sets the
radius to 80, and asserts the visual is ghosted (surface flags carry bit 4, edge flags do
not), that the incremental flag batch pushes exactly that split, and that escaping restores
the body. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/fillet-preview/results \
node scripts/scenario.mjs ginger-fillet-preview
```

## Running `ginger-opaque-preview` and `ginger-transparent-preview` (transient-only frames)

Both scenarios replace a preview while keeping the same ghost owner. The second update must
not queue display flags or redraw the document scene: the opaque case exercises the 4× color/depth
base path, and the transparent case exercises the 1× path. Each independent frame must match a
forced full frame byte-for-byte.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/transient-preview/results \
node scripts/scenario.mjs ginger-opaque-preview ginger-transparent-preview
```

## Running `ginger-on-top-depth` (on-top surfaces keep their own depth)

On-top geometry (the value arrow, snapshot markers, hover highlights) is drawn over the
scene by pinning it to the near plane. The shader used to force every on-top fragment to
NDC depth 1; with equal depths the pixel keeps whichever fragment the draw order happened
to leave there, so a solid handle (the fillet's cone + cylinder arrow) rendered as a
mottled patchwork of interior triangles. The vertex path now compresses on-top geometry
into a thin band in front of the near plane (`[1-δ, 1]`, δ = 0.01) instead: it still beats
any normal scene depth, but the object keeps its own relative depth, so its near surface
wins and it shades as a solid. The scenario draws two on-top quads behind a box — the near
red one first, the far blue one second — and asserts the centre pixel is red: by draw order
the later blue quad would win, by depth the nearer red one must. Run it with the Ginger
renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/on-top-depth/results \
node scripts/scenario.mjs ginger-on-top-depth
```

## Running `ginger-wireframe` (solid, wireframe and combined view modes)

The Ginger view used to reject the `wireframe` view mode outright. It now mirrors Three's
layer switch: `solid` shows faces only, `wireframe` shows edges only, `solidAndWireframe`
shows both. Faces are turned off by hiding the surface instances (flag bit 4) while the
edge instances stay as they are — the same mechanism the fillet ghost uses — so a mode
switch that only removes faces pushes flags instead of rebuilding geometry; a later
rebuild or patch keeps the state through the adapter's `facesVisible`. CPU picking follows
the mode as well (`includeFaces` / `includeLines`), so wireframe cannot pick a face it does
not draw, and solid cannot pick an edge it hides. The scenario samples the centre of a
box's front face and a 7×7 window on a top edge in each mode: the face pixel must be lit in
solid/combined and background in wireframe, the edge window must stay lit in wireframe, and
face/edge picks must return hits only for what each mode shows. Run it with the Ginger
renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/wireframe/results \
node scripts/scenario.mjs ginger-wireframe
```

## Running `ginger-move-preview` (the move preview does not rebuild the scene)

Temporary visuals (command previews, snap hints, tracking axes, section edges) used to be
applied only by a full scene rebuild: a `transientDirty` revision forced
`replaceCadBinaryScene`, so with 8000 boxes every pointer move during `modify.move`
re-built the whole scene (~1.9 s per frame). Transient changes now go through the engine's
incremental patch path: the previous temporary entities are removed and the current ones
are re-added as small meshes/instances, while the document geometry and instance slots stay
untouched. Transient materials live in a persistent palette (pre-warmed with the common
interaction colours) because a patch cannot add material slots; a colour combination that
was never registered still falls back to one full rebuild, which then registers it. Line
geometry goes through the binary segment buffer of `applyCadPatch` (the patch JSON carries
only offsets and counts, and patch line meshes drop their per-edge ids), so a preview line of
several hundred thousand floats no longer serializes into JSON each frame. The
scenario selects 1000 boxes, runs `modify.move`, moves the pointer three times and asserts
no `replaceCadBinaryScene` call happened, the transient layer was uploaded at least once
(`setTransientScene`), and a non-empty transient visual is on screen; cancelling clears the
transient visual without a rebuild either. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/move-preview/results \
node scripts/scenario.mjs ginger-move-preview
```

## Running `ginger-box-select-leak` (a rubber band cannot get stuck on screen)

`ShowPropertyEventHandler.pointerDown` used to `await` its dimension hit-test before it called
`super.pointerDown`, so `mouse.isDown` and the rubber band were only established after that
pick finished — and under Ginger a pick waits for a real frame. A drag released inside that
window ran `pointerUp` first (nothing was down yet, so it did nothing) and the late
`pointerDown` then armed `isDown` and created the rectangle with no `pointerUp` left to
remove it: the blue selection rectangle stayed on the canvas, and the press selected nothing.
Three never shows the bug because its `detectVisual` settles within the same microtask.

The press (and its rectangle) is now established synchronously, and the awaited hit-test only
decides whether the press landed on a dimension annotation; a gesture revision drops its
result once the pointer has already been released, left or cancelled. The rectangle is
suppressed until that pick answers, so a press on an annotation still shows no rubber band.

The scenario reproduces the ordering with real CDP mouse input by delaying `view.detectVisual`
by 250 ms for one gesture, asserts no leftover rectangle and no stuck `isDown`, restores the
real pick, and then drags a rectangle around a box to check the normal box selection still
selects it. The headless viewport is tiny and the orientation gizmo covers its upper half, so
the scenario disables the gizmo's pointer events (the subject is the rubber band, not the
gizmo).

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/box-select-leak/results \
node scripts/scenario.mjs ginger-box-select-leak
```

## Running `ginger-ghost-solid` and `ginger-shell-ghost` (the original body goes translucent)

`VisualStates.faceTransparent` on a picked body is how shell, boolean, split, simplify, sew and
remove-feature ghost the input so the preview is visible. Three swaps the body's face material
for a 10 % tint; Ginger's highlighter only translated the state into a ghost when
`ShapeTypeUtils.isWhole` accepted the shape type, and a picked solid is `solid`, not `whole` —
so the body stayed opaque (a whole-entity selection highlight instead) and hid the preview.
The state is now ghosted for any whole-entity state without a local index, which is exactly
Three's rule (`setWholeState` applies to whatever the visual is).

The ghost itself is drawn by the engine's transient layer: the surface instance carries
`INSTANCE_FLAG_GHOSTED` (display and C1 skip it; the selection overlay still draws it, so the
hover/selected faces of the body you are picking stay visible), and a 10 % copy of the same
world-space faces is drawn on top, pushed a few depth steps toward the camera so it tints the
coplanar opaque preview the way Three's `polygonOffset` does.

Face-level selections (the opening faces of a shell, the tool body of a boolean, the hovered
face while picking) are drawn by the overlay with a 30 % fill instead of the opaque highlight
— Three's `SELECTED_FACE_STATE` is a 10 % tint plus an outline, and an opaque fill hides the
cavity the command is about to cut. Selected edges stay opaque, and a whole-entity (node)
selection keeps its opaque tint, so ordinary picking looks unchanged.

`ginger-ghost-solid` drives the selection directly and asserts the whole body becomes
translucent (a body pixel's alpha drops from opaque to roughly 10 %) and recovers.
`ginger-shell-ghost` runs the real `modify.shell`: picks the body, asserts the ghost state and
the surface/edge flags, picks an opening face, and checks the hover/selected faces are still
reported while the body is ghosted.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/ghost/results \
node scripts/scenario.mjs ginger-ghost-solid ginger-shell-ghost
```

## Running `ginger-new-document-camera` (drawing the first model does not move the view)

`GingerView` used to auto-frame (`fitInitialFrame`) any view that had never had a camera set
explicitly, and it deliberately left `framed` unset while the document was empty "so later
nodes still get framed". So a fresh document kept the default camera, and the first model
drawn into it ran one `fitContent`: the camera jumped to the model's centre and recomputed
its distance (measured: `(1500,1500,1500)` → `(700.05,700.05,200.05)`, target `(0,0,0)` →
`(520,520,20)`). Three never does this, and every flow that needs framing already does it
explicitly in the app — opening a document (ribbon, home page, drag-and-drop), importing
files, and the assistant's `fit_view`/`fitContent` tool. A second framing policy inside the
render adapter is what made the camera move on its own, so it is gone: the adapter never
frames, and a drawing session leaves the view alone. A view created on a document that
already has content shows that content from the caller's own camera.

The scenario records the default camera of a brand-new document, draws a 40 mm box far from
the origin and asserts the position and target did not move.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/new-document-camera/results \
node scripts/scenario.mjs ginger-new-document-camera
```

## Running `ginger-sketch-select` (selected sketch lines are drawn on top)

The sketch editor draws a selected entity's highlight with
`displayMesh(meshes, { onTop: true })` — a transient line at the near plane. A sketch being
edited is itself on top (`setNodeOnTop`), so the scene line also writes `z = w`. The
transient pass compared depth with a strict `Greater`, and equal depth was rejected: the
highlight was hidden under the entity's own constraint colour everywhere the two lines
overlap, with only a fringe where the quads differed. The transient pipeline now uses
`GreaterEqual` (the transient layer is drawn last; on a tie the later entry wins, matching
Three's `depthTest: false` on-top materials). The scenario draws a free line inside a
sketch, ends the tool with two Escapes, clicks the line to select it, and samples along it:
the selected colour (`selectedEdgeColor`, green) must dominate and the constraint blue must
be gone. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-select/results \
node scripts/scenario.mjs ginger-sketch-select
```

## Running `ginger-sketch-snap` (hovering a sketch point highlights it)

The hover highlight is a transient on-top marker at exactly the same position as the
session's own point marker — two coplanar spheres. The same strict `Greater` tie rejection
made the later (highlight) sphere disappear behind the earlier one, so hovering a sketch
point showed nothing at all (Three turns the endpoint green). With `GreaterEqual` the
highlight sphere draws over the point marker. The scenario draws a free line, ends the
tool, moves the cursor 6 px from an endpoint, and asserts the endpoint shows no green
before and clear green after. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-snap/results \
node scripts/scenario.mjs ginger-sketch-snap
```

## Running `ginger-sketch-point` (a standalone sketch point renders)

`SketchNode.pointCrosses` merges a cross per standalone point entity into the sketch's
edge mesh; those segments come from `pointCrossMesh`, whose `range` is empty — they are
decoration, not kernel edges. The adapter's `edgeId` required a covering `ShapeMeshRange`
and threw "Face/edge range does not cover the display index", so placing a point made every
scene rebuild fail
and the view froze on the previous frame. Edge segments without a range now get a stable
per-node decoration id (drawn, not registered in the face/edge pick mapping). The scenario
places one point with `sketch.point` and asserts no render errors, exactly one sketch
entity and a visible cross. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/sketch-point/results \
node scripts/scenario.mjs ginger-sketch-point
```

## Running `ginger-camera-fly` (view changes animate)

The shared viewport's Fit button, the camera presets and the direction gizmo all call
`lookAt`/`fitContent` with `CAMERA_FLY_DURATION`. The Three backend eases the camera over
that duration; the Ginger controller used to ignore it and jump. It now keeps a transition
(ease-in-out cubic, up rotated by the shortest arc, retargeted from the on-screen pose when
a new pose arrives, cancelled by any gesture, `settle()` lands on the destination) and the
view advances it from its frame loop. The scenario starts from a fixed pose, calls
`lookAt` with a 600 ms duration, and asserts the camera does not jump on the call, sits
between start and destination 180 ms in with a unit up vector, and lands on the exact
destination pose afterwards. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/camera-fly/results \
node scripts/scenario.mjs ginger-camera-fly
```

## Running `ginger-axes` (the world origin axes)

Three's scene carries an `AxesHelper(250)` — red +X, green +Y, blue +Z from the origin —
and the Ginger view had no equivalent. The transient renderer now appends the same three
250 mm lines to its payload (normal, depth-tested lines, occluded by solids like Three's
helper), and the visual context uploads the transient layer once per renderer even when
there are no temp visuals, so the axes appear without waiting for a preview. The scenario
adds a box, looks at the origin, and samples 5×5 windows at +120 mm on X and Y and +40 mm
on Z: each must be dominated by its own channel. Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/axes/results \
node scripts/scenario.mjs ginger-axes
```

## Running `ginger-highlight-colors` (hover and selection read VisualConfig)

Three colours a hovered face with `VisualConfig.highlightFaceColor` (0x99ff00) and a
selected one with `selectedFaceColor` (0x33ff33), edges likewise. The Ginger engine used
fixed shader constants (light blue faces, cyan edges) and the same colour for hover and
selection. The camera uniform now carries four colours (hover face/edge, selected
face/edge), overlay records carry a per-selection selected bit (the selection document
keeps the state per face/edge), and the adapter sends `VisualConfig`'s four values through
`setHighlightColors`, tagging every `setCadSelections` entry with its state. The scenario
selects a whole box and samples the top face under `faceHighlight` then `faceSelected`:
the hover pixel must read yellow-green, the selected pixel green, and the two must differ.
Run it with the Ginger renderer:

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/highlight-colors/results \
node scripts/scenario.mjs ginger-highlight-colors
```

## Running `ginger-dimension` (annotations reach the viewport)

Before the adapter knew about annotations, adding a `DimensionAnnotation` threw
`Ginger does not support: Node type DimensionAnnotation` from `addNode`; the exception left
`ModelManager.addNode` through the node-change notification, broke the annotation
command's preview/commit and left the viewport on its last frame — the “frozen view” a
user sees after dimensioning an edge. Annotations now register with the adapter (they have
no `Shape`, so they stay out of the document record stream and the scene revision) and
draw from the engine's transient layer: dimension/leader lines as unlit lines, arrowheads
and glyph triangles as unlit faces with the Three `polygonOffset` analogue. Text comes from
core's `defaultFontService`, so the scenario waits up to 150 s for the font (a CDN fetch)
and asserts it arrived — the text cannot be drawn before then. The run drives the real
`annotate.dimension` command (two picks plus the label position), then checks the
annotation survives a camera move to the far side of its plane and a delete/undo cycle.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/dimension/results \
node scripts/scenario.mjs ginger-dimension
```

## Running `ginger-sketch-constraint-colors` (a sketch's per-edge colours stay drawable)

The sketch editor colours each edge by constraint state (`SketchNode.edgeColors`, a
per-vertex colour array). The adapter used to split such a mesh into one line mesh per
colour — but the engine's CAD ID map allows one surface mesh and one line mesh per
entity, so the second line reported `EntityId N 已加入场景` (the engine's "EntityId N is
already in the scene"), the scene build failed and the viewport kept its last frame (what
a user sees as “the view froze after dimensioning an edge”). The document line mesh is now always one (its colour only when the whole mesh
agrees, otherwise the scene-wide edge colour) and the per-segment colours draw from the
engine's transient layer afterwards. During an editing session the sketch is on-top, so its
document line is drawn at the near plane; the overlay carries that same on-top flag. Without
it the overlay sat at the true depth, lost to the near-plane document line, and the free
entities stayed in the default edge colour (measured: black lines with blue point markers).
The scenario draws a rectangle,
dimensions its x edge through the real tool, then pins one entity's colour (the state a
fully constrained edge produces), and asserts no render errors, an overlay covering all
four sketch edges split by colour, and that a real middle-drag still pans the camera.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/constraint-colors/results \
node scripts/scenario.mjs ginger-sketch-constraint-colors
```

## Running `ginger-isolate` (isolating nodes hides the rest)

`IView.isolate`/`unisolate` used to throw (`Ginger does not support: isolate`), which the AI
side's `isolate_view` tool hits directly. The adapter now mirrors Three's camera-layer
behaviour with instance flags: every visual outside the isolated set gets the engine's
hidden bit, while picking is left unchanged — Three's raycaster enables all layers, so an
isolated-out object is still clickable. The scenario puts two 300 mm boxes apart along the
screen's horizontal axis, samples both centres before, during and after isolation, and
asserts the neighbour's centre falls to the background while the isolated one stays lit.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/isolate/results \
node scripts/scenario.mjs ginger-isolate
```

## Running `ginger-annotation-pick` (annotations can be picked and box-selected)

Annotations are drawn from the transient layer and have no B-rep shape, so the CPU picker
used to skip them entirely — a dimension could not be clicked to edit it. They now carry a
geometry-less visual identity and participate in picking: segments use a 6 px screen
tolerance, glyph/arrow triangles use exact ray intersections, and rectangle selection uses
the projected bounds of the annotation's segments and triangles (Three's raycaster and
per-annotation boxes respectively). The scenario places a linear dimension on a box,
clicks the middle of its dimension line and drags a rectangle across it, asserting both
`detectVisual` hits map back to the annotation node.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/annotation-pick/results \
node scripts/scenario.mjs ginger-annotation-pick
```

## Running `ginger-line-width` (per-object line width)

`MeshData.lineWidth` used to be ignored — the renderer only had one scene-wide edge width.
Each edge mesh now supplies its own width (`mesh.lineWidth ?? 1`: absent means 1 px), and
the width rides in the line geometry (`GeometryRef.lod_sigma.w`, GCAD `style` bits 8..16
in tenths of a pixel); the vertex shader converts it to an NDC half-width with the
viewport height, and the fragment coverage reads the same value so the drawn thickness and
the coverage agree. The scenario paints the edges white (so the line contrasts against both
the dark background and the lit faces), puts two boxes apart, sets 6 px on the second one's
edge mesh and counts bright pixels across each box's left silhouette; removing the width
must fall back to the default 1 px.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/line-width/results \
node scripts/scenario.mjs ginger-line-width
```

MDI edge rendering has no geometry table and keeps the scene-wide width; streaming
directories carry the width with the geometry (`GeometryRef` is serialised whole), but no
end-to-end streaming scenario asserts it yet.

## Running `ginger-face-material` (per-face materials)

`faceMaterialPair` / `materialId: string[]` used to be rejected outright. A grouped face
mesh is now folded into per-triangle palette indices: the GCAD face record's previously
reserved field carries the material count and the table follows the FaceId table, the
geometry gets the `TRIANGLE_MATERIAL_MARKER` bit, and the vertex shader picks the material
per triangle. The scenario paints the top face of a box red, asserts the top-face samples
turn red while the unpainted front face stays default grey (`FaceMeshData.groups` grows to
two), then clears the pairing and asserts the grey returns.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/face-material/results \
node scripts/scenario.mjs ginger-face-material
```

Per-face materials need the expanded stream: MDI is rejected, and the streaming directory
writer refuses parts whose geometry carries a material table (assembly parts render with
one material per instance).

## Running `ginger-texture` (material textures)

`Material.map` used to be rejected. Textures are now rasterized in the browser (canvas →
RGBA8), deduplicated into a texture payload (`images` + per-material slot references), and
handed to the engine next to the GCAD bytes; the engine packs one atlas page per texture
kind and writes the UV transforms, wraps and page indices into the palette. Because
rasterization is asynchronous the scene first renders untextured and is rebuilt once the
images decode. The scenario generates a red/blue checker PNG as the material's `map`,
samples a grid on the top face until both colours appear, then clears the map and asserts
the samples return to default grey.

```sh
CHILI3D_WEBGPU=1 \
CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
SCENARIO_OUT=target/texture/results \
node scripts/scenario.mjs ginger-texture
```

`map`, `normalMap`, `emissiveMap` and a composited `roughnessMap`/`metalnessMap` (glTF
G/B packing) are supported, along with each texture's `offset`/`repeat`/`rotation`/`center`
(see `ginger-texture-uv`); `bumpMap` is ignored with a warning and assembly streaming
rejects textured materials.

## Running `ginger-texture-uv` (texture offset / repeat / rotation)

The engine now applies each texture slot's UV transform before wrapping, with the same
matrix as Three's `Matrix3.setUvTransform`: the adapter sends chili3d's
`Texture.offset`/`repeat`/`rotation` (degrees, converted to radians)/`center` in the texture
payload, the material GPU layout grew from 10 to 18 `vec4`s (two per slot hold the 2×3
affine), and the shader transforms the interpolated UV before `wrap_coord` and the atlas
mapping. The scenario puts a left-red/right-blue texture on a box top face and samples a
grid across it: baseline shows one split line (`rows 17`, `columns 0`); `repeat=(2,1)`
raises the same-direction transitions to 42; `offset=(0.5,0)` flips all 289 sampled
colours; `rotation=90°` turns the vertical split into a horizontal one (`rows 0`,
`columns 17`).

```sh
CHILI3D_WEBGPU=1 CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' SCENARIO_OUT=target/texture-uv/results node scripts/scenario.mjs ginger-texture-uv
```

The normal-map tangent frame still derives from the raw UV derivatives, so a rotated or
repeated normal map samples at the transformed UV but keeps the untransformed tangent
basis — a documented approximation.

## Running `ginger-create-many` (batch creation stays linear)

The performance-test command creates 8000 boxes in one synchronous loop. Every node add
notified `GingerView.syncSectionNodes`, which rescanned the whole document and called
`view.update()`; `updateSectionFrames` then computed the scene bounding box over every
visual even when no section plane existed. Creation was therefore O(N²) — 31.2 s for 8000
boxes where Three takes 3.8 s — and the same scan ran on every frame (orbit frames
133–233 ms). `syncSectionNodes` now ignores leaf-node records (only a section plane, or a
container that may carry one, triggers the rescan) and calls `update()` only when the
section-plane set actually changed; `updateSectionFrames` returns before `sceneBounds()`
when there is nothing to draw. Batch creation is now flat — the last 1000 nodes are no
slower than the first, ~0.4–0.55 s in total — and orbit frames are ~9 ms on this machine.
The scenario asserts that the last batch is within 4× of the first (the O(N²) version was
about 15×), that 8000 shapes produce 16000 instances (surface + edge), and that the
orbit frames stay finite.

```sh
CHILI3D_WEBGPU=1 CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' node scripts/scenario.mjs ginger-create-many
```

## Running `ginger-progressive-mesh-perf` (progressive Worker meshing vs the blocking frame)

Bodies whose display mesh is built in the Worker pool are drawn as each chunk lands
(`progressiveMesh`, on by default); with the option `false` the first frame waits for the
whole batch, which is what the renderer did before. The scenario adds 100, 1000, 10000 and
50000 distinct box bodies to one document and reports, per size, the first-frame time, the
time until every shape has a mesh (`meshWaitMs`), the total time, and how many coalesced
patches the progressive path asked for (`redraws`). `flushes` is the per-batch report — the
shapes each batch covered, whether it was drawn by a patch, by a whole-scene rebuild, or
deferred to the final frame, and what it cost — with `spentMs` the total cost of the wave's
drawn frames so far and `waves` the number of Worker waves started.
Run it twice — without the bootstrap for progressive, and with it for the blocking baseline:

```sh
CHILI3D_WEBGPU=1 CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
  node scripts/scenario.mjs ginger-progressive-mesh-perf

CHILI3D_WEBGPU=1 \
  CHILI3D_INIT_SCRIPT='globalThis.__chiliTestBootstrap={ginger:{progressiveMesh:false}}' \
  CHILI3D_URL='http://127.0.0.1:8080/?renderer=ginger' \
  node scripts/scenario.mjs ginger-progressive-mesh-perf
```

Measured on one machine (Chrome/Metal, 6-worker pool, one run each):

| bodies | first frame (progressive / blocking) | total (progressive / blocking) | drawn frames |
| ------ | ------------------------------------ | ------------------------------ | ------------ |
| 100    | 318 / 386 ms                         | 418 / 417 ms                   | 1            |
| 1,000  | 141 / 487 ms                         | 538 / 507 ms (+31 ms)          | 3            |
| 10,000 | 464 / 3,234 ms                       | 3,250 / 3,265 ms               | 4            |
| 50,000 | 1,984 / 14,057 ms                    | 16,041 / 14,096 ms (+1.9 s)    | 7            |

The first frame arrives 3.5× earlier for 1000 bodies and 7× earlier for 10000 and 50000, and
the picture fills in three to seven times on the way, where the earlier cumulative-budget
policy drew two; those frames cost the totals the last column's difference — within noise at
1000 and 10000 bodies, and +1.0–1.9 s at 50000 across runs. A batch is drawn by a patch while
it is small, and
by a whole-scene rebuild once it reaches 4096 shapes — a rebuild re-expands and re-uploads the
scene, measured at ~30 µs per scene shape (0.74 s expand, 0.20 s encode, 0.69 s engine replace
for 50000 boxes), while a patch costs a fixed ~0.2 s at that scene plus per-mesh insertion (a
1800-shape patch still cost 0.47 s there). Redraws are paced by the last one's cost (capped at
2 s) and then gated as a duty cycle: a frame may occupy at most 20 % of the clock since the
previous drawn one, and a frame estimated under 150 ms is drawn regardless. That bound is a
share of the _interval_, not of the wave: the scene (and so a redraw's cost) grows linearly
under an import, and with a cumulative budget one estimate that missed by 3 ms froze every
later flush — measured on 50000 boxes, the picture went blank after 1.5 s and stayed blank
until the final frame 11 s later. The duty cycle instead resumes as soon as the clock behind
the last frame can pay for the next one, which is what draws the later frames. The imported
batch itself (node insertion for 50000 bodies) is a ~3.6 s task in both modes and is not part
of this path.

## Integration acceptance and the Safari probe

The integration-acceptance contract lives in the external Ginger repository; it freezes
the current device tier's engineering budgets (loading, directory construction, edit
latency, heap/IndexedDB/wasm high water) and points at the scenario reports above. Missing
or unreadable evidence is `not-evaluated`, never a pass, and the per-platform switches only
make that platform's evidence required. The existing million-instance frozen frame
time/loading/memory thresholds are not changed by this contract.

A minimal Safari probe covers two section planes on a box followed by a 50-ShapeNode STEP
import. It uses the Ginger repository's `safari-webdriver.mjs`; Safari must be fully
quit, “Allow Remote Automation” enabled and macOS unlocked. A locked screen or unavailable
WebGPU is recorded as `blocked`, not as a pass.
