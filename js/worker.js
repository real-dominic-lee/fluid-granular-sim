// Web Worker simulation: 0 = empty, 1 = sand, 2 = water, 3 = wet sand.
// Cells sleep until woken by a neighbor change.
const EMPTY = 0, SAND = 1, WATER = 2, WET = 3;
const TICK_MS = 1000 / 60, MAX_PAINT = 6000, DRY_TICKS = 1200;

let W = 0, H = 0, N = 0;
let grid, fallSpeed, dryTimer, queued, stepped, renderBuf;
let active = [], upcoming = [], paintQueue = [];
let counts = [0, 0, 0, 0];
let dirtyTop = 0, dirtyBot = -1;
let tick = 1, forwards = true;

function makeGrid(w, h) {
    W = w; H = h; N = w * h;
    grid = new Uint8Array(N);
    fallSpeed = new Uint8Array(N);
    dryTimer = new Uint16Array(N);
    queued = new Uint8Array(N);
    stepped = new Uint8Array(N);
    renderBuf = new Uint8Array(N);
    active.length = 0; upcoming.length = 0; paintQueue.length = 0;
    counts.fill(0);
    tick = 1;
    dirtyTop = H; dirtyBot = -1;
}

function markDirty(i) {
    const y = (i / W) | 0;
    if (y < dirtyTop) dirtyTop = y;
    if (y > dirtyBot) dirtyBot = y;
}

function queue(i) {
    if (grid[i] && !queued[i]) {
        queued[i] = 1;
        upcoming.push(i);
    }
}

function wake(i) {
    const x = i % W, y = (i / W) | 0;
    const y0 = y > 0 ? y - 1 : 0, y1 = y + 1 < H ? y + 1 : H - 1;
    const x0 = x > 0 ? x - 1 : 0, x1 = x + 1 < W ? x + 1 : W - 1;
    for (let ny = y0; ny <= y1; ny++) {
        const row = ny * W;
        for (let nx = x0; nx <= x1; nx++) queue(row + nx);
    }
}

function moveCell(from, to) {
    grid[to] = grid[from]; fallSpeed[to] = fallSpeed[from]; dryTimer[to] = dryTimer[from];
    grid[from] = EMPTY; fallSpeed[from] = 0; dryTimer[from] = 0;
    stepped[from] = stepped[to] = tick;
    markDirty(from); markDirty(to);
}

function swapCells(a, b) {
    const g = grid[a], s = fallSpeed[a], t = dryTimer[a];
    grid[a] = grid[b]; fallSpeed[a] = fallSpeed[b]; dryTimer[a] = dryTimer[b];
    grid[b] = g; fallSpeed[b] = s; dryTimer[b] = t;
    stepped[a] = stepped[b] = tick;
    markDirty(a); markDirty(b);
}

function becomeWet(i) {
    if (grid[i] === SAND) {
        grid[i] = WET; dryTimer[i] = DRY_TICKS;
        counts[SAND]--; counts[WET]++;
        markDirty(i);
    }
}

function applyPaints() {
    for (let p = 0; p < paintQueue.length; p++) {
        const s = paintQueue[p];
        const r = s.r, r2 = r * r, step = Math.max(1, (r * 0.6) | 0);
        const dist = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
        const n = dist ? Math.max(1, Math.ceil(dist / step)) : 0;
        let created = 0;
        for (let k = dist ? 1 : 0; k <= n && created < MAX_PAINT; k++) {
            const t = n ? k / n : 0;
            const cx = Math.round(s.x0 + (s.x1 - s.x0) * t);
            const cy = Math.round(s.y0 + (s.y1 - s.y0) * t);
            const y0 = Math.max(0, cy - r), y1 = Math.min(H - 1, cy + r);
            const x0 = Math.max(0, cx - r), x1 = Math.min(W - 1, cx + r);
            for (let y = y0; y <= y1 && created < MAX_PAINT; y++) {
                const dy = y - cy, dy2 = dy * dy, row = y * W;
                for (let x = x0; x <= x1; x++) {
                    const dx = x - cx;
                    if (dx * dx + dy2 > r2) continue;
                    const i = row + x;
                    if (s.mat === EMPTY) {
                        const prev = grid[i];
                        if (prev) {
                            counts[prev]--;
                            grid[i] = EMPTY; fallSpeed[i] = 0; dryTimer[i] = 0;
                            markDirty(i); wake(i);
                        }
                    } else if (grid[i] === EMPTY && Math.random() < s.density) {
                        grid[i] = s.mat; fallSpeed[i] = 0; dryTimer[i] = 0;
                        counts[s.mat]++;
                        markDirty(i); queue(i);
                        if (++created >= MAX_PAINT) break;
                    }
                }
            }
        }
    }
    paintQueue.length = 0;
}

function update() {
    applyPaints();
    if (++tick > 255) { stepped.fill(0); tick = 1; }
    const tmp = active; active = upcoming; upcoming = tmp; upcoming.length = 0;
    const len = active.length;
    for (let k = 0; k < len; k++) queued[active[k]] = 0;
    forwards = !forwards;
    if (forwards) for (let k = 0; k < len; k++) stepCell(active[k]);
    else for (let k = len - 1; k >= 0; k--) stepCell(active[k]);
}

function stepCell(i) {
    if (stepped[i] === tick) return;
    stepped[i] = tick;
    const mat = grid[i];
    if (mat === EMPTY) return;
    const x = i % W, y = (i / W) | 0;
    if (mat === WATER) stepWater(i, x, y);
    else stepGrain(i, x, y, mat === WET);
}

function stepGrain(i, x, y, wet) {
    const below = y + 1 < H ? i + W : -1;

    // 1. Fall straight down, accelerating; sink 1 cell into water.
    if (below >= 0 && (grid[below] === EMPTY || grid[below] === WATER)) {
        const speed = Math.min(fallSpeed[i] + 1, wet ? 6 : 10);
        let cur = i, steps = 0;
        while (steps < speed && cur + W < N && grid[cur + W] === EMPTY) { cur += W; steps++; }
        const hitWater = steps < speed && cur + W < N && grid[cur + W] === WATER;
        if (cur !== i) moveCell(i, cur);
        if (hitWater) {
            const b = cur + W;
            if (!wet) {
                counts[WATER]--;
                moveCell(cur, b);
                becomeWet(b);
            } else {
                swapCells(cur, b);
                fallSpeed[cur] = 0;
                queue(cur);
            }
            cur = b; steps++;
        }
        fallSpeed[cur] = hitWater ? 1 : steps;
        queue(cur); wake(i);
        if (cur - i !== W) wake(cur);
        return;
    }
    fallSpeed[i] = 0;

    // 2. Slide diagonally off a slope (or absorb/sink diagonally into water).
    if (below >= 0) {
        const first = Math.random() < 0.5 ? -1 : 1;
        for (let t = 0; t < 2; t++) {
            const d = t ? -first : first, nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d, side = grid[i + d];
            if (grid[dest] === EMPTY && side === EMPTY) {
                if (wet && Math.random() > 0.5) continue;
                moveCell(i, dest);
                fallSpeed[dest] = 1;
                queue(dest); wake(i);
                return;
            }
            if (grid[dest] === WATER && side !== SAND && side !== WET) {
                if (!wet) {
                    counts[WATER]--;
                    moveCell(i, dest);
                    becomeWet(dest);
                    fallSpeed[dest] = 1;
                    queue(dest); wake(i); wake(dest);
                    return;
                }
                swapCells(i, dest);
                fallSpeed[dest] = 1; fallSpeed[i] = 0;
                queue(dest); queue(i); wake(i); wake(dest);
                return;
            }
        }
    }

    // 3. Percolate excess absorbed water down into dry/unsaturated sand.
    if (wet && dryTimer[i] > DRY_TICKS) {
        const d1 = Math.random() < 0.5 ? -1 : 1, d2 = -d1;
        let dry = -1;
        if (below >= 0 && grid[below] === SAND) dry = below;
        else if (below >= 0 && x + d1 >= 0 && x + d1 < W && grid[below + d1] === SAND) dry = below + d1;
        else if (below >= 0 && x + d2 >= 0 && x + d2 < W && grid[below + d2] === SAND) dry = below + d2;
        else if (x + d1 >= 0 && x + d1 < W && grid[i + d1] === SAND) dry = i + d1;
        else if (x + d2 >= 0 && x + d2 < W && grid[i + d2] === SAND) dry = i + d2;
        else if (y > 0 && grid[i - W] === SAND) dry = i - W;
        if (dry >= 0) {
            dryTimer[i] = DRY_TICKS;
            becomeWet(dry);
            wake(i); wake(dry);
            return;
        }
        if (below >= 0) {
            let pass = -1;
            if (grid[below] === WET && dryTimer[below] <= DRY_TICKS) pass = below;
            else if (x + d1 >= 0 && x + d1 < W && grid[below + d1] === WET && dryTimer[below + d1] <= DRY_TICKS) pass = below + d1;
            else if (x + d2 >= 0 && x + d2 < W && grid[below + d2] === WET && dryTimer[below + d2] <= DRY_TICKS) pass = below + d2;
            if (pass >= 0) {
                dryTimer[i] = DRY_TICKS;
                dryTimer[pass] = DRY_TICKS + 1;
                queue(pass); wake(i);
                return;
            }
        }
    }

    // 4. Exposed wet sand dries out over time.
    if (wet && y > 0 && grid[i - W] === EMPTY) {
        if (--dryTimer[i] <= 0) {
            grid[i] = SAND; counts[WET]--; counts[SAND]++;
            markDirty(i); wake(i);
        } else {
            queue(i);
        }
    }
}

function absorbWater(i, target, isDry) {
    if (isDry) becomeWet(target);
    else { dryTimer[target] = DRY_TICKS + 1; queue(target); }
    grid[i] = EMPTY; fallSpeed[i] = 0; dryTimer[i] = 0;
    counts[WATER]--;
    markDirty(i); wake(i); wake(target);
}

function stepWater(i, x, y) {
    const below = y + 1 < H ? i + W : -1;

    // 1. Fall straight down, accelerating.
    if (below >= 0 && grid[below] === EMPTY) {
        const speed = Math.min((fallSpeed[i] & 15) + 2, 12);
        let cur = i, steps = 0;
        while (steps < speed && cur + W < N && grid[cur + W] === EMPTY) { cur += W; steps++; }
        moveCell(i, cur);
        fallSpeed[cur] = (cur + W < N && grid[cur + W] === EMPTY) ? speed : 0;
        queue(cur); wake(i);
        if (cur - i !== W) wake(cur);
        return;
    }
    fallSpeed[i] &= 0xC0; // landed: clear fall speed, keep horizontal flow dir

    // 2. Immediately soak into touching dry sand (water disappears, sand turns wet).
    const first = Math.random() < 0.5 ? -1 : 1, second = -first;
    let sand = -1;
    if (below >= 0 && grid[below] === SAND) sand = below;
    else if (x + first >= 0 && x + first < W && grid[i + first] === SAND) sand = i + first;
    else if (x + second >= 0 && x + second < W && grid[i + second] === SAND) sand = i + second;
    else if (below >= 0 && x + first >= 0 && x + first < W && grid[below + first] === SAND) sand = below + first;
    else if (below >= 0 && x + second >= 0 && x + second < W && grid[below + second] === SAND) sand = below + second;
    else if (y > 0 && grid[i - W] === SAND) sand = i - W;
    if (sand >= 0) { absorbWater(i, sand, true); return; }

    // 3. Percolate downward into unsaturated wet sand directly underneath.
    if (below >= 0 && grid[below] === WET && dryTimer[below] <= DRY_TICKS) {
        absorbWater(i, below, false);
        return;
    }

    // 4. Flow diagonally downhill.
    if (below >= 0) {
        for (let t = 0; t < 2; t++) {
            const d = t ? second : first, nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d;
            if (grid[dest] === EMPTY && grid[i + d] === EMPTY) {
                moveCell(i, dest);
                fallSpeed[dest] = d > 0 ? 0x41 : 0x81;
                queue(dest); wake(i);
                return;
            }
        }
    }

    // 5. Wick sideways into adjacent unsaturated wet sand.
    if (x + first >= 0 && x + first < W && grid[i + first] === WET && dryTimer[i + first] <= DRY_TICKS) {
        absorbWater(i, i + first, false); return;
    }
    if (x + second >= 0 && x + second < W && grid[i + second] === WET && dryTimer[i + second] <= DRY_TICKS) {
        absorbWater(i, i + second, false); return;
    }

    // 6. Glide sideways over water (high 2 bits of fallSpeed store flow dir).
    if (below >= 0 && grid[below] === WATER) {
        let l = 0, r = 0;
        while (l < 5 && x - l > 0 && grid[i - l - 1] === EMPTY) l++;
        while (r < 5 && x + r + 1 < W && grid[i + r + 1] === EMPTY) r++;
        const saved = fallSpeed[i] & 0xC0;
        let dir = saved === 0x40 ? 1 : saved === 0x80 ? -1 : 0;
        if (!dir) dir = l > r ? -1 : r > l ? 1 : l > 0 ? (Math.random() < 0.5 ? -1 : 1) : 0;
        const max = dir < 0 ? l : dir > 0 ? r : 0;
        if (max > 0) {
            let dest = i;
            for (let s = 1; s <= max; s++) {
                dest = i + dir * s;
                if (grid[dest + W] === EMPTY) break;
            }
            moveCell(i, dest);
            fallSpeed[dest] = dir > 0 ? 0x40 : 0x80;
            queue(dest); wake(i);
            return;
        }
        fallSpeed[i] = 0;
    }
}

function clearGrid() {
    grid.fill(EMPTY); fallSpeed.fill(0); dryTimer.fill(0); queued.fill(0); stepped.fill(0);
    active.length = 0; upcoming.length = 0; paintQueue.length = 0;
    counts.fill(0);
    tick = 1;
    dirtyTop = 0; dirtyBot = H - 1;
}

function resizeGrid(newW, newH) {
    const oldW = W, oldH = H, oldGrid = grid, oldSpeed = fallSpeed, oldDry = dryTimer;
    makeGrid(newW, newH);
    const copyW = Math.min(oldW, newW), copyH = Math.min(oldH, newH);
    for (let y = 0; y < copyH; y++) {
        const srcRow = y * oldW, dstRow = y * W;
        for (let x = 0; x < copyW; x++) {
            const mat = oldGrid[srcRow + x];
            if (mat !== EMPTY) {
                const to = dstRow + x;
                grid[to] = mat; fallSpeed[to] = oldSpeed[srcRow + x]; dryTimer[to] = oldDry[srcRow + x];
                counts[mat]++;
                queue(to);
            }
        }
    }
    dirtyTop = 0; dirtyBot = H - 1;
}

let lastTime = 0, debt = 0, tickCount = 0, ticksAtStats = 0, statsTime = 0;

function loop() {
    const now = performance.now();
    debt += now - lastTime;
    lastTime = now;

    let steps = 0;
    while (debt >= TICK_MS && steps < 3) {
        update();
        debt -= TICK_MS;
        steps++; tickCount++;
    }
    if (debt > TICK_MS * 3) debt = 0;

    if (dirtyBot >= dirtyTop && renderBuf) {
        const rows = dirtyBot - dirtyTop + 1;
        renderBuf.set(grid.subarray(dirtyTop * W, (dirtyBot + 1) * W), 0);
        const buf = renderBuf.buffer;
        renderBuf = null;
        self.postMessage({ type: 'render', buf, w: W, h: H, y0: dirtyTop, rows }, [buf]);
        dirtyTop = H; dirtyBot = -1;
    }

    if (now - statsTime >= 500) {
        const tps = Math.round((tickCount - ticksAtStats) * 1000 / Math.max(1, now - statsTime));
        ticksAtStats = tickCount;
        statsTime = now;
        self.postMessage({ type: 'stats', active: active.length, tps, counts: counts.slice() });
    }

    setTimeout(loop, Math.max(0, Math.min(TICK_MS, TICK_MS - debt)));
}

self.onmessage = e => {
    const d = e.data;
    if (d.type === 'init') {
        if (W > 0) { resizeGrid(d.w, d.h); return; }
        makeGrid(d.w, d.h);
        lastTime = statsTime = performance.now();
        setTimeout(loop, 0);
    } else if (W === 0) {
        return;
    } else if (d.type === 'paint') {
        paintQueue.push(d);
    } else if (d.type === 'ack') {
        if (d.buf.byteLength === N) renderBuf = new Uint8Array(d.buf);
    } else if (d.type === 'clear') {
        clearGrid();
    } else if (d.type === 'resize') {
        resizeGrid(d.w, d.h);
    }
};
