const MAT = { EMPTY: 0, SAND: 1, WATER: 2, WET_SAND: 3 };

const TPS = 60;
const TICK_MS = 1000 / TPS;
// Each size unit spawns this many cells (matches "Spawn: N * 5" in main.js stats).
const SPAWN_PER_UNIT = 5;

// --- Fast xorshift RNG ---
let rngSeed = 0x243f6a88;
function frand() {
    rngSeed ^= rngSeed << 13;
    rngSeed ^= rngSeed >> 17;
    rngSeed ^= rngSeed << 5;
    return (rngSeed >>> 0) / 4294967296;
}

class PhysicsEngine {
    constructor(w, h) {
        this.W = w; this.H = h;
        const n = w * h;
        this.grid = new Uint8Array(n);
        this.upd = new Uint8Array(n);
        this.maxA = n;
        this.actL = new Int32Array(n);
        this.nxtL = new Int32Array(n);
        this.ep = new Uint32Array(n);
        this.epc = 0; this.actC = 0; this.nxtC = 0;
        this.paintQ = [];
        this.dMin = h; this.dMax = -1;
        this.alt = false;
    }

    addA(i) {
        const W = this.W;
        const y = (i / W) | 0;
        if (y < this.dMin) this.dMin = y;
        if (y > this.dMax) this.dMax = y;
        if (this.ep[i] !== this.epc && this.nxtC < this.maxA) {
            this.ep[i] = this.epc;
            this.nxtL[this.nxtC++] = i;
        }
    }

    wake(i) {
        const W = this.W, H = this.H, ep = this.ep, epc = this.epc, nxtL = this.nxtL;
        let nc = this.nxtC;
        const N = W * H;
        const x = i % W, y = (i / W) | 0;
        const add = idx => { if (idx >= 0 && idx < N && ep[idx] !== epc && nc < this.maxA) { ep[idx] = epc; nxtL[nc++] = idx; } };
        if (y > 0) { if (x > 0) add(i - W - 1); add(i - W); if (x < W - 1) add(i - W + 1); }
        if (x > 0) add(i - 1);
        if (x < W - 1) add(i + 1);
        if (y < H - 1) { if (x > 0) add(i + W - 1); add(i + W); if (x < W - 1) add(i + W + 1); }
        this.nxtC = nc;
    }

    clear() {
        this.grid.fill(0);
        this.ep.fill(0);
        this.epc = this.actC = this.nxtC = 0;
        this.paintQ.length = 0;
        this.dMin = 0; this.dMax = this.H - 1;
    }

    paint(x, y, items) { this.paintQ.push({ x, y, items }); }

    applyPaints() {
        const W = this.W, H = this.H, g = this.grid;
        for (const { x, y, items } of this.paintQ) {
            for (const { mat, size } of items) {
                if (size <= 0) continue;
                const spawnCount = Math.min(size * SPAWN_PER_UNIT, W * H);
                const colW = Math.ceil(Math.sqrt(spawnCount));
                const startX = Math.max(0, Math.min(W - colW, x - (colW >> 1)));
                let spawned = 0;
                for (let c = 0; c < colW && spawned < spawnCount; c++) {
                    for (let row = 0; row < colW && spawned < spawnCount; row++) {
                        const ny = y + row;
                        if (ny < 0) continue;
                        if (ny >= H) break;
                        const idx = ny * W + startX + c;
                        if (g[idx] === MAT.EMPTY) {
                            g[idx] = mat;
                            this.addA(idx); this.wake(idx);
                            spawned++;
                        }
                    }
                }
            }
        }
        this.paintQ.length = 0;
    }

    update() {
        const tL = this.actL;
        this.actL = this.nxtL;
        this.nxtL = tL;
        this.actC = this.nxtC; this.nxtC = 0; this.epc++;
        this.applyPaints();

        const W = this.W, u = this.upd;
        const actL = this.actL, actC = this.actC;
        let dMin = this.dMin, dMax = this.dMax;

        if (this.alt) {
            for (let i = 0; i < actC; i++) { const idx = actL[i]; u[idx] = 0; const y = (idx / W) | 0; if (y < dMin) dMin = y; if (y > dMax) dMax = y; }
            for (let i = 0; i < actC; i++) { const idx = actL[i]; if (!u[idx]) this.step(idx); }
        } else {
            for (let i = actC - 1; i >= 0; i--) { const idx = actL[i]; u[idx] = 0; const y = (idx / W) | 0; if (y < dMin) dMin = y; if (y > dMax) dMax = y; }
            for (let i = actC - 1; i >= 0; i--) { const idx = actL[i]; if (!u[idx]) this.step(idx); }
        }
        this.alt = !this.alt;
        this.dMin = dMin; this.dMax = dMax;
    }

    step(idx) {
        const t = this.grid[idx];
        if (t === MAT.EMPTY) return;
        this.upd[idx] = 1;
        if (t === MAT.WATER) this.stepWater(idx);
        else this.stepGrain(idx);
    }

    /* ---------------- WATER ---------------- */
    // Water falls down, spreads sideways when blocked, flows downhill diagonally,
    // soaks into sand. Creates natural pools and streams.
    stepWater(idx) {
        const W = this.W, H = this.H, g = this.grid, u = this.upd;
        const x = idx % W, y = (idx / W) | 0;
        const below = y + 1 < H ? idx + W : -1;

        // 1. Fall down into empty.
        if (below >= 0 && g[below] === MAT.EMPTY) {
            g[below] = MAT.WATER; g[idx] = MAT.EMPTY;
            u[below] = 1;
            this.addA(below); this.addA(idx);
            return;
        }
        // 2. Soak into dry sand below -> wet sand, water consumed.
        if (below >= 0 && g[below] === MAT.SAND) {
            g[below] = MAT.WET_SAND; g[idx] = MAT.EMPTY;
            u[below] = 1; u[idx] = 1;
            this.addA(below); this.addA(idx);
            return;
        }

        // 3. Blocked below -> spread sideways into empty (try both directions).
        if (this.waterSide(idx, x, W)) return;

        // 4. Sideways blocked -> flow diagonally downhill into empty.
        if (this.waterDownhill(idx, below, x, W)) return;

        // Settled water — stays active so pressure from above can push it.
        this.addA(idx);
    }

    waterSide(idx, x, W) {
        const g = this.grid, u = this.upd;
        const left = x > 0 ? idx - 1 : -1;
        const right = x < W - 1 ? idx + 1 : -1;
        if (left >= 0 && g[left] === MAT.EMPTY) {
            g[left] = MAT.WATER; g[idx] = MAT.EMPTY;
            u[left] = 1;
            this.addA(left); this.addA(idx);
            return true;
        }
        if (right >= 0 && g[right] === MAT.EMPTY) {
            g[right] = MAT.WATER; g[idx] = MAT.EMPTY;
            u[right] = 1;
            this.addA(right); this.addA(idx);
            return true;
        }
        return false;
    }

    waterDownhill(idx, below, x, W) {
        const g = this.grid, u = this.upd;
        const dl = below >= 0 && x > 0 ? below - 1 : -1;
        const dr = below >= 0 && x < W - 1 ? below + 1 : -1;
        if (dl >= 0 && g[dl] === MAT.EMPTY) {
            g[dl] = MAT.WATER; g[idx] = MAT.EMPTY;
            u[dl] = 1;
            this.addA(dl); this.addA(idx);
            return true;
        }
        if (dr >= 0 && g[dr] === MAT.EMPTY) {
            g[dr] = MAT.WATER; g[idx] = MAT.EMPTY;
            u[dr] = 1;
            this.addA(dr); this.addA(idx);
            return true;
        }
        return false;
    }

    /* ---------------- SAND / WET_SAND ---------------- */
    stepGrain(idx) {
        const W = this.W, H = this.H, g = this.grid, u = this.upd;
        const x = idx % W, y = (idx / W) | 0;
        const t = g[idx];
        const below = y + 1 < H ? idx + W : -1;

        // 1. Fall down into empty.
        if (below >= 0 && g[below] === MAT.EMPTY) {
            g[below] = t; g[idx] = MAT.EMPTY;
            u[below] = 1;
            this.addA(below); this.addA(idx);
            return;
        }
        // 2. Sink into water below (sand displaces water).
        if (below >= 0 && g[below] === MAT.WATER) {
            g[below] = t; g[idx] = MAT.WATER;
            u[below] = 1; u[idx] = 1;
            this.addA(below); this.addA(idx);
            return;
        }
        // 3. Diagonal down-left / down-right into empty (random order, no bias).
        const dir = frand() < 0.5 ? -1 : 1;
        const d1 = (x + dir >= 0 && x + dir < W && below >= 0) ? below + dir : -1;
        const d2 = (x - dir >= 0 && x - dir < W && below >= 0) ? below - dir : -1;
        if (d1 >= 0 && g[d1] === MAT.EMPTY) {
            g[d1] = t; g[idx] = MAT.EMPTY;
            u[d1] = 1;
            this.addA(d1); this.addA(idx);
            return;
        }
        if (d2 >= 0 && g[d2] === MAT.EMPTY) {
            g[d2] = t; g[idx] = MAT.EMPTY;
            u[d2] = 1;
            this.addA(d2); this.addA(idx);
            return;
        }
        // Settled.
        this.addA(idx);
    }
}

/* ---------------- main loop (runs in worker) ---------------- */

let engine = null;
let lastT = 0, acc = 0, tpsC = 0, lastTps = 0, lastStats = 0;
const counts = new Int32Array(4);

function tick() {
    const now = performance.now();
    if (lastT === 0) { lastT = now; }
    const d = now - lastT;
    lastT = now;
    acc += d;
    let steps = 0;
    while (acc >= TICK_MS && steps < 4) { engine.update(); acc -= TICK_MS; steps++; tpsC++; }
    if (acc > TICK_MS * 4) acc = 0;

    if (now - lastTps >= 1000) { tpsC = 0; lastTps = now; }

    // Render dirty region.
    if (engine.dMax >= engine.dMin && engine.dMax >= 0) {
        const { W, H, grid, dMin, dMax } = engine;
        const y0 = Math.max(0, dMin), y1 = Math.min(H - 1, dMax);
        const start = y0 * W, n = (y1 - y0 + 1) * W;
        const out = new Uint8Array(n);
        out.set(grid.subarray(start, start + n));
        self.postMessage({ type: 'render', buf: out.buffer, y0, rows: y1 - y0 + 1 }, [out.buffer]);
        engine.dMin = H; engine.dMax = -1;
    }

    // Periodic stats.
    if (now - lastStats >= 500) {
        lastStats = now;
        counts.fill(0);
        const g = engine.grid;
        for (let i = 0; i < g.length; i++) counts[g[i]]++;
        self.postMessage({ type: 'stats', aC: engine.actC, tps: tpsC, counts });
    }

    setTimeout(tick, Math.max(0, TICK_MS - acc));
}

self.onmessage = e => {
    const d = e.data;
    if (d.type === 'init') { engine = new PhysicsEngine(d.w, d.h); lastT = 0; lastTps = 0; lastStats = 0; tpsC = 0; tick(); }
    else if (d.type === 'paint' && engine) engine.paint(d.x, d.y, d.items);
    else if (d.type === 'clear' && engine) engine.clear();
};
