const EMPTY = 0, SAND = 1, WATER = 2, WET = 3;
const TICK_MS = 1000 / 60;
const MAX_PAINT = 550;
const DRY_TICKS = 1200;
const MAX_SOAK_DIST = 30;
const MAX_PARTICLES = 160000;
const MAX_DUNE_RUN = 8;

const DUNE_OFFSETS = new Int8Array([
    -8, 0, 8, 0, 0, -8, 0, 8,
    -6, -6, 6, -6, -6, 6, 6, 6,
    -20, 0, 20, 0, 0, -20, 0, 20,
    -17, -10, 17, -10, -10, -17, 10, -17,
    -17, 10, 17, 10, -10, 17, 10, 17,
]);

const COS_LUT = new Float32Array(256);
const SIN_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
    const a = (i * Math.PI * 2) / 256;
    COS_LUT[i] = Math.cos(a);
    SIN_LUT[i] = Math.sin(a);
}

let rng = 0x9e3779b9;
function rnd() {
    let x = rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (rng = x) >>> 0;
}
const rndf = () => (rnd() >>> 8) * 5.960464477539063e-8;
const rndDir = () => (rnd() & 1) ? 1 : -1;

let W = 0, H = 0, N = 0;
let grid, velX, dryTimer, wetDist, queued, stepped, renderBuf;
let active, upcoming, activeLen = 0, upcomingLen = 0;
let paintQueue = [];
let counts = [0, 0, 0, 0];
let dirtyTop = 0, dirtyBot = -1;
let prevPartTop = 0, prevPartBot = -1;
let partTop = 0, partBot = -1;
let tick = 1, forwards = true;

let pCount = 0;
const px = new Float32Array(MAX_PARTICLES);
const py = new Float32Array(MAX_PARTICLES);
const pvx = new Float32Array(MAX_PARTICLES);
const pvy = new Float32Array(MAX_PARTICLES);
const pgrav = new Float32Array(MAX_PARTICLES);
const pmat = new Uint8Array(MAX_PARTICLES);
const pdry = new Uint16Array(MAX_PARTICLES);
const pdist = new Uint8Array(MAX_PARTICLES);

function makeGrid(w, h) {
    W = w; H = h; N = w * h;
    grid = new Uint8Array(N);
    velX = new Int8Array(N);
    dryTimer = new Uint16Array(N);
    wetDist = new Uint8Array(N);
    queued = new Uint8Array(N);
    stepped = new Uint8Array(N);
    renderBuf = new Uint8Array(N);
    active = new Int32Array(N);
    upcoming = new Int32Array(N);
    activeLen = 0; upcomingLen = 0; paintQueue.length = 0;
    pCount = 0;
    counts.fill(0);
    tick = 1;
    dirtyTop = H; dirtyBot = -1;
    prevPartTop = H; prevPartBot = -1;
    partTop = H; partBot = -1;
}

function markY(y) {
    if (y < dirtyTop) dirtyTop = y;
    if (y > dirtyBot) dirtyBot = y;
}

function markDirty(i) {
    const y = (i / W) | 0;
    if (y < dirtyTop) dirtyTop = y;
    if (y > dirtyBot) dirtyBot = y;
}

function queue(i) {
    if (grid[i] && !queued[i]) {
        queued[i] = 1;
        upcoming[upcomingLen++] = i;
    }
}

function wakeXY(x, y) {
    const y0 = y > 0 ? y - 1 : 0, y1 = y + 1 < H ? y + 1 : H - 1;
    const x0 = x > 0 ? x - 1 : 0, x1 = x + 1 < W ? x + 1 : W - 1;
    for (let ny = y0; ny <= y1; ny++) {
        const row = ny * W;
        for (let nx = x0; nx <= x1; nx++) {
            const idx = row + nx;
            if (grid[idx] && !queued[idx]) {
                queued[idx] = 1;
                upcoming[upcomingLen++] = idx;
            }
        }
    }
}

function wake(i) {
    wakeXY(i % W, (i / W) | 0);
}

function moveCell(from, to) {
    grid[to] = grid[from]; velX[to] = velX[from];
    dryTimer[to] = dryTimer[from]; wetDist[to] = wetDist[from];
    grid[from] = EMPTY; velX[from] = 0; dryTimer[from] = 0; wetDist[from] = 0;
    stepped[from] = stepped[to] = tick;
    markDirty(from); markDirty(to);
}

function swapCells(a, b) {
    const g = grid[a], v = velX[a], t = dryTimer[a], wd = wetDist[a];
    grid[a] = grid[b]; velX[a] = velX[b]; dryTimer[a] = dryTimer[b]; wetDist[a] = wetDist[b];
    grid[b] = g; velX[b] = v; dryTimer[b] = t; wetDist[b] = wd;
    stepped[a] = stepped[b] = tick;
    markDirty(a); markDirty(b);
}

function becomeWet(i, dist) {
    if (grid[i] === SAND) {
        grid[i] = WET;
        dryTimer[i] = DRY_TICKS;
        wetDist[i] = dist < 255 ? dist : 255;
        counts[SAND]--; counts[WET]++;
        markDirty(i);
    }
}

function clampVelX(v) {
    const r = (v + (v >= 0 ? 0.5 : -0.5)) | 0;
    return r > 16 ? 16 : r < -16 ? -16 : r;
}

function spawnParticle(x, y, vx, vy, mat, dry, dist) {
    if (pCount >= MAX_PARTICLES) return false;
    const k = pCount++;
    px[k] = x; py[k] = y;
    pvx[k] = vx; pvy[k] = vy;
    pgrav[k] = mat === WATER ? 0.14 + rndf() * 0.16
        : mat === WET ? 0.21 + rndf() * 0.16
        : 0.17 + rndf() * 0.21;
    pmat[k] = mat;
    pdry[k] = dry;
    pdist[k] = dist;
    return true;
}

function removeParticle(k) {
    const last = --pCount;
    if (k !== last) {
        px[k] = px[last]; py[k] = py[last];
        pvx[k] = pvx[last]; pvy[k] = pvy[last];
        pgrav[k] = pgrav[last]; pmat[k] = pmat[last];
        pdry[k] = pdry[last]; pdist[k] = pdist[last];
    }
}

function detachToAir(i, x, y, mat) {
    const vx = mat === WATER ? velX[i] * 0.45 + (rndf() - 0.5) * 0.4
        : (rndf() - 0.5) * (mat === WET ? 0.25 : 0.4);
    if (!spawnParticle(x + 0.5, y + 0.5, vx, mat === WATER ? 0.5 : 0.4, mat, dryTimer[i], wetDist[i])) return false;
    grid[i] = EMPTY; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
    stepped[i] = tick;
    markY(y); wakeXY(x, y);
    return true;
}

function findNearestEmpty(cx, cy) {
    if (cx >= 0 && cx < W && cy >= 0 && cy < H && grid[cy * W + cx] === EMPTY) return cy * W + cx;
    const d1 = rndDir();
    for (let r = 1; r <= 4; r++) {
        for (let dy = 0; dy <= r; dy++) {
            const ny = cy - dy;
            if (ny < 0 || ny >= H) continue;
            const row = ny * W;
            const nx1 = cx + d1 * r;
            if (nx1 >= 0 && nx1 < W && grid[row + nx1] === EMPTY) return row + nx1;
            const nx2 = cx - d1 * r;
            if (nx2 >= 0 && nx2 < W && grid[row + nx2] === EMPTY) return row + nx2;
        }
        if (cy - r >= 0 && grid[(cy - r) * W + cx] === EMPTY) return (cy - r) * W + cx;
    }
    return -1;
}

function depositParticle(k, cx, cy) {
    const dest = findNearestEmpty(cx, cy);
    if (dest < 0) {
        py[k] = cy > 2.5 ? cy - 2 : 0.5;
        pvy[k] = -1.2;
        pvx[k] = (rndf() - 0.5) * 2.5;
        return;
    }
    const mat = pmat[k];
    grid[dest] = mat;
    dryTimer[dest] = pdry[k];
    wetDist[dest] = pdist[k];
    if (mat === WATER) {
        const avy = pvy[k] < 0 ? -pvy[k] : pvy[k];
        const impact = avy * 0.65 < 9 ? avy * 0.65 : 9;
        const avx = pvx[k] < 0 ? -pvx[k] : pvx[k];
        const splashDir = avx > 0.4 ? (pvx[k] > 0 ? 1 : -1) : rndDir();
        velX[dest] = clampVelX(pvx[k] * 1.1 + splashDir * impact);
    } else {
        velX[dest] = 0;
    }
    stepped[dest] = tick;
    markDirty(dest); queue(dest); wake(dest);
    removeParticle(k);
}

function stepParticles() {
    if (prevPartBot >= prevPartTop) {
        if (prevPartTop < dirtyTop) dirtyTop = prevPartTop;
        if (prevPartBot > dirtyBot) dirtyBot = prevPartBot;
    }
    partTop = H; partBot = -1;

    for (let k = pCount - 1; k >= 0; k--) {
        const x = px[k], y = py[k];
        let vx = pvx[k] * 0.994;
        let vy = pvy[k] + pgrav[k];
        if (vy > 18) vy = 18;

        let nx = x + vx, ny = y + vy;
        if (nx < 0) { nx = 0.5; vx = vx < 0 ? -vx * 0.5 : vx * 0.5; }
        else if (nx >= W) { nx = W - 0.5; vx = vx > 0 ? -vx * 0.5 : vx * 0.5; }
        if (ny < 0) { ny = 0.5; vy = vy < 0 ? -vy * 0.25 : vy * 0.25; }

        const dx = nx - x, dy = ny - y;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        const m = adx > ady ? adx : ady;
        const steps = m > 1 ? ((m + 0.999999) | 0) : 1;
        const stepX = dx / steps, stepY = dy / steps;

        let lastEx = x | 0, lastEy = y | 0;
        if (lastEx < 0) lastEx = 0; else if (lastEx >= W) lastEx = W - 1;
        if (lastEy < 0) lastEy = 0; else if (lastEy >= H) lastEy = H - 1;

        let landed = false;
        const mat = pmat[k];

        for (let s = 1; s <= steps; s++) {
            const cx = (x + stepX * s) | 0;
            const cy = (y + stepY * s) | 0;
            if (cx < 0 || cx >= W) { vx = -vx * 0.5; break; }
            if (cy >= H) {
                pvx[k] = vx; pvy[k] = vy;
                depositParticle(k, lastEx, H - 1);
                landed = true;
                break;
            }
            if (cy < 0) continue;

            const ci = cy * W + cx;
            const hit = grid[ci];
            if (hit === EMPTY) {
                lastEx = cx; lastEy = cy;
            } else {
                if (vy < 0 && cy < lastEy) {
                    vy = -vy * 0.25;
                    nx = lastEx + 0.5; ny = lastEy + 0.5;
                    break;
                }
                if (mat === WATER && hit === SAND) {
                    becomeWet(ci, 1);
                    wakeXY(cx, cy);
                    counts[WATER]--;
                    removeParticle(k);
                    landed = true;
                    break;
                }
                if (mat === SAND && hit === WATER) {
                    grid[ci] = WET; velX[ci] = 0; dryTimer[ci] = DRY_TICKS; wetDist[ci] = 1;
                    counts[SAND]--; counts[WATER]--; counts[WET]++;
                    stepped[ci] = tick;
                    markY(cy); queue(ci); wakeXY(cx, cy);
                    removeParticle(k);
                    landed = true;
                    break;
                }
                pvx[k] = vx; pvy[k] = vy;
                depositParticle(k, lastEx, lastEy);
                landed = true;
                break;
            }
        }

        if (!landed) {
            const iy = ny | 0;
            if (iy >= H - 1 && vy >= 0) {
                pvx[k] = vx; pvy[k] = vy;
                const ix = nx | 0;
                depositParticle(k, ix < 0 ? 0 : ix >= W ? W - 1 : ix, H - 1);
            } else {
                px[k] = nx; py[k] = ny;
                pvx[k] = vx; pvy[k] = vy;
                if (iy < partTop) partTop = iy;
                if (iy > partBot) partBot = iy;
            }
        }
    }
}

function applyPaints() {
    for (let p = 0; p < paintQueue.length; p++) {
        const s = paintQueue[p];
        const r = s.r, r2 = r * r, step = Math.max(1, (r * 0.6) | 0);
        const dist = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
        const n = dist ? Math.max(1, Math.ceil(dist / step)) : 0;
        let created = 0;

        if (s.mat === EMPTY && pCount > 0) {
            for (let k = pCount - 1; k >= 0; k--) {
                const ex = px[k] - s.x1, ey = py[k] - s.y1;
                if (ex * ex + ey * ey <= r2) {
                    counts[pmat[k]]--;
                    removeParticle(k);
                }
            }
        }

        const prob = s.density * 0.35;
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
                            grid[i] = EMPTY; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
                            markY(y); wakeXY(x, y);
                        }
                    } else if (grid[i] === EMPTY && rndf() < prob) {
                        const a = rnd() & 255;
                        const spd = s.mat === WATER ? 0.9 + rndf() * 3.4 : 0.6 + rndf() * 2.8;
                        if (spawnParticle(x + 0.5, y + 0.5, COS_LUT[a] * spd, SIN_LUT[a] * spd, s.mat, 0, 0)) {
                            counts[s.mat]++;
                            if (++created >= MAX_PAINT) break;
                        } else {
                            grid[i] = s.mat; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
                            counts[s.mat]++;
                            markY(y); queue(i);
                            if (++created >= MAX_PAINT) break;
                        }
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

    const tmp = active; active = upcoming; upcoming = tmp;
    const len = (activeLen = upcomingLen);
    upcomingLen = 0;
    for (let k = 0; k < len; k++) queued[active[k]] = 0;

    stepParticles();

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

function duneMaxRun(x, y) {
    let solid = 0;
    for (let k = 0; k < 40; k += 2) {
        const sx = x + DUNE_OFFSETS[k];
        const sy = y + DUNE_OFFSETS[k + 1];
        if (sy < 0) continue;
        if (sy >= H || sx < 0 || sx >= W) solid++;
        else {
            const m = grid[sy * W + sx];
            if (m === SAND || m === WET) solid++;
        }
    }
    return solid >= 10 ? 1 : solid === 9 ? 2 : solid === 8 ? 4 : solid === 7 ? 6 : MAX_DUNE_RUN;
}

function stepGrain(i, x, y, wet) {
    const below = y + 1 < H ? i + W : -1;

    if (below >= 0) {
        const belowMat = grid[below];
        if (belowMat === EMPTY) {
            if (y + 2 < H && grid[below + W] === EMPTY && detachToAir(i, x, y, wet ? WET : SAND)) return;
            moveCell(i, below);
            queue(below); wakeXY(x, y);
            return;
        }
        if (belowMat === WATER) {
            if (!wet) {
                counts[WATER]--;
                moveCell(i, below);
                becomeWet(below, 1);
            } else {
                swapCells(i, below);
                velX[i] = 0;
                queue(i);
            }
            queue(below); wakeXY(x, y); wakeXY(x, y + 1);
            return;
        }

        const first = rndDir();
        for (let t = 0; t < 2; t++) {
            const d = t ? -first : first, nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d, side = grid[i + d];
            if (grid[dest] === EMPTY && side === EMPTY) {
                if (wet) {
                    if (y + 2 >= H || grid[dest + W] !== EMPTY) continue;
                    if ((y + 3 >= H || grid[dest + 2 * W] !== EMPTY) && rndf() > 0.22) continue;
                } else if (y + 3 < H && grid[dest + W] === EMPTY && grid[dest + 2 * W] === EMPTY) {
                    if (spawnParticle(nx + 0.5, y + 1.5, d * (0.6 + rndf() * 0.7), 0.7, SAND, 0, 0)) {
                        grid[i] = EMPTY; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
                        stepped[i] = tick;
                        markY(y); wakeXY(x, y);
                        return;
                    }
                }
                moveCell(i, dest);
                queue(dest); wakeXY(x, y);
                return;
            }
            if (grid[dest] === WATER && side !== SAND && side !== WET) {
                if (!wet) {
                    counts[WATER]--;
                    moveCell(i, dest);
                    becomeWet(dest, 1);
                    queue(dest); wakeXY(x, y); wakeXY(nx, y + 1);
                    return;
                }
                swapCells(i, dest);
                velX[i] = 0;
                queue(dest); queue(i); wakeXY(x, y); wakeXY(nx, y + 1);
                return;
            }
        }
    }

    if (!wet && below >= 0 && (y === 0 || grid[i - W] === EMPTY)) {
        let sL = 99, sR = 99;
        for (let k = 1; k <= MAX_DUNE_RUN; k++) {
            if (x - k < 0 || grid[i - k] !== EMPTY) break;
            if (grid[below - k] === EMPTY) { sL = k; break; }
        }
        for (let k = 1; k <= MAX_DUNE_RUN; k++) {
            if (x + k >= W || grid[i + k] !== EMPTY) break;
            if (grid[below + k] === EMPTY) { sR = k; break; }
        }
        const minS = sL < sR ? sL : sR;
        if (minS >= 2 && minS <= MAX_DUNE_RUN && minS <= duneMaxRun(x, y)) {
            const dir = sL < sR ? -1 : sR < sL ? 1 : rndDir();
            const dest = i + dir;
            moveCell(i, dest);
            queue(dest); wakeXY(x, y);
            return;
        }
    }

    if (wet && dryTimer[i] > DRY_TICKS) {
        const curDist = wetDist[i];
        if (curDist < MAX_SOAK_DIST) {
            const nextDist = curDist + 1;
            const d1 = rndDir(), d2 = -d1;
            let dry = -1;
            if (below >= 0 && grid[below] === SAND) dry = below;
            else if (below >= 0 && x + d1 >= 0 && x + d1 < W && grid[below + d1] === SAND) dry = below + d1;
            else if (below >= 0 && x + d2 >= 0 && x + d2 < W && grid[below + d2] === SAND) dry = below + d2;
            else if (x + d1 >= 0 && x + d1 < W && grid[i + d1] === SAND) dry = i + d1;
            else if (x + d2 >= 0 && x + d2 < W && grid[i + d2] === SAND) dry = i + d2;
            else if (y > 0 && grid[i - W] === SAND) dry = i - W;
            if (dry >= 0) {
                dryTimer[i] = DRY_TICKS;
                becomeWet(dry, nextDist);
                wakeXY(x, y); wake(dry);
                return;
            }

            let pass = -1;
            if (below >= 0) {
                if (grid[below] === WET && dryTimer[below] <= DRY_TICKS) pass = below;
                else if (x + d1 >= 0 && x + d1 < W && grid[below + d1] === WET && dryTimer[below + d1] <= DRY_TICKS) pass = below + d1;
                else if (x + d2 >= 0 && x + d2 < W && grid[below + d2] === WET && dryTimer[below + d2] <= DRY_TICKS) pass = below + d2;
            }
            if (pass < 0) {
                if (x + d1 >= 0 && x + d1 < W && grid[i + d1] === WET && dryTimer[i + d1] <= DRY_TICKS && wetDist[i + d1] > curDist) pass = i + d1;
                else if (x + d2 >= 0 && x + d2 < W && grid[i + d2] === WET && dryTimer[i + d2] <= DRY_TICKS && wetDist[i + d2] > curDist) pass = i + d2;
            }
            if (pass >= 0) {
                dryTimer[i] = DRY_TICKS;
                dryTimer[pass] = DRY_TICKS + 1;
                wetDist[pass] = nextDist;
                queue(pass); wakeXY(x, y);
                return;
            }
        }
    }

    if (wet && y > 0 && grid[i - W] === EMPTY) {
        const touchingWater =
            (x > 0 && grid[i - 1] === WATER) ||
            (x + 1 < W && grid[i + 1] === WATER) ||
            (below >= 0 && grid[below] === WATER);
        if (!touchingWater) {
            if (dryTimer[i] > DRY_TICKS) {
                if (rndf() < 0.015) dryTimer[i]--;
                queue(i);
            } else if (--dryTimer[i] <= 0) {
                grid[i] = SAND; wetDist[i] = 0;
                counts[WET]--; counts[SAND]++;
                markY(y); wakeXY(x, y);
            } else {
                queue(i);
            }
        }
    }
}

function absorbWater(i, x, y, target, isDry) {
    if (isDry) {
        becomeWet(target, 1);
    } else {
        wetDist[target] = 0;
        dryTimer[target] = DRY_TICKS + 1;
        queue(target);
    }
    grid[i] = EMPTY; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
    counts[WATER]--;
    markY(y); wakeXY(x, y); wake(target);
}

function tryPressureEqualize(i, x, y) {
    const dir = velX[i] !== 0 ? (velX[i] > 0 ? 1 : -1) : rndDir();
    let cy = y, dSteps = 0;

    while (dSteps < 48 && cy + 1 < H && grid[(cy + 1) * W + x] === WATER) {
        cy++; dSteps++;
        if (dSteps >= 3 && ((dSteps & 3) === 0 || cy + 1 >= H || grid[(cy + 1) * W + x] !== WATER)) {
            let sx = x;
            const row = cy * W;
            for (let s = 0; s < 96; s++) {
                const nx = sx + dir;
                if (nx < 0 || nx >= W) break;
                const nm = grid[row + nx];
                if (nm === EMPTY) {
                    if (cy > y) {
                        const dest = row + nx;
                        moveCell(i, dest);
                        velX[dest] = dir * 6;
                        queue(dest); wakeXY(x, y); wakeXY(nx, cy);
                        return true;
                    }
                    break;
                }
                if (nm !== WATER) break;
                sx = nx;

                if (cy > y + 1 && grid[row - W + sx] === EMPTY) {
                    const dest = row - W + sx;
                    moveCell(i, dest);
                    velX[dest] = dir * 4;
                    queue(dest); wakeXY(x, y); wakeXY(sx, cy - 1);
                    return true;
                }
                if (cy > y + 1 && grid[row - W + sx] === WATER && (s & 3) === 3) {
                    let uy = cy - 1;
                    while (uy > y + 1 && grid[uy * W + sx] === WATER) uy--;
                    if (uy > y && grid[uy * W + sx] === EMPTY) {
                        const dest = uy * W + sx;
                        moveCell(i, dest);
                        velX[dest] = dir * 4;
                        queue(dest); wakeXY(x, y); wakeXY(sx, uy);
                        return true;
                    }
                }
            }
        }
    }
    return false;
}

function stepWater(i, x, y) {
    const below = y + 1 < H ? i + W : -1;

    if (below >= 0 && grid[below] === EMPTY) {
        if (y + 2 < H && grid[below + W] === EMPTY && detachToAir(i, x, y, WATER)) return;
        moveCell(i, below);
        queue(below); wakeXY(x, y);
        return;
    }

    const first = rndDir(), second = -first;
    let sand = -1;
    if (below >= 0 && grid[below] === SAND) sand = below;
    else if (x + first >= 0 && x + first < W && grid[i + first] === SAND) sand = i + first;
    else if (x + second >= 0 && x + second < W && grid[i + second] === SAND) sand = i + second;
    else if (below >= 0 && x + first >= 0 && x + first < W && grid[below + first] === SAND) sand = below + first;
    else if (below >= 0 && x + second >= 0 && x + second < W && grid[below + second] === SAND) sand = below + second;
    else if (y > 0 && grid[i - W] === SAND) sand = i - W;
    if (sand >= 0) { absorbWater(i, x, y, sand, true); return; }

    if (below >= 0 && grid[below] === WET && dryTimer[below] <= DRY_TICKS) {
        absorbWater(i, x, y, below, false);
        return;
    }

    if (below >= 0) {
        const pref = velX[i] > 0 ? 1 : velX[i] < 0 ? -1 : first;
        for (let t = 0; t < 2; t++) {
            const d = t ? -pref : pref, nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d;
            if (grid[dest] === EMPTY && grid[i + d] === EMPTY) {
                moveCell(i, dest);
                velX[dest] = clampVelX(velX[dest] + d * 3);
                queue(dest); wakeXY(x, y);
                return;
            }
        }
    }

    if (x + first >= 0 && x + first < W && grid[i + first] === WET && dryTimer[i + first] <= DRY_TICKS) {
        absorbWater(i, x, y, i + first, false); return;
    }
    if (x + second >= 0 && x + second < W && grid[i + second] === WET && dryTimer[i + second] <= DRY_TICKS) {
        absorbWater(i, x, y, i + second, false); return;
    }

    const onWater = below >= 0 && grid[below] === WATER;
    let openL = 0, dropL = 99;
    while (openL < 14 && x - openL > 0 && grid[i - openL - 1] === EMPTY) {
        openL++;
        if (below >= 0 && dropL === 99 && grid[below - openL] === EMPTY) { dropL = openL; break; }
    }
    let openR = 0, dropR = 99;
    while (openR < 14 && x + openR + 1 < W && grid[i + openR + 1] === EMPTY) {
        openR++;
        if (below >= 0 && dropR === 99 && grid[below + openR] === EMPTY) { dropR = openR; break; }
    }

    const vx = velX[i];
    if (openL > 0 || openR > 0) {
        let dir = 0;
        let speed = vx < 0 ? -vx : vx;

        if (dropL < dropR) { dir = -1; const s = dropL + 3 < 12 ? dropL + 3 : 12; if (s > speed) speed = s; }
        else if (dropR < dropL) { dir = 1; const s = dropR + 3 < 12 ? dropR + 3 : 12; if (s > speed) speed = s; }
        else if (vx !== 0) {
            dir = vx > 0 ? 1 : -1;
            if ((dir < 0 ? openL : openR) === 0) {
                if ((dir < 0 ? openR : openL) > 0 && speed >= 2) { dir = -dir; speed = (speed * 0.65) | 0; }
                else dir = 0;
            }
        } else if (onWater) {
            dir = openL > openR ? -1 : openR > openL ? 1 : first;
            speed = 8;
        } else if (y > 0 && grid[i - W] === WATER) {
            dir = openL > openR ? -1 : openR > openL ? 1 : first;
            speed = 7;
        }

        if (dir !== 0 && speed > 0) {
            const avail = dir < 0 ? openL : openR;
            const maxStep = avail < speed ? avail : speed;
            if (maxStep > 0) {
                let dest = i;
                for (let s = 1; s <= maxStep; s++) {
                    dest = i + dir * s;
                    if (below >= 0 && grid[dest + W] === EMPTY) break;
                }
                moveCell(i, dest);
                const nextSpd = onWater ? (speed > 4 ? speed : 4) : (speed > 1 ? speed - 1 : 0);
                velX[dest] = clampVelX(dir * nextSpd);
                queue(dest); wakeXY(x, y);
                return;
            }
        }
        velX[i] = 0;
    } else if (vx !== 0) {
        velX[i] = 0;
    }

    if (onWater && (y === 0 || grid[i - W] === EMPTY)) {
        const pushDir = vx > 0 ? 1 : vx < 0 ? -1 : first;
        for (let t = 0; t < 2; t++) {
            const d = t ? -pushDir : pushDir;
            for (let s = 1; s <= 96; s++) {
                const nx = x + d * s;
                if (nx < 0 || nx >= W) break;
                const ni = i + d * s;
                const m = grid[ni];
                if (m === EMPTY) {
                    moveCell(i, ni);
                    velX[ni] = d * 8;
                    queue(ni); wakeXY(x, y); wakeXY(nx, y);
                    return;
                }
                if (m !== WATER) break;
            }
        }
        tryPressureEqualize(i, x, y);
    }
}

function clearGrid() {
    grid.fill(EMPTY); velX.fill(0); dryTimer.fill(0); wetDist.fill(0);
    queued.fill(0); stepped.fill(0);
    activeLen = 0; upcomingLen = 0; paintQueue.length = 0;
    pCount = 0;
    counts.fill(0);
    tick = 1;
    dirtyTop = 0; dirtyBot = H - 1;
    prevPartTop = H; prevPartBot = -1;
    partTop = H; partBot = -1;
}

function resizeGrid(newW, newH) {
    const oldW = W, oldH = H, oldGrid = grid, oldVel = velX, oldDry = dryTimer, oldDist = wetDist;
    const oldPCount = pCount;
    makeGrid(newW, newH);

    const copyW = Math.min(oldW, newW), copyH = Math.min(oldH, newH);
    for (let y = 0; y < copyH; y++) {
        const srcRow = y * oldW, dstRow = y * W;
        for (let x = 0; x < copyW; x++) {
            const mat = oldGrid[srcRow + x];
            if (mat !== EMPTY) {
                const to = dstRow + x;
                grid[to] = mat; velX[to] = oldVel[srcRow + x];
                dryTimer[to] = oldDry[srcRow + x]; wetDist[to] = oldDist[srcRow + x];
                counts[mat]++;
                queue(to);
            }
        }
    }
    let write = 0;
    for (let k = 0; k < oldPCount; k++) {
        if (px[k] < W && py[k] < H) {
            if (write !== k) {
                px[write] = px[k]; py[write] = py[k];
                pvx[write] = pvx[k]; pvy[write] = pvy[k];
                pgrav[write] = pgrav[k]; pmat[write] = pmat[k];
                pdry[write] = pdry[k]; pdist[write] = pdist[k];
            }
            counts[pmat[write]]++;
            write++;
        }
    }
    pCount = write;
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

    let rTop = dirtyTop, rBot = dirtyBot;
    if (prevPartBot >= prevPartTop) {
        if (prevPartTop < rTop) rTop = prevPartTop;
        if (prevPartBot > rBot) rBot = prevPartBot;
    }
    if (partBot >= partTop) {
        if (partTop < rTop) rTop = partTop;
        if (partBot > rBot) rBot = partBot;
    }

    if (rBot >= rTop && renderBuf) {
        if (rTop < 0) rTop = 0;
        if (rBot >= H) rBot = H - 1;
        const rows = rBot - rTop + 1;
        renderBuf.set(grid.subarray(rTop * W, (rBot + 1) * W), 0);
        for (let k = 0; k < pCount; k++) {
            const ix = px[k] | 0, iy = py[k] | 0;
            if (iy >= rTop && iy <= rBot && ix >= 0 && ix < W) {
                renderBuf[(iy - rTop) * W + ix] = pmat[k];
            }
        }
        const buf = renderBuf.buffer;
        renderBuf = null;
        self.postMessage({ type: 'render', buf, w: W, h: H, y0: rTop, rows }, [buf]);
        dirtyTop = H; dirtyBot = -1;
        prevPartTop = partTop; prevPartBot = partBot;
    }

    if (now - statsTime >= 500) {
        const tps = Math.round((tickCount - ticksAtStats) * 1000 / Math.max(1, now - statsTime));
        ticksAtStats = tickCount;
        statsTime = now;
        self.postMessage({ type: 'stats', active: activeLen + pCount, tps, counts: counts.slice() });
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
