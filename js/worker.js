const MAT = { EMPTY: 0, SAND: 1, WATER: 2, WET_SAND: 3 };
const DENSITY = [0, 4, 1, 4];
const FRICTION = [1, 0.8, 0.998, 0.6];
const TPS = 60, TICK_MS = 1000 / TPS, TICK_S = 1 / TPS, MAX_STEPS = 30, SPAWN_PER_UNIT = 5;

// --- Fluid model ---------------------------------------------------------
// Water is an incompressible fluid on a MAC (staggered) grid:
//   - volume per cell (float, 1.0 = full cell)
//   - horizontal velocity on vertical faces (uf), vertical on horizontal faces (vf)
//   - pressure solve enforces zero divergence (projection method, Jos Stam style)
//   - volumes move across faces, so mass is conserved exactly
// Hydrostatic pressure, sloshing and pooling all emerge from the solve -
// no scripted impulses or teleports.
const GRAVITY = 150;        // cells / s^2
const MAX_FACE_SPEED = 50;  // cells / s, keeps the sim under the CFL limit
const PRESSURE_ITERS = 32;  // Jacobi iterations for the pressure projection
const VOL_MAX = 1.0;

// Diagonal downhill move for granular material (sand / wet sand).
function tryDiagonalMove(e, t, cx, cy, cIdx, dir, speed) {
    const W = e.W, H = e.H, g = e.grid, vx = e.vx, u = e.upd;
    const tCx = cx + dir;
    if (tCx < 0 || tCx >= W || cy + 1 >= H) return false;
    const sIdx = cy * W + tCx, dIdx = sIdx + W;
    const sType = g[sIdx], dType = g[dIdx];
    const can = t2 => t2 === MAT.EMPTY || (t2 === MAT.WATER && DENSITY[t] > DENSITY[MAT.WATER]);
    if (!can(sType) || !can(dType)) return false;

    if (t === MAT.SAND && dType === MAT.WATER) {
        // Sand sinks into water; displaced water moves up (volume conserved).
        const displaced = e.vol[dIdx];
        e.toType(dIdx, MAT.WET_SAND);
        e.toWater(cIdx, displaced);
    } else if (dType === MAT.WATER) {
        // Granular cell displaces water diagonally downward.
        const displaced = e.vol[dIdx];
        e.toType(dIdx, t);
        e.toWater(cIdx, displaced);
    } else {
        e.toType(dIdx, t);
        e.toEmpty(cIdx);
    }
    vx[dIdx] = dir * speed; e.vy[dIdx] = 0;
    u[dIdx] = 1; u[cIdx] = 1;
    e.addA(dIdx); e.addA(cIdx); e.wake(cIdx);
    return true;
}

// Convert a water/sand contact into wet sand (water is consumed).
function soakCell(e, waterIdx, sandIdx) {
    e.toEmpty(waterIdx);
    e.toType(sandIdx, MAT.WET_SAND);
    e.vx[waterIdx] = 0; e.vy[waterIdx] = 0;
    e.upd[waterIdx] = 1; e.upd[sandIdx] = 1;
    e.addA(waterIdx); e.addA(sandIdx); e.wake(waterIdx); e.wake(sandIdx);
}

// Soak the first adjacent dry-sand cell (down, left, right, up).
function soakAdjacentSand(e, idx, x, y) {
    const W = e.W, H = e.H, g = e.grid;
    const neighbors = [y + 1 < H ? idx + W : -1, x > 0 ? idx - 1 : -1, x < W - 1 ? idx + 1 : -1, y > 0 ? idx - W : -1];
    for (const nIdx of neighbors) if (nIdx >= 0 && g[nIdx] === MAT.SAND) { soakCell(e, idx, nIdx); return true; }
    return false;
}

// Sand resting on identical material may roll sideways into an empty cell.
function tryRoll(e, t, cx, cy, cIdx, dir) {
    const W = e.W, H = e.H, g = e.grid, vx = e.vx, vy = e.vy, u = e.upd;
    if (cx + dir < 0 || cx + dir >= W) return false;
    const hIdx = cIdx + dir, dIdx = hIdx + W;
    if (g[hIdx] !== MAT.EMPTY || g[dIdx] !== t || Math.random() >= 0.2) return false;
    g[hIdx] = t; g[cIdx] = MAT.EMPTY;
    vx[hIdx] = dir * 2.5; vy[hIdx] = -0.2;
    u[hIdx] = 1; u[cIdx] = 1; e.addA(hIdx); e.wake(cIdx);
    return true;
}

class PhysicsEngine {
    constructor(w, h) {
        this.W = w; this.H = h;
        this.grid = new Uint8Array(w * h);
        this.vol = new Float32Array(w * h);
        this.uf = new Float32Array((w + 1) * h);
        this.vf = new Float32Array(w * (h + 1));
        this.p = new Float32Array(w * h);
        this.pTmp = new Float32Array(w * h);
        this.div = new Float32Array(w * h);
        this.surface = new Uint8Array(w * h);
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
        // Fluid bookkeeping: list of water cell indices + position lookup.
        this.fluidList = new Int32Array(this.maxA);
        this.fluidPos = new Int32Array(w * h).fill(-1);
        this.fluidCount = 0;
    }

    // --- cell type helpers (keep fluidList consistent) ---
    addFluid(idx) {
        if (this.fluidPos[idx] < 0) { this.fluidPos[idx] = this.fluidCount; this.fluidList[this.fluidCount++] = idx; }
    }
    removeFluid(idx) {
        const pos = this.fluidPos[idx];
        if (pos < 0) return;
        const last = --this.fluidCount;
        const lastIdx = this.fluidList[last];
        this.fluidList[pos] = lastIdx;
        this.fluidPos[lastIdx] = pos;
        this.fluidPos[idx] = -1;
    }
    toWater(idx, volume) {
        this.vol[idx] = volume;
        this.grid[idx] = MAT.WATER;
        this.vx[idx] = 0; this.vy[idx] = 0;
        this.addFluid(idx);
        this.addA(idx); this.wake(idx);
    }
    toEmpty(idx) {
        this.grid[idx] = MAT.EMPTY;
        this.vol[idx] = 0;
        this.removeFluid(idx);
        this.addA(idx); this.wake(idx);
    }
    toType(idx, mat) {
        this.grid[idx] = mat;
        this.vol[idx] = 0;
        this.vx[idx] = 0; this.vy[idx] = 0;
        this.removeFluid(idx);
        this.addA(idx); this.wake(idx);
    }

    isSolid(x, y) {
        if (x < 0 || y < 0 || x >= this.W || y >= this.H) return true;
        const t = this.grid[y * this.W + x];
        return t === MAT.SAND || t === MAT.WET_SAND;
    }

    clear() {
        this.grid.fill(0); this.vol.fill(0); this.uf.fill(0); this.vf.fill(0);
        this.vx.fill(0); this.vy.fill(0); this.ep.fill(0);
        this.epc = this.actC = this.nxtC = 0;
        this.paintQ.length = 0;
        this.fluidPos.fill(-1); this.fluidCount = 0;
        this.dMin = 0; this.dMax = this.H - 1;
    }

    addA(i) {
        const y = (i / this.W) | 0;
        if (y < this.dMin) this.dMin = y;
        if (y > this.dMax) this.dMax = y;
        if (this.ep[i] !== this.epc && this.nxtC < this.maxA) { this.ep[i] = this.epc; this.nxtL[this.nxtC++] = i; }
    }

    // Wake the 8 cells around i so they get reprocessed next tick.
    wake(i) {
        const W = this.W, H = this.H, ep = this.ep, epc = this.epc, nxtL = this.nxtL, maxA = this.maxA;
        let nc = this.nxtC;
        const x = i % W, y = (i / W) | 0;
        const add = idx => { if (ep[idx] !== epc && nc < maxA) { ep[idx] = epc; nxtL[nc++] = idx; } };
        if (y > 0) { if (x > 0) add(i - W - 1); add(i - W); if (x < W - 1) add(i - W + 1); }
        if (x > 0) add(i - 1);
        if (x < W - 1) add(i + 1);
        if (y < H - 1) { if (x > 0) add(i + W - 1); add(i + W); if (x < W - 1) add(i + W + 1); }
        this.nxtC = nc;
    }

    // --- one incompressible fluid step ---
    waterStep(dt) {
        if (this.fluidCount === 0) return;
        const W = this.W, H = this.H, g = this.grid;
        const list = this.fluidList, n = this.fluidCount;

        // Gravity: one body-force impulse per face bordering fluid, and
        // never through a wall (walls are handled by the pressure solve).
        for (let k = 0; k < n; k++) {
            const i = list[k], x = i % W, y = (i / W) | 0;
            if (y + 1 < H && !this.isSolid(x, y + 1)) this.vf[(y + 1) * W + x] += GRAVITY * dt;
            else this.vf[(y + 1) * W + x] = 0;
            if (y > 0 && g[i - W] !== MAT.WATER) {
                if (!this.isSolid(x, y - 1)) this.vf[y * W + x] += GRAVITY * dt;
                else this.vf[y * W + x] = 0;
            } else if (y === 0) this.vf[y * W + x] = 0;
        }

        // Divergence + free-surface detection (surface = fluid next to empty).
        for (let k = 0; k < n; k++) {
            const i = list[k], x = i % W, y = (i / W) | 0;
            const uL = this.uf[y * (W + 1) + x], uR = this.uf[y * (W + 1) + x + 1];
            const vT = this.vf[y * W + x], vB = this.vf[(y + 1) * W + x];
            this.div[i] = (uR - uL) + (vB - vT);
            let s = 0;
            if (x === 0 || g[i - 1] === MAT.EMPTY) s = 1;
            else if (x === W - 1 || g[i + 1] === MAT.EMPTY) s = 1;
            else if (y === 0 || g[i - W] === MAT.EMPTY) s = 1;
            else if (y === H - 1 || g[i + W] === MAT.EMPTY) s = 1;
            this.surface[i] = s;
            this.p[i] = 0;
        }

        // Pressure projection (Jacobi). Free surface pins p = 0 (atmospheric).
        let p = this.p, pTmp = this.pTmp;
        for (let iter = 0; iter < PRESSURE_ITERS; iter++) {
            for (let k = 0; k < n; k++) {
                const i = list[k];
                if (this.surface[i]) { pTmp[i] = 0; continue; }
                const x = i % W, y = (i / W) | 0;
                const pv = idx => (g[idx] === MAT.WATER ? p[idx] : 0); // empty cells are free surface, p = 0
                let sum = 0, count = 0;
                if (x > 0 && !this.isSolid(x - 1, y)) { sum += pv(i - 1); count++; }
                if (x < W - 1 && !this.isSolid(x + 1, y)) { sum += pv(i + 1); count++; }
                if (y > 0 && !this.isSolid(x, y - 1)) { sum += pv(i - W); count++; }
                if (y < H - 1 && !this.isSolid(x, y + 1)) { sum += pv(i + W); count++; }
                pTmp[i] = count > 0 ? (sum - this.div[i]) / count : 0;
            }
            const tmp = p; p = pTmp; pTmp = tmp;
        }
        const pressure = p;

        // Subtract pressure gradient; zero out flow through solids.
        const clampFace = v => v > MAX_FACE_SPEED ? MAX_FACE_SPEED : v < -MAX_FACE_SPEED ? -MAX_FACE_SPEED : v;
        for (let k = 0; k < n; k++) {
            const i = list[k], x = i % W, y = (i / W) | 0;
            // Right face (always processed here, covers faces between two fluids).
            if (this.isSolid(x + 1, y) || this.isSolid(x, y)) this.uf[y * (W + 1) + x + 1] = 0;
            else {
                const pL = g[i] === MAT.WATER ? pressure[i] : 0;
                const pR = x + 1 < W && g[i + 1] === MAT.WATER ? pressure[i + 1] : 0;
                this.uf[y * (W + 1) + x + 1] = clampFace(this.uf[y * (W + 1) + x + 1] - (pR - pL));
            }
            // Bottom face.
            if (this.isSolid(x, y + 1) || this.isSolid(x, y)) this.vf[(y + 1) * W + x] = 0;
            else {
                const pT = pressure[i];
                const pB = y + 1 < H && g[i + W] === MAT.WATER ? pressure[i + W] : 0;
                this.vf[(y + 1) * W + x] = clampFace(this.vf[(y + 1) * W + x] - (pB - pT));
            }
            // Left face only if the left neighbor isn't fluid (otherwise the
            // owner of that face already handled it).
            if (x > 0 && g[i - 1] !== MAT.WATER) {
                if (this.isSolid(x - 1, y)) this.uf[y * (W + 1) + x] = 0;
                else this.uf[y * (W + 1) + x] = clampFace(this.uf[y * (W + 1) + x] - (pressure[i] - 0));
            }
            // Top face: boundary wall, or free-surface side (face between
            // two fluid cells is handled by the upper cell's bottom face).
            if (y === 0) this.vf[y * W + x] = 0;
            else if (g[i - W] !== MAT.WATER) {
                if (this.isSolid(x, y - 1)) this.vf[y * W + x] = 0;
                else this.vf[y * W + x] = clampFace(this.vf[y * W + x] - pressure[i]);
            }
        }

        // Advect volumes across faces (exact mass transfer).
        const move = (src, dst, amount) => {
            if (src < 0 || dst < 0 || dst >= W * H || src >= W * H) return;
            if (g[src] !== MAT.WATER) return;
            const dt_ = g[dst];
            if (dt_ !== MAT.WATER && dt_ !== MAT.EMPTY) return; // solid blocks
            const amt = Math.min(amount, this.vol[src], VOL_MAX - this.vol[dst]);
            if (amt <= 0) return;
            this.vol[src] -= amt;
            this.vol[dst] += amt;
            if (this.vol[src] <= 0) this.toEmpty(src);
            if (dt_ === MAT.EMPTY && this.vol[dst] > 0) { g[dst] = MAT.WATER; this.addFluid(dst); }
            this.addA(src); this.addA(dst); this.wake(src); this.wake(dst);
        };

        for (let k = 0; k < n; k++) {
            const i = list[k], x = i % W, y = (i / W) | 0;
            // Right face (between i and i+1) handles both flow directions.
            let q = this.uf[y * (W + 1) + x + 1] * dt;
            if (q > 0) move(i, i + 1, q); else if (q < 0 && x + 1 < W) move(i + 1, i, -q);
            // Bottom face (between i and i+W).
            q = this.vf[(y + 1) * W + x] * dt;
            if (q > 0) move(i, i + W, q); else if (q < 0 && y + 1 < H) move(i + W, i, -q);
            // Left face, only when left neighbor isn't fluid.
            if (x > 0 && g[i - 1] !== MAT.WATER) {
                q = this.uf[y * (W + 1) + x] * dt;
                if (q < 0) move(i, i - 1, -q); // outflow into empty/solid
            }
            // Top face, only when cell above isn't fluid.
            if (y > 0 && g[i - W] !== MAT.WATER) {
                q = this.vf[y * W + x] * dt;
                if (q < 0) move(i, i - W, -q); // upward outflow into empty
            }
        }

        // Water slowly wets dry sand it touches (capillary action).
        for (let k = 0; k < n; k++) {
            const i = list[k];
            if (g[i] !== MAT.WATER) continue; // may have emptied during advection
            if (Math.random() < 0.04) {
                const x = i % W, y = (i / W) | 0;
                soakAdjacentSand(this, i, x, y);
            }
        }
    }

    paint(x, y, items) { this.paintQ.push({ x, y, items }); }

    applyPaints() {
        for (const { x, y, items } of this.paintQ) {
            for (const { mat, size } of items) {
                if (size <= 0) continue;
                const spawnCount = Math.min(size * SPAWN_PER_UNIT, this.W * this.H);
                // Spawn in a rough square column below the cursor.
                const colW = Math.ceil(Math.sqrt(spawnCount));
                const startX = Math.max(0, Math.min(this.W - colW, x - (colW >> 1)));
                let spawned = 0;
                for (let c = 0; c < colW && spawned < spawnCount; c++) {
                    for (let row = 0; row < colW && spawned < spawnCount; row++) {
                        const ny = y + row;
                        if (ny < 0) continue;
                        if (ny >= this.H) break;
                        const idx = ny * this.W + startX + c;
                        if (this.grid[idx] === MAT.EMPTY) {
                            if (mat === MAT.WATER) this.toWater(idx, VOL_MAX);
                            else this.toType(idx, mat);
                            spawned++;
                        } else if (mat === MAT.WATER && this.grid[idx] === MAT.WATER && this.vol[idx] < VOL_MAX) {
                            this.vol[idx] = VOL_MAX;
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

        this.waterStep(TICK_S);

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
        if (this.tickAlt) for (let i = 0; i < actC; i++) { const idx = actL[i]; if (!u[idx]) this.proc(idx, 0); }
        else for (let i = actC - 1; i >= 0; i--) { const idx = actL[i]; if (!u[idx]) this.proc(idx, 0); }
    }

    proc(idx, depth) {
        const { W, H, grid: g, vx, vy, upd: u } = this;
        const x = idx % W, y = (idx / W) | 0, t = g[idx];
        if (t === MAT.EMPTY || t === MAT.WATER) return;
        u[idx] = 1;

        let vxc = vx[idx];
        let vyc = vy[idx] + (t === MAT.WET_SAND ? 1.35 : 1.2); // wet sand is heavier
        if (y + 1 >= H || g[idx + W] !== MAT.EMPTY) {
            vxc *= FRICTION[t];
            if (Math.abs(vxc) < 0.1) vxc = 0;
        }

        const avx = Math.abs(vxc), avy = Math.abs(vyc);
        const stepsToProcess = Math.min(MAX_STEPS, Math.max(avx, avy) | 0);

        let stepsX = 0, stepsY = 0;
        let cx = x, cy = y, cIdx = idx, moved = false;
        let finalVx = vxc, finalVy = vyc;

        for (let i = 0; i < stepsToProcess; i++) {
            let sx = 0, sy = 0;
            if (avx > stepsX) { sx = vxc < 0 ? -1 : 1; stepsX++; }
            if (avy > stepsY) { sy = vyc < 0 ? -1 : 1; stepsY++; }
            if (sx === 0 && sy === 0) break;

            let nx = cx + sx, ny = cy + sy;
            if (nx < 0 || nx >= W) { finalVx = 0; sx = 0; nx = cx; }
            if (ny < 0 || ny >= H) { finalVy = 0; sy = 0; ny = cy; }
            if (sx === 0 && sy === 0) break;

            const nIdx = ny * W + nx, nt = g[nIdx];

            if (nt === MAT.EMPTY) {
                g[nIdx] = t; g[cIdx] = MAT.EMPTY;
                this.addA(cIdx);
                u[nIdx] = 1; u[cIdx] = 1;
                cx = nx; cy = ny; cIdx = nIdx; moved = true;
            } else if (DENSITY[t] > DENSITY[nt]) {
                if (t === MAT.SAND && nt === MAT.WATER) {
                    // Sand displaces water: water volume moves into the vacated cell.
                    const displaced = this.vol[nIdx];
                    this.toType(nIdx, MAT.WET_SAND);
                    this.toWater(cIdx, displaced);
                    u[nIdx] = 1; u[cIdx] = 1; this.addA(nIdx); this.addA(cIdx); this.wake(nIdx); this.wake(cIdx);
                    return;
                }
                // Swap with lighter material (e.g. sand through water).
                g[cIdx] = nt; g[nIdx] = t;
                if (nt === MAT.WATER) {
                    this.vol[cIdx] = this.vol[nIdx]; this.vol[nIdx] = 0;
                    this.addFluid(cIdx); this.removeFluid(nIdx);
                }
                const tvx = vx[nIdx], tvy = vy[nIdx];
                vx[nIdx] = finalVx * 0.5; vy[nIdx] = finalVy * 0.5;
                vx[cIdx] = tvx * 0.8; vy[cIdx] = tvy * 0.8 - 1.5;
                u[nIdx] = 1; u[cIdx] = 1; this.addA(nIdx); this.addA(cIdx); this.wake(nIdx); this.wake(cIdx);
                return;
            } else if (nt === t) {
                if (ny + 1 < H && g[nIdx + W] === MAT.EMPTY) {
                    if (depth < 4) {
                        vx[nIdx] += finalVx * 0.5; vy[nIdx] += finalVy * 0.5;
                        u[nIdx] = 1; this.addA(nIdx); this.proc(nIdx, depth + 1);
                        if (g[nIdx] !== MAT.EMPTY) { finalVx = 0; finalVy = 0; break; }
                        finalVx *= 0.5; finalVy *= 0.5;
                    } else { finalVx = 0; finalVy = 0; break; }
                } else if (sy > 0) {
                    finalVy = 0;
                    vy[nIdx] += vyc * 0.1;
                    vx[nIdx] += vxc * 0.1;
                    u[nIdx] = 1; this.addA(nIdx);
                    finalVx = 0;
                    break;
                } else { finalVx *= -0.1; finalVy *= -0.1; break; }
            } else {
                if (sy > 0) {
                    finalVy = 0;
                    const sDir = finalVx > 0.1 ? 1 : finalVx < -0.1 ? -1 : (Math.random() < 0.5 ? 1 : -1);
                    if (tryDiagonalMove(this, t, cx, cy, cIdx, sDir, 3.0)) { cx += sDir; cy++; cIdx += W + sDir; moved = true; }
                    break;
                }
                finalVx *= -0.1; finalVy *= -0.1; break;
            }
        }

        if (moved) { this.wake(cIdx); this.wake(idx); }
        vx[cIdx] = finalVx; vy[cIdx] = finalVy;
        if (moved && (Math.abs(finalVx) >= 1.0 || Math.abs(finalVy) >= 1.0)) { this.addA(cIdx); return; }

        let rMoved = false;
        if (cy + 1 < H) {
            const bIdx = cIdx + W, bType = g[bIdx];
            if (bType === MAT.EMPTY || (bType === MAT.WATER && DENSITY[t] > DENSITY[MAT.WATER])) {
                if (bType === MAT.WATER) {
                    const displaced = this.vol[bIdx];
                    this.toType(bIdx, t);
                    this.toWater(cIdx, displaced);
                } else {
                    g[bIdx] = t; g[cIdx] = MAT.EMPTY;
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

        if (!rMoved) {
            vx[cIdx] *= 0.5; vy[cIdx] *= 0.5;
            if (Math.abs(vx[cIdx]) < 0.1) vx[cIdx] = 0;
            if (Math.abs(vy[cIdx]) < 0.1) vy[cIdx] = 0;
            if (vx[cIdx] === 0 && vy[cIdx] === 0 && (cy + 1 >= H || g[cIdx + W] !== MAT.EMPTY)) return;
        }
        this.addA(cIdx);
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
            const { W, H, grid, dMin, dMax } = engine;
            const y0 = Math.max(0, dMin), y1 = Math.min(H - 1, dMax);
            const start = y0 * W, n = (y1 - y0 + 1) * W;
            const out = new Uint8Array(n);
            out.set(grid.subarray(start, start + n));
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
    if (d.type === 'init') { engine = new PhysicsEngine(d.w, d.h); lastT = 0; lastTps = 0; lastStats = 0; tpsC = 0; tick(); }
    else if (d.type === 'paint' && engine) engine.paint(d.x, d.y, d.items);
    else if (d.type === 'clear' && engine) engine.clear();
};
