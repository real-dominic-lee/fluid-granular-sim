// ---------------------------------------------------------------------------
// The simulation. It runs in a Web Worker (a background thread) so the
// page stays smooth while we calculate.
//
// The world is a grid of cells, one number per cell:
//   EMPTY = 0   SAND = 1   WATER = 2   WET SAND = 3
// A few extra grids store per-cell facts: how fast it is falling, and
// (for wet sand) how long until it dries out.
//
// Most cells are asleep most of the time: they only wake up when a
// neighbour changes. That is what makes this fast enough to run at
// 60 steps per second on a full-screen grid.
// ---------------------------------------------------------------------------
const EMPTY = 0, SAND = 1, WATER = 2, WET = 3;

const TICK_MS = 1000 / 60;   // one simulation step every 1/60 second
const MAX_NEW_CELLS = 6000;  // safety cap on brush painting per step
const DRY_TICKS = 1200;      // wet sand needs this many steps exposed to dry

let W = 0, H = 0;            // grid width / height in cells
let grid;                    // the material in each cell
let fallSpeed;               // how many cells per step it falls right now
let dryTimer;                // wet sand only: steps left until dry
let active = [];             // cells to update on the next step
let upcoming = [];           // cells queued for the step after that
let queued;                  // queued[i] = 1 while cell i waits in `upcoming`
let stepped;                 // stepped[i] = 1 once cell i has had its turn this tick
let paintQueue = [];         // brush strokes waiting to be applied
let dirtyTop = 0, dirtyBot = -1; // top/bottom rows that changed (for rendering)

// Cells are stored in one long list, row by row. Cell number i sits at
// column i % W and row (i / W) | 0 (integer division). idx goes back.
const idx = (x, y) => y * W + x;

// Forget the whole world and make a fresh empty grid of this size.
function makeGrid(w, h) {
    W = w; H = h;
    grid = new Uint8Array(W * H);
    fallSpeed = new Uint8Array(W * H);
    dryTimer = new Uint16Array(W * H);
    queued = new Uint8Array(W * H);
    stepped = new Uint8Array(W * H);
    active = []; upcoming = []; paintQueue = [];
    dirtyTop = H; dirtyBot = -1; // nothing has changed yet
}

// Remember that row i lives on changed, so we re-send it to the screen.
function markDirty(i) {
    const y = (i / W) | 0;
    if (y < dirtyTop) dirtyTop = y;
    if (y > dirtyBot) dirtyBot = y;
}

// Put a cell on the list to be looked at next step (once only).
function queue(i) {
    if (!queued[i]) {
        queued[i] = 1;
        upcoming.push(i);
        markDirty(i);
    }
}

// Wake up a cell and everything touching it (the 3x3 area around it).
// Sleeping sand with nothing below it can only fall once it is awake.
function wake(i) {
    const x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx >= 0 && nx < W) queue(idx(nx, ny));
        }
    }
}

// Move the cell at `from` into the empty cell at `to`.
// Its speed and dry-timer travel with it.
function moveCell(from, to) {
    grid[to] = grid[from];
    fallSpeed[to] = fallSpeed[from];
    dryTimer[to] = dryTimer[from];
    grid[from] = EMPTY;
    fallSpeed[from] = 0;
    dryTimer[from] = 0;
    stepped[from] = 1; stepped[to] = 1; // neither cell moves twice this tick
    markDirty(from); markDirty(to);
}

// Swap two occupied cells (e.g. sand sinking through water).
// Each cell keeps its own speed and dry-timer.
function swapCells(a, b) {
    const g = grid[a], s = fallSpeed[a], t = dryTimer[a];
    grid[a] = grid[b]; fallSpeed[a] = fallSpeed[b]; dryTimer[a] = dryTimer[b];
    grid[b] = g; fallSpeed[b] = s; dryTimer[b] = t;
    stepped[a] = 1; stepped[b] = 1;
    markDirty(a); markDirty(b);
}

// Dry sand that just landed in water turns into wet sand.
function becomeWet(i) {
    if (grid[i] === SAND) {
        grid[i] = WET;
        dryTimer[i] = DRY_TICKS;
    }
}

// Apply all brush strokes that arrived since the last step.
// A stroke is { stamps, radius, mat }: stamp a circle of `mat`
// at each stamp point. mat = EMPTY means erase.
function applyPaints() {
    let created = 0;
    for (const stroke of paintQueue) {
        const r = stroke.radius;
        for (const s of stroke.stamps) {
            for (let dy = -r; dy <= r; dy++) {
                const y = s.y + dy;
                if (y < 0 || y >= H) continue;
                for (let dx = -r; dx <= r; dx++) {
                    if (dx * dx + dy * dy > r * r) continue; // outside the circle
                    if (Math.random() < 0.12) continue;      // slightly ragged edge
                    const x = s.x + dx;
                    if (x < 0 || x >= W) continue;
                    const i = idx(x, y);
                    if (stroke.mat === EMPTY) {
                        if (grid[i] !== EMPTY) {
                            grid[i] = EMPTY;
                            fallSpeed[i] = 0;
                            dryTimer[i] = 0;
                            queue(i);
                            wake(i); // neighbours may fall into the gap
                        }
                        continue;
                    }
                    if (grid[i] !== EMPTY) continue; // only paint into empty space
                    grid[i] = stroke.mat;
                    fallSpeed[i] = 0;
                    dryTimer[i] = 0;
                    queue(i);
                    if (++created >= MAX_NEW_CELLS) { paintQueue = []; return; }
                }
            }
        }
    }
    paintQueue = [];
}

// Run one simulation step: paint, then update every awake cell once.
// Updating forwards on one step and backwards on the next avoids
// always favouring the same side of a pile.
let forwards = true;
function update() {
    applyPaints();
    const t = active; active = upcoming; upcoming = t; upcoming.length = 0;
    for (const i of active) { queued[i] = 0; stepped[i] = 0; } // fresh turns
    forwards = !forwards;
    if (forwards) for (let k = 0; k < active.length; k++) stepCell(active[k]);
    else for (let k = active.length - 1; k >= 0; k--) stepCell(active[k]);
}

function stepCell(i) {
    if (stepped[i]) return; // already moved (or was swapped) this tick
    stepped[i] = 1;
    const mat = grid[i];
    if (mat === EMPTY) return; // it moved away or was erased earlier this step
    const x = i % W, y = (i / W) | 0; // x = column, y = row
    if (mat === WATER) stepWater(i, x, y);
    else stepGrain(i, x, y, mat === WET);
}

// ---- SAND and WET SAND ----------------------------------------------------
function stepGrain(i, x, y, wet) {
    const below = y + 1 < H ? i + W : -1;

    // 1. Fall straight down, faster and faster the longer it falls.
    //    Moving one cell at a time means it can never tunnel through
    //    the floor. In water it swaps down one cell and loses speed.
    if (below >= 0 && (grid[below] === EMPTY || grid[below] === WATER)) {
        const topSpeed = wet ? 6 : 10; // wet sand sinks slowly
        const speed = Math.min(fallSpeed[i] + 1, topSpeed);
        let cur = i, steps = 0, inWater = false;
        while (steps < speed) {
            const b = cur + W;
            if (b >= W * H) break;
            if (grid[b] === WATER) {
                swapCells(cur, b);
                becomeWet(b);
                inWater = true;
                cur = b; steps++;
                break; // water is thick: sink one cell, then stop
            }
            if (grid[b] !== EMPTY) break; // hit something solid
            moveCell(cur, b);
            cur = b; steps++;
        }
        if (cur !== i) {
            fallSpeed[cur] = inWater ? 1 : steps;
            queue(cur);
            wake(i); // cells by where it was may now fall
            if (cur - i !== W) wake(cur);
            return;
        }
    }
    fallSpeed[i] = 0;

    // 2. Slide diagonally off a slope (this is what makes piles).
    //    Try a random side first so piles do not lean. The side cell
    //    must be free too, otherwise grains slip through corners.
    if (below >= 0) {
        const first = Math.random() < 0.5 ? -1 : 1;
        for (const d of [first, -first]) {
            const nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d;
            if (grid[dest] === EMPTY && grid[i + d] === EMPTY) {
                if (wet && Math.random() > 0.5) continue; // wet sand clings
                moveCell(i, dest);
                fallSpeed[dest] = 1;
                queue(dest);
                wake(i);
                return;
            }
            if (grid[dest] === WATER && grid[i + d] !== SAND && grid[i + d] !== WET) {
                swapCells(i, dest); // sink diagonally through water
                becomeWet(dest);
                fallSpeed[dest] = 1;
                fallSpeed[i] = 0;
                queue(dest);
                queue(i);
                wake(dest);
                return;
            }
        }
    }

    // 3. Standing still. Wet sand exposed to air slowly dries out,
    //    and stays awake while it does (top layer first, then down).
    if (wet && y > 0 && grid[i - W] === EMPTY) {
        if (--dryTimer[i] <= 0) {
            grid[i] = SAND;
            wake(i);
        } else {
            queue(i);
        }
    }
}

// ---- WATER ----------------------------------------------------------------
function stepWater(i, x, y) {
    const below = y + 1 < H ? i + W : -1;

    // 1. Fall down, accelerating. Landing on something stops it.
    if (below >= 0 && grid[below] === EMPTY) {
        const speed = Math.min(fallSpeed[i] + 2, 12);
        let cur = i, steps = 0;
        while (steps < speed) {
            const b = cur + W;
            if (b >= W * H || grid[b] !== EMPTY) break;
            moveCell(cur, b);
            cur = b; steps++;
        }
        const stillFalling = steps === speed && cur + W < W * H && grid[cur + W] === EMPTY;
        fallSpeed[cur] = stillFalling ? speed : 0;
        queue(cur);
        wake(i);
        if (cur - i !== W) wake(cur);
        return;
    }
    fallSpeed[i] = 0;

    // 2. Flow diagonally downhill, random side first, no corner-cutting.
    if (below >= 0) {
        const first = Math.random() < 0.5 ? -1 : 1;
        for (const d of [first, -first]) {
            const nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d;
            if (grid[dest] === EMPTY && grid[i + d] === EMPTY) {
                moveCell(i, dest);
                fallSpeed[dest] = 1;
                queue(dest);
                wake(i);
                return;
            }
        }
    }

    // 3. Slowly soak into dry sand it is touching. The water cell is
    //    used up and the sand turns wet. It keeps retrying while awake.
    let sand = -1;
    if (below >= 0 && grid[below] === SAND) sand = below;
    else if (x > 0 && grid[i - 1] === SAND) sand = i - 1;
    else if (x < W - 1 && grid[i + 1] === SAND) sand = i + 1;
    if (sand >= 0 && Math.random() < 0.06) {
        grid[sand] = WET;
        dryTimer[sand] = DRY_TICKS;
        fallSpeed[sand] = 0;
        grid[i] = EMPTY;
        fallSpeed[i] = 0;
        dryTimer[i] = 0;
        queue(sand);
        wake(sand);
        markDirty(i);
        return;
    }

    // 4. Spread sideways to level out, but only if there is water below
    //    this cell (depth to shed). A cell resting on solid ground stays
    //    put, so flat puddles settle and sleep instead of shuffling
    //    sideways forever. (Flow over a lip is handled by steps 1-2.)
    if (below >= 0 && grid[below] === WATER) {
        let left = 0, right = 0;
        while (left < 5 && x - left - 1 >= 0 && grid[i - left - 1] === EMPTY) left++;
        while (right < 5 && x + right + 1 < W && grid[i + right + 1] === EMPTY) right++;
        let dir = 0;
        if (left > right) dir = -1;
        else if (right > left) dir = 1;
        else if (left > 0 && right > 0) dir = Math.random() < 0.5 ? -1 : 1;
        else if (left > 0) dir = -1;
        else if (right > 0) dir = 1;
        if (dir !== 0) {
            moveCell(i, i + dir);
            queue(i + dir);
            wake(i);
            return;
        }
    }

    if (sand >= 0) queue(i); // stay awake to keep soaking
}

// ---- clearing and resizing --------------------------------------------------

// Remove everything.
function clearGrid() {
    grid.fill(EMPTY);
    fallSpeed.fill(0);
    dryTimer.fill(0);
    queued.fill(0);
    active = []; upcoming = []; paintQueue = [];
    dirtyTop = 0; dirtyBot = H - 1; // everything changed: redraw all rows
}

// Keep whatever fits in the new size, drop the rest.
function resizeGrid(newW, newH) {
    const oldW = W, oldH = H, oldGrid = grid, oldSpeed = fallSpeed, oldDry = dryTimer;
    makeGrid(newW, newH);
    const copyW = Math.min(oldW, newW), copyH = Math.min(oldH, newH);
    for (let y = 0; y < copyH; y++) {
        for (let x = 0; x < copyW; x++) {
            const from = y * oldW + x, to = idx(x, y);
            if (oldGrid[from] !== EMPTY) {
                grid[to] = oldGrid[from];
                fallSpeed[to] = oldSpeed[from];
                dryTimer[to] = oldDry[from];
                queue(to);
            }
        }
    }
    dirtyTop = 0; dirtyBot = H - 1;
}

// ---- running the simulation -------------------------------------------------

let lastTime = 0, debt = 0, tickCount = 0, ticksAtStats = 0, statsTime = 0;

function loop(now) {
    if (!lastTime) lastTime = now;
    debt += now - lastTime;
    lastTime = now;

    let steps = 0;
    while (debt >= TICK_MS && steps < 3) {
        update();
        debt -= TICK_MS;
        steps++;
        tickCount++;
    }
    if (debt > TICK_MS * 3) debt = 0; // far behind: slow down, don't spiral

    // Send only the changed rows to the screen (cheap).
    if (dirtyBot >= dirtyTop) {
        const rows = dirtyBot - dirtyTop + 1;
        const out = new Uint8Array(rows * W);
        out.set(grid.subarray(dirtyTop * W, (dirtyBot + 1) * W));
        self.postMessage({ type: 'render', buf: out.buffer, y0: dirtyTop, rows }, [out.buffer]);
        dirtyTop = H; dirtyBot = -1;
    }

    // Twice a second, report simple facts for the stats box.
    // Counting cells by scanning the grid here is fine at this rate,
    // and saves updating counters on every single move.
    if (now - statsTime >= 500) {
        const ticksPerSecond = Math.round((tickCount - ticksAtStats) * 1000 / Math.max(1, now - statsTime));
        ticksAtStats = tickCount;
        statsTime = now;
        const counts = [0, 0, 0, 0];
        for (const cell of grid) if (cell !== EMPTY) counts[cell]++;
        self.postMessage({ type: 'stats', active: active.length, tps: ticksPerSecond, counts });
    }

    setTimeout(loop, Math.max(0, Math.min(TICK_MS, TICK_MS - debt)));
}

// Messages from the main thread: init / paint / clear / resize.
self.onmessage = e => {
    const d = e.data;
    if (d.type === 'init') {
        if (W > 0) { resizeGrid(d.w, d.h); return; } // already running: just resize
        makeGrid(d.w, d.h);
        lastTime = performance.now();
        statsTime = lastTime;
        setTimeout(loop, 0);
    } else if (W === 0) {
        return; // not initialised yet
    } else if (d.type === 'paint') {
        paintQueue.push(d); // { type, stamps, radius, mat }
    } else if (d.type === 'clear') {
        clearGrid();
    } else if (d.type === 'resize') {
        resizeGrid(d.w, d.h);
    }
};
