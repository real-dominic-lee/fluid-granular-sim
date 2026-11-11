const MAT = { EMPTY: 0, SAND: 1, WATER: 2, WET_SAND: 3 };
const DENSITY = [0, 4, 1, 4];
const FRICTION = [1, 0.8, 0.998, 0.6];
const MAX_WATER = 4;
const TPS = 60;
const TICK_MS = 1000 / TPS;
const MAX_STEPS = 30;

// Move a particle diagonally down (side + below). Used for sand piling and
// for water flowing downhill. Sand displaces water into the vacated cell.
function tryDiagonalMove(engine, t, cx, cy, cIdx, dir, speed) {
    const W = engine.W, H = engine.H, g = engine.grid, vx = engine.vx, vy = engine.vy, u = engine.upd;
    const tCx = cx + dir;
    if (tCx < 0 || tCx >= W || cy + 1 >= H) return false;

    const sIdx = cy * W + tCx, dIdx = sIdx + W;
    const sType = g[sIdx], dType = g[dIdx];
    const canSide = sType === MAT.EMPTY || (sType === MAT.WATER && DENSITY[t] > DENSITY[MAT.WATER]);
    const canDown = dType === MAT.EMPTY || (dType === MAT.WATER && DENSITY[t] > DENSITY[MAT.WATER]);
    if (!canSide || !canDown) return false;

    if (t === MAT.SAND && dType === MAT.WATER) {
        // Sand sinks into water; displaced water moves up (volume conserved).
        g[dIdx] = MAT.WET_SAND;
        g[cIdx] = MAT.WATER; vy[cIdx] = -1.5; vx[cIdx] = 0;
        engine.waterVol[cIdx] = engine.waterVol[dIdx]; engine.waterVol[dIdx] = 0;
    } else {
        const movingVol = t === MAT.WATER ? engine.waterVol[cIdx] : 0;
        g[dIdx] = t;
        if (dType === MAT.WATER) {
            g[cIdx] = MAT.WATER; vy[cIdx] = -1.5; vx[cIdx] = 0;
            engine.waterVol[cIdx] = engine.waterVol[dIdx];
        } else {
            g[cIdx] = MAT.EMPTY; vx[cIdx] = 0; vy[cIdx] = 0;
        }
        engine.waterVol[dIdx] = movingVol;
        vx[dIdx] = dir * speed; vy[dIdx] = 0;
    }
    u[dIdx] = 1; u[cIdx] = 1;
    engine.addA(dIdx); engine.addA(cIdx); engine.wake(cIdx);
    return true;
}

// Convert a sand/water contact pair into wet sand, preserving water volume
// semantics (water is consumed).
function soakCell(engine, waterIdx, sandIdx) {
    const g = engine.grid, vx = engine.vx, vy = engine.vy, u = engine.upd;
    g[waterIdx] = MAT.EMPTY;
    g[sandIdx] = MAT.WET_SAND;
    engine.waterVol[waterIdx] = 0;
    vx[waterIdx] = 0; vy[waterIdx] = 0;
    u[waterIdx] = 1; u[sandIdx] = 1;
    engine.addA(waterIdx); engine.addA(sandIdx);
    engine.wake(waterIdx); engine.wake(sandIdx);
}

// Soak the first adjacent dry-sand cell (down, left, right, up). Returns true
// if a cell was converted.
function soakAdjacentSand(engine, idx, x, y) {
    const W = engine.W, H = engine.H, g = engine.grid;
    const neighbors = [
        y + 1 < H ? idx + W : -1,
        x > 0 ? idx - 1 : -1,
        x < W - 1 ? idx + 1 : -1,
        y > 0 ? idx - W : -1,
    ];
    for (const nIdx of neighbors) {
        if (nIdx >= 0 && g[nIdx] === MAT.SAND) {
            soakCell(engine, idx, nIdx);
            return true;
        }
    }
    return false;
}

// Sand resting on identical material may roll sideways into an empty cell.
function tryRoll(engine, t, cx, cy, cIdx, dir) {
    const W = engine.W, H = engine.H, g = engine.grid, vx = engine.vx, vy = engine.vy, u = engine.upd;
    if (cx + dir < 0 || cx + dir >= W) return false;
    const hIdx = cIdx + dir, dIdx = hIdx + W;
    if (g[hIdx] !== MAT.EMPTY || g[dIdx] !== t) return false;
    if (Math.random() >= 0.2) return false;

    g[hIdx] = t; g[cIdx] = MAT.EMPTY;
    if (t === MAT.WATER) {
        engine.waterVol[hIdx] = Math.min(MAX_WATER, engine.waterVol[hIdx] + engine.waterVol[cIdx]);
        engine.waterVol[cIdx] = 0;
    }
    vx[hIdx] = dir * 2.5; vy[hIdx] = -0.2;
    u[hIdx] = 1; u[cIdx] = 1; engine.addA(hIdx); engine.wake(cIdx);
    return true;
}

// When a falling water cell slams into something, spread sideways instead of
// exploding. Scales with impact speed but is capped.
function waterImpactSpread(engine, cx, cy, cIdx, impactVy, pressure) {
    const W = engine.W, g = engine.grid;
    const spread = Math.min(3.0, impactVy * 0.15);
    const leftOpen = cx > 0 && g[cIdx - 1] === MAT.EMPTY;
    const rightOpen = cx < W - 1 && g[cIdx + 1] === MAT.EMPTY;

    let fx = 0;
    if (leftOpen) fx -= spread;
    if (rightOpen) fx += spread;

    if (fx === 0 && pressure > 0) {
        if (leftOpen && rightOpen) fx = (Math.random() < 0.5 ? -1 : 1) * pressure * 0.8;
        else if (leftOpen) fx = -pressure * 0.8;
        else if (rightOpen) fx = pressure * 0.8;
    }

    let fy = 0;
    if (impactVy > 6.0 && pressure > 3 && Math.random() < 0.2) fy = -impactVy * 0.3;
    return { vx: fx, vy: fy };
}

class PhysicsEngine {
    constructor(w, h) {
        this.W = w; this.H = h;
        this.grid = new Uint8Array(w * h);
        this.waterVol = new Uint8Array(w * h);
        this.vx = new Float32Array(w * h);
        this.vy = new Float32Array(w * h);
        this.upd = new Uint8Array(w * h);
        this.maxA = w * h;
        this.actL = new Int32Array(this.maxA);
        this.nxtL = new Int32Array(this.maxA);
        this.ep = new Uint32Array(w * h);
        this.epc = 0; this.actC = 0; this.nxtC = 0;
        this.paintQ = [];
        this.dMin = h; this.dMax = -1;
        this.tickAlt = false;
        // Scratch buffers reused across ticks to avoid per-frame allocation.
        this.pressureBuf = new Float32Array(w * h);
        this.neighborBuf = new Int32Array(4);
    }

    clear() {
        this.grid.fill(0);
        this.waterVol.fill(0);
        this.vx.fill(0);
        this.vy.fill(0);
        this.ep.fill(0);
        this.epc = this.actC = this.nxtC = 0;
        this.paintQ.length = 0;
        this.dMin = 0; this.dMax = this.H - 1;
    }

    addA(i) {
        const y = (i / this.W) | 0;
        if (y < this.dMin) this.dMin = y;
        if (y > this.dMax) this.dMax = y;
        if (this.ep[i] !== this.epc && this.nxtC < this.maxA) {
            this.ep[i] = this.epc;
            this.nxtL[this.nxtC++] = i;
        }
    }

    // Wake the 8 cells around i so they get reprocessed next tick.
    wake(i) {
        const W = this.W, H = this.H, ep = this.ep, epc = this.epc, nxtL = this.nxtL, maxA = this.maxA;
        let nc = this.nxtC;
        const x = i % W, y = (i / W) | 0;
        const tryAdd = (idx) => { if (ep[idx] !== epc && nc < maxA) { ep[idx] = epc; nxtL[nc++] = idx; } };

        if (y > 0) {
            if (x > 0) tryAdd(i - W - 1);
            tryAdd(i - W);
            if (x < W - 1) tryAdd(i - W + 1);
        }
        if (x > 0) tryAdd(i - 1);
        if (x < W - 1) tryAdd(i + 1);
        if (y < H - 1) {
            if (x > 0) tryAdd(i + W - 1);
            tryAdd(i + W);
            if (x < W - 1) tryAdd(i + W + 1);
        }
        this.nxtC = nc;
    }

    applyCohesion() {
        const W = this.W, H = this.H, g = this.grid, vx = this.vx, vy = this.vy, u = this.upd;
        for (let i = 0; i < W * H; i++) {
            if (g[i] !== MAT.WATER || u[i]) continue;

            const cx = i % W, cy = (i / W) | 0;
            const supported = cy + 1 < H && g[i + W] !== MAT.EMPTY;
            let neighborCount = 0, avgVx = 0, avgVy = 0;

            if (cy > 0 && g[i - W] === MAT.WATER) { neighborCount++; avgVx += vx[i - W]; avgVy += vy[i - W]; }
            if (cx > 0 && g[i - 1] === MAT.WATER) { neighborCount++; avgVx += vx[i - 1]; avgVy += vy[i - 1]; }
            if (cx < W - 1 && g[i + 1] === MAT.WATER) { neighborCount++; avgVx += vx[i + 1]; avgVy += vy[i + 1]; }
            if (cy < H - 1 && g[i + W] === MAT.WATER) { neighborCount++; avgVx += vx[i + W]; avgVy += vy[i + W]; }

            if (neighborCount >= 2 && supported) {
                avgVx /= neighborCount; avgVy /= neighborCount;
                vx[i] = vx[i] * 0.3 + avgVx * 0.7;
                vy[i] = vy[i] * 0.3 + avgVy * 0.7;
            } else if (neighborCount === 0 && !supported && Math.random() < 0.15) {
                vx[i] = 0; vy[i] = 0;
            }
        }
    }

    applyBulkFlow() {
        const W = this.W, H = this.H, g = this.grid, vx = this.vx, vy = this.vy, u = this.upd;
        const pressure = this.pressureBuf;
        pressure.fill(0);

        // Accumulate pressure from the bottom up: each water cell adds to the
        // one below it (damped), giving deeper water more push.
        for (let y = H - 1; y >= 0; y--) {
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                if (g[i] !== MAT.WATER) continue;
                let p = 1.0;
                if (y + 1 < H && g[i + W] === MAT.WATER) p += pressure[i + W] * 0.8;
                pressure[i] = p;
            }
        }

        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                if (g[i] !== MAT.WATER || u[i] || pressure[i] < 1.5) continue;

                let bestDir = 0, bestP = 0;
                if (x > 0 && g[i - 1] === MAT.EMPTY) {
                    let p = 0;
                    for (let dx = 1; dx < 8 && x - dx >= 0; dx++) {
                        const ci = y * W + (x - dx);
                        if (g[ci] === MAT.WATER) p += pressure[ci] * 0.7;
                        else if (g[ci] === MAT.EMPTY) p += 0.5;
                        else break;
                    }
                    if (p > bestP) { bestP = p; bestDir = -1; }
                }
                if (x < W - 1 && g[i + 1] === MAT.EMPTY) {
                    let p = 0;
                    for (let dx = 1; dx < 8 && x + dx < W; dx++) {
                        const ci = y * W + (x + dx);
                        if (g[ci] === MAT.WATER) p += pressure[ci] * 0.7;
                        else if (g[ci] === MAT.EMPTY) p += 0.5;
                        else break;
                    }
                    if (p > bestP) { bestP = p; bestDir = 1; }
                }
                if (y + 1 < H && g[i + W] === MAT.EMPTY) {
                    const p = pressure[i] * 1.5;
                    if (p > bestP) { bestP = p; bestDir = 0; }
                }

                if (bestP <= 2.0) continue;

                const vol = this.waterVol[i];
                if (bestDir === 0) {
                    const speed = 6.0 + bestP * 0.4;
                    g[i + W] = MAT.WATER; g[i] = MAT.EMPTY;
                    this.waterVol[i + W] = vol; this.waterVol[i] = 0;
                    vx[i + W] = 0; vy[i + W] = speed;
                    u[i + W] = 1; u[i] = 1; this.addA(i + W); this.wake(i);
                } else {
                    const speed = 4.0 + bestP * 0.6;
                    const target = bestDir < 0 ? i - 1 : i + 1;
                    g[target] = MAT.WATER; g[i] = MAT.EMPTY;
                    this.waterVol[target] = vol; this.waterVol[i] = 0;
                    vx[target] = bestDir * speed; vy[target] = 0;
                    u[target] = 1; u[i] = 1; this.addA(target); this.wake(i);
                }
            }
        }
    }

    // Distribute excess water volume to under-full neighbors.
    equalizePressure() {
        const W = this.W, H = this.H, g = this.grid, wv = this.waterVol, vx = this.vx, vy = this.vy, u = this.upd;
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = y * W + x;
                if (g[i] !== MAT.WATER || u[i]) continue;
                const vol = wv[i];
                if (vol <= 1) continue;

                const neighbors = this.neighborBuf;
                let nCount = 0, totalVol = vol;
                if (x > 0 && g[i - 1] === MAT.WATER) { neighbors[nCount++] = i - 1; totalVol += wv[i - 1]; }
                if (x < W - 1 && g[i + 1] === MAT.WATER) { neighbors[nCount++] = i + 1; totalVol += wv[i + 1]; }
                if (y > 0 && g[i - W] === MAT.WATER) { neighbors[nCount++] = i - W; totalVol += wv[i - W]; }
                if (y < H - 1 && g[i + W] === MAT.WATER) { neighbors[nCount++] = i + W; totalVol += wv[i + W]; }
                if (nCount === 0) continue;

                const avgVol = totalVol / (nCount + 1);
                if (vol <= avgVol + 0.5) continue;

                const give = Math.min(vol - 1, (vol - avgVol) * 0.4);
                let remaining = give;
                for (let k = 0; k < nCount; k++) {
                    const ni = neighbors[k];
                    const free = MAX_WATER - wv[ni];
                    if (free > 0) {
                        const take = Math.min(remaining, free);
                        wv[ni] += take;
                        remaining -= take;
                    }
                }
                wv[i] -= give - remaining;
                vx[i] *= 0.5; vy[i] *= 0.5;
            }
        }
    }

    paint(x, y, items) { this.paintQ.push({ x, y, items }); }

    applyPaints() {
        for (const { x, y, items } of this.paintQ) {
            for (const item of items) {
                const mat = item.mat, size = item.size;
                if (size <= 0) continue;
                const spawnCount = Math.min(size * 50, this.W * this.H);
                // Spawn in a rough square column below the cursor so material
                // falls in a stream instead of exploding radially.
                const colW = Math.ceil(Math.sqrt(spawnCount));
                const startX = Math.max(0, Math.min(this.W - colW, x - (colW >> 1)));
                let spawned = 0;
                for (let c = 0; c < colW && spawned < spawnCount; c++) {
                    const px = startX + c;
                    for (let row = 0; row < colW && spawned < spawnCount; row++) {
                        const ny = y + row;
                        if (ny < 0) continue;
                        if (ny >= this.H) break;
                        const idx = ny * this.W + px;
                        if (this.grid[idx] === MAT.EMPTY) {
                            this.grid[idx] = mat;
                            this.vx[idx] = 0; this.vy[idx] = 0;
                            if (mat === MAT.WATER) this.waterVol[idx] = MAX_WATER;
                            this.addA(idx); this.wake(idx);
                            spawned++;
                        } else if (mat === MAT.WATER && this.grid[idx] === MAT.WATER && this.waterVol[idx] < MAX_WATER) {
                            this.waterVol[idx] = MAX_WATER;
                            this.addA(idx);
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

        this.applyBulkFlow();
        this.applyCohesion();
        this.equalizePressure();

        const u = this.upd, actL = this.actL, actC = this.actC, W = this.W;
        let dMin = this.dMin, dMax = this.dMax;
        for (let i = 0; i < actC; i++) {
            const idx = actL[i];
            u[idx] = 0;
            const y = (idx / W) | 0;
            if (y < dMin) dMin = y;
            if (y > dMax) dMax = y;
        }
        this.dMin = dMin; this.dMax = dMax;

        // Alternate processing order each tick to avoid directional bias.
        this.tickAlt = !this.tickAlt;
        if (this.tickAlt) {
            for (let i = 0; i < actC; i++) { const idx = actL[i]; if (!u[idx]) this.proc(idx, 0); }
        } else {
            for (let i = actC - 1; i >= 0; i--) { const idx = actL[i]; if (!u[idx]) this.proc(idx, 0); }
        }
    }

    proc(idx, depth) {
        const W = this.W, H = this.H, g = this.grid, vx = this.vx, vy = this.vy, u = this.upd;
        const x = idx % W, y = (idx / W) | 0, t = g[idx];
        if (t === MAT.EMPTY) return;
        u[idx] = 1;

        // Water deep under more water has extra soaking power.
        let pressure = 0;
        if (t === MAT.WATER) {
            for (let py = y - 1; py >= 0; py--) {
                if (g[py * W + x] === MAT.WATER) pressure++;
                else break;
            }
            if (Math.random() < 0.05 + pressure * 0.05 && soakAdjacentSand(this, idx, x, y)) return;
        }

        let vxc = vx[idx];
        let vyc = vy[idx] + (t === MAT.WATER ? 1.8 : 1.2);

        if (y + 1 >= H || g[idx + W] !== MAT.EMPTY) {
            vxc *= t === MAT.WATER ? 0.975 : FRICTION[t];
            if (Math.abs(vxc) < 0.1) vxc = 0;
        }

        const avx = Math.abs(vxc), avy = Math.abs(vyc);
        let stepsToProcess = Math.min(MAX_STEPS, Math.max(avx, avy) | 0);

        let stepsTakenX = 0, stepsTakenY = 0;
        let cx = x, cy = y, cIdx = idx, moved = false;
        let finalVx = vxc, finalVy = vyc;

        for (let i = 0; i < stepsToProcess; i++) {
            let sx = 0, sy = 0;
            if (avx > stepsTakenX) { sx = vxc < 0 ? -1 : 1; stepsTakenX++; }
            if (avy > stepsTakenY) { sy = vyc < 0 ? -1 : 1; stepsTakenY++; }
            if (sx === 0 && sy === 0) break;

            let nx = cx + sx, ny = cy + sy;
            if (nx < 0 || nx >= W) { finalVx = 0; sx = 0; nx = cx; }
            if (ny < 0 || ny >= H) { finalVy = 0; sy = 0; ny = cy; }
            if (sx === 0 && sy === 0) break;

            const nIdx = ny * W + nx, nt = g[nIdx];

            if (nt === MAT.EMPTY) {
                g[nIdx] = t; g[cIdx] = MAT.EMPTY; u[nIdx] = 1; u[cIdx] = 1;
                if (t === MAT.WATER) { this.waterVol[nIdx] = this.waterVol[cIdx]; this.waterVol[cIdx] = 0; }
                cx = nx; cy = ny; cIdx = nIdx; moved = true;
            } else if (DENSITY[t] > DENSITY[nt]) {
                if (t === MAT.SAND && nt === MAT.WATER) {
                    g[nIdx] = MAT.WET_SAND;
                    g[cIdx] = MAT.WATER;
                    this.waterVol[cIdx] = this.waterVol[nIdx]; this.waterVol[nIdx] = 0;
                    vy[cIdx] = -1.5; vx[cIdx] = 0;
                    u[nIdx] = 1; u[cIdx] = 1; this.addA(nIdx); this.addA(cIdx); this.wake(nIdx); this.wake(cIdx);
                    return;
                }
                // Swap with lighter material (e.g. sand sinking through water).
                g[cIdx] = nt; g[nIdx] = t;
                const tvx = vx[nIdx], tvy = vy[nIdx];
                vx[nIdx] = finalVx * 0.5; vy[nIdx] = finalVy * 0.5;
                vx[cIdx] = tvx * 0.8; vy[cIdx] = tvy * 0.8 - 1.5;
                if (t === MAT.WATER || nt === MAT.WATER) {
                    const tv = this.waterVol[cIdx]; this.waterVol[cIdx] = this.waterVol[nIdx]; this.waterVol[nIdx] = tv;
                }
                u[nIdx] = 1; u[cIdx] = 1; this.addA(nIdx); this.addA(cIdx); this.wake(nIdx); this.wake(cIdx);
                return;
            } else if (nt === MAT.WATER && t === MAT.WATER) {
                // Merge water cells, filling the destination first.
                const combined = this.waterVol[cIdx] + this.waterVol[nIdx];
                if (combined <= MAX_WATER) {
                    this.waterVol[nIdx] = combined;
                    this.waterVol[cIdx] = 0;
                    g[nIdx] = MAT.WATER; g[cIdx] = MAT.EMPTY;
                } else {
                    this.waterVol[nIdx] = MAX_WATER;
                    this.waterVol[cIdx] = combined - MAX_WATER;
                }
                vx[nIdx] = (vx[nIdx] + finalVx) * 0.75;
                vy[nIdx] = (vy[nIdx] + finalVy) * 0.75;
                finalVx *= 0.25; finalVy *= 0.25;
                vx[cIdx] = finalVx; vy[cIdx] = finalVy;
                u[nIdx] = 1; u[cIdx] = 1; this.addA(nIdx); this.addA(cIdx);
                break;
            } else if (nt === t) {
                const below = nIdx + W;
                if (ny + 1 < H && g[below] === MAT.EMPTY) {
                    if (depth < 4) {
                        vx[nIdx] += finalVx * 0.5; vy[nIdx] += finalVy * 0.5;
                        u[nIdx] = 1; this.addA(nIdx); this.proc(nIdx, depth + 1);
                        if (g[nIdx] !== MAT.EMPTY) { finalVx = 0; finalVy = 0; break; }
                        finalVx *= 0.5; finalVy *= 0.5;
                    } else { finalVx = 0; finalVy = 0; break; }
                } else if (sy > 0) {
                    finalVy = 0;
                    if (t === MAT.WATER) {
                        const impact = waterImpactSpread(this, cx, cy, cIdx, vyc, pressure);
                        finalVx += impact.vx; finalVy = impact.vy;
                    } else {
                        vy[nIdx] += vyc * 0.1;
                        vx[nIdx] += vxc * 0.1;
                        u[nIdx] = 1; this.addA(nIdx);
                        finalVx = 0;
                    }
                    break;
                } else { finalVx *= -0.1; finalVy *= -0.1; break; }
            } else if (t === MAT.WATER && nt === MAT.SAND) {
                if (Math.random() < 0.1) { soakCell(this, cIdx, nIdx); return; }
            } else {
                if (sy > 0) {
                    finalVy = 0;
                    if (t === MAT.WATER) {
                        const impact = waterImpactSpread(this, cx, cy, cIdx, vyc, pressure);
                        finalVx += impact.vx; finalVy = impact.vy;
                    } else {
                        const sDir = finalVx > 0.1 ? 1 : (finalVx < -0.1 ? -1 : (Math.random() < 0.5 ? 1 : -1));
                        if (tryDiagonalMove(this, t, cx, cy, cIdx, sDir, 3.0)) { cx += sDir; cy++; cIdx += W + sDir; moved = true; }
                    }
                    break;
                }
                finalVx *= -0.1; finalVy *= -0.1; break;
            }
        }

        if (moved) { this.wake(cIdx); this.wake(idx); }
        vx[cIdx] = finalVx; vy[cIdx] = finalVy;

        if (moved && (Math.abs(finalVx) >= 1.0 || Math.abs(finalVy) >= 1.0)) {
            this.addA(cIdx);
            return;
        }

        let rMoved = false;
        if (t !== MAT.WATER) {
            if (cy + 1 < H) {
                const bIdx = cIdx + W, bType = g[bIdx];
                if (bType === MAT.EMPTY || (bType === MAT.WATER && DENSITY[t] > DENSITY[MAT.WATER])) {
                    g[bIdx] = t; g[cIdx] = bType;
                    if (bType === MAT.WATER) {
                        const tv = this.waterVol[bIdx]; this.waterVol[bIdx] = this.waterVol[cIdx]; this.waterVol[cIdx] = tv;
                    }
                    vy[bIdx] = vy[cIdx] + 1.2; vx[bIdx] = vx[cIdx];
                    vx[cIdx] = 0; vy[cIdx] = bType === MAT.WATER ? -1.0 : 0;
                    u[bIdx] = 1; u[cIdx] = 1; this.addA(bIdx); this.wake(cIdx);
                    cIdx = bIdx; cy++; rMoved = true;
                }
            }
            if (!rMoved) {
                const d = Math.random() < 0.5 ? 1 : -1;
                if (tryDiagonalMove(this, t, cx, cy, cIdx, d, 1.5)) { cx += d; cy++; cIdx += W + d; rMoved = true; }
                else if (tryDiagonalMove(this, t, cx, cy, cIdx, -d, 1.5)) { cx -= d; cy++; cIdx += W - d; rMoved = true; }

                if (!rMoved && cy + 1 < H && g[cIdx + W] === t && Math.abs(vx[cIdx]) < 0.5) {
                    const rollD = Math.random() < 0.5 ? 1 : -1;
                    if (tryRoll(this, t, cx, cy, cIdx, rollD)) { cx += rollD; cIdx += rollD; rMoved = true; }
                    else if (tryRoll(this, t, cx, cy, cIdx, -rollD)) { cx -= rollD; cIdx -= rollD; rMoved = true; }
                }

                // Rarely topple over a ledge of identical material.
                if (!rMoved && cy + 1 < H && g[cIdx + W] === t && Math.abs(vx[cIdx]) < 0.1 && Math.random() < 0.02) {
                    const rollDir = Math.random() < 0.5 ? 1 : -1;
                    if (cx + rollDir >= 0 && cx + rollDir < W) {
                        const sIdx = cIdx + rollDir, dIdx = cIdx + W + rollDir;
                        if (g[sIdx] === MAT.EMPTY && g[dIdx] === MAT.EMPTY) {
                            g[dIdx] = t; g[cIdx] = MAT.EMPTY;
                            vx[dIdx] = rollDir * 2.5; vy[dIdx] = 1.0;
                            u[dIdx] = 1; u[cIdx] = 1; this.addA(dIdx); this.wake(cIdx);
                            cIdx = dIdx; cx += rollDir; cy++; rMoved = true;
                        }
                    }
                }

                // Rarely slide a pair of stacked grains sideways off a ledge.
                if (!rMoved && cy + 1 < H && g[cIdx + W] === t && Math.abs(vx[cIdx]) < 0.5) {
                    const dir = Math.random() < 0.5 ? 1 : -1;
                    if (cx + dir >= 0 && cx + dir < W) {
                        const s1 = cIdx + dir, d1 = s1 + W;
                        if (g[s1] === t && g[d1] === MAT.EMPTY && Math.random() < 0.05) {
                            g[s1] = t; g[d1] = t; g[cIdx] = MAT.EMPTY;
                            vx[s1] = 0; vy[s1] = 0;
                            vx[d1] = dir * 2.5; vy[d1] = 1.5;
                            vx[cIdx] = 0; vy[cIdx] = 0;
                            u[s1] = 1; u[d1] = 1; u[cIdx] = 1;
                            this.addA(s1); this.addA(d1); this.addA(cIdx); this.wake(cIdx);
                            cIdx = s1; cx += dir; rMoved = true;
                        }
                    }
                }
            }
        } else {
            // Water resting behavior: fall, flow downhill, soak sand, or siphon.
            if (cy + 1 < H && g[cIdx + W] === MAT.EMPTY) {
                const bIdx = cIdx + W;
                g[bIdx] = t; g[cIdx] = MAT.EMPTY;
                this.waterVol[bIdx] = this.waterVol[cIdx]; this.waterVol[cIdx] = 0;
                vy[bIdx] = vy[cIdx] + 1.2; vx[bIdx] = vx[cIdx]; vx[cIdx] = 0; vy[cIdx] = 0;
                u[bIdx] = 1; u[cIdx] = 1; this.addA(bIdx); this.wake(cIdx);
                cIdx = bIdx; cy++; rMoved = true;
            }
            if (!rMoved) {
                const d = Math.random() < 0.5 ? 1 : -1;
                if (tryDiagonalMove(this, t, cx, cy, cIdx, d, 6.0)) { cx += d; cy++; cIdx += W + d; rMoved = true; }
                else if (tryDiagonalMove(this, t, cx, cy, cIdx, -d, 6.0)) { cx -= d; cy++; cIdx += W - d; rMoved = true; }
                else {
                    const touchingSand = this.touchesMaterial(cx, cy, cIdx, MAT.SAND);
                    const touchingWetSand = this.touchesMaterial(cx, cy, cIdx, MAT.WET_SAND);

                    if (touchingSand && Math.random() < 0.1 && soakAdjacentSand(this, cIdx, cx, cy)) return;

                    // Wick water through connected wet sand into dry sand.
                    if (touchingWetSand && Math.random() < 0.35 && this.wickWater(cx, cy, cIdx)) return;

                    // Long-range flow: siphon a column of water toward the
                    // nearest open side, preferring the one with a drop below.
                    const flow = this.findFlowTarget(cx, cy, cIdx);
                    if (flow) {
                        const { dir, dist, targetIdx, speed, drop } = flow;
                        g[targetIdx] = MAT.WATER; g[cIdx] = MAT.EMPTY;
                        this.waterVol[targetIdx] = this.waterVol[cIdx]; this.waterVol[cIdx] = 0;
                        vx[targetIdx] = dir * speed; vy[targetIdx] = drop ? 5.0 : 0;
                        vx[cIdx] = 0; vy[cIdx] = 0;
                        u[targetIdx] = 1; u[cIdx] = 1; this.addA(targetIdx); this.addA(cIdx); this.wake(cIdx);

                        // Drag the water column above along with it.
                        for (let py = cy - 1; py >= 0; py--) {
                            const upI = py * W + cx;
                            if (g[upI] !== MAT.WATER) break;
                            vx[upI] = dir * speed * 0.8;
                            vy[upI] = 5.0;
                            u[upI] = 1; this.addA(upI);
                        }
                        cIdx = targetIdx; cx += dir * dist; rMoved = true;
                    } else if (touchingSand || touchingWetSand) {
                        this.addA(cIdx);
                        return;
                    }
                }
            }
        }

        if (!rMoved) {
            vx[cIdx] *= 0.5; vy[cIdx] *= 0.5;
            if (Math.abs(vx[cIdx]) < 0.1) vx[cIdx] = 0;
            if (Math.abs(vy[cIdx]) < 0.1) vy[cIdx] = 0;
            if (vx[cIdx] === 0 && vy[cIdx] === 0 && cy + 1 >= H) return;
            if (vx[cIdx] === 0 && vy[cIdx] === 0 && g[cIdx + W] !== MAT.EMPTY) return;
        }
        this.addA(cIdx);
    }

    touchesMaterial(cx, cy, cIdx, mat) {
        const W = this.W, H = this.H, g = this.grid;
        return (cy + 1 < H && g[cIdx + W] === mat)
            || (cy > 0 && g[cIdx - W] === mat)
            || (cx > 0 && g[cIdx - 1] === mat)
            || (cx < W - 1 && g[cIdx + 1] === mat);
    }

    // Random-walk through connected wet sand; chance of soaking dry sand
    // decreases with distance travelled.
    wickWater(cx, cy, cIdx) {
        const W = this.W, H = this.H, g = this.grid;
        const maxSteps = 30;
        let wx = cx, wy = cy;
        for (let s = 1; s <= maxSteps; s++) {
            const r = Math.random();
            let dx = 0, dy = 0;
            if (r < 0.7) dy = 1;
            else if (r < 0.85) dx = 1;
            else dx = -1;

            const nx = wx + dx, ny = wy + dy;
            if (nx < 0 || nx >= W || ny < 0 || ny >= H) break;

            const nIdx = ny * W + nx;
            if (g[nIdx] === MAT.WET_SAND) {
                wx = nx; wy = ny;
            } else if (g[nIdx] === MAT.SAND) {
                const progress = (s - 1) / (maxSteps - 1);
                if (Math.random() < Math.pow(1.0 - progress, 3)) {
                    soakCell(this, cIdx, nIdx);
                    return true;
                }
                break;
            } else {
                break;
            }
        }
        return false;
    }

    // Scan up to 60px in each direction for open water flow. Prefers the side
    // with a drop available below it, then the nearer side.
    findFlowTarget(cx, cy, cIdx) {
        const W = this.W, H = this.H, g = this.grid;
        const scan = (dir) => {
            for (let i = 1; i <= 60; i++) {
                const tx = cx + dir * i;
                if (tx < 0 || tx >= W) return null;
                const tIdx = cy * W + tx;
                if (g[tIdx] === MAT.SAND || g[tIdx] === MAT.WET_SAND) return null;
                if (g[tIdx] === MAT.EMPTY) {
                    const drop = cy + 1 < H && g[tIdx + W] === MAT.EMPTY;
                    return { dir, dist: i, targetIdx: tIdx, drop };
                }
            }
            return null;
        };

        const left = scan(-1), right = scan(1);
        if (!left && !right) return null;

        let chosen;
        if (left && right) {
            if (left.drop !== right.drop) chosen = left.drop ? left : right;
            else chosen = left.dist <= right.dist ? left : right;
        } else {
            chosen = left || right;
        }

        const speed = chosen.drop ? 18.0 : 10.0;
        return { ...chosen, speed };
    }
}

let engine = null;
let lastT = 0, acc = 0, tpsC = 0, lastTps = 0, cTps = 0, lastStats = 0;
const counts = new Int32Array(4);

function tick() {
    try {
        const now = performance.now();
        if (lastT === 0) { lastT = now; lastTps = now; }
        const d = now - lastT;
        lastT = now;
        acc += d;

        let steps = 0;
        while (acc >= TICK_MS && steps < 2) { engine.update(); acc -= TICK_MS; steps++; tpsC++; }
        if (acc > TICK_MS * 2) acc = 0;

        if (now - lastTps >= 1000) { cTps = tpsC; tpsC = 0; lastTps = now; }

        if (now - lastStats >= 500) {
            lastStats = now;
            counts.fill(0);
            const g = engine.grid;
            for (let i = 0; i < g.length; i++) counts[g[i]]++;
            self.postMessage({ type: 'stats', aC: engine.actC, tps: cTps, counts });
        }

        if (engine.dMax >= engine.dMin && engine.dMax >= 0) {
            const W = engine.W, H = engine.H;
            const y0 = Math.max(0, engine.dMin);
            const y1 = Math.min(H - 1, engine.dMax);
            const start = y0 * W, n = (y1 - y0 + 1) * W;
            const out = new Uint8Array(n);
            out.set(engine.grid.subarray(start, start + n));
            self.postMessage({ type: 'render', buf: out.buffer, y0, rows: y1 - y0 + 1 }, [out.buffer]);
            engine.dMin = H; engine.dMax = -1;
        }
    } catch (e) {
        self.postMessage({ type: 'error', message: e.message, stack: e.stack });
    }
    setTimeout(tick, Math.max(0, TICK_MS - acc));
}

self.onmessage = e => {
    const d = e.data;
    if (d.type === 'init') {
        engine = new PhysicsEngine(d.w, d.h);
        lastT = 0; lastTps = 0; lastStats = 0; tpsC = 0;
        tick();
    } else if (d.type === 'paint' && engine) {
        engine.paint(d.x, d.y, d.items);
    } else if (d.type === 'clear' && engine) {
        engine.clear();
    }
};
