// Web Worker simulation: 0 = empty, 1 = sand, 2 = water, 3 = wet sand.
// Airborne particles fly ballistically (gravity, varying fall pace, no in-air collisions)
// and deposit onto the cellular grid on landing. Grid cells sleep until woken by neighbor changes.
const EMPTY = 0, SAND = 1, WATER = 2, WET = 3;
const TICK_MS = 1000 / 60;
const MAX_PAINT = 550;
const DRY_TICKS = 1200;
const MAX_SOAK_DIST = 30;
const MAX_PARTICLES = 160000;
const MAX_DUNE_RUN = 8;

// 20 symmetric sample points (radii ~8 and ~20) for local sand support / crest curvature.
// Straight 45-deg flank => ~10-11 solid; sharp 45-deg peak => ~6 solid.
const DUNE_OFFSETS = new Int8Array([
    -8, 0,    8, 0,    0, -8,    0, 8,
    -6, -6,   6, -6,  -6, 6,     6, 6,
    -20, 0,   20, 0,   0, -20,   0, 20,
    -17, -10, 17, -10, -10, -17, 10, -17,
    -17, 10,  17, 10,  -10, 17,  10, 17,
]);

let W = 0, H = 0, N = 0;
let grid, velX, dryTimer, wetDist, queued, stepped, renderBuf;
let active = [], upcoming = [], paintQueue = [];
let counts = [0, 0, 0, 0];
let dirtyTop = 0, dirtyBot = -1;
let prevPartTop = 0, prevPartBot = -1;
let partTop = 0, partBot = -1;
let tick = 1, forwards = true;

// Airborne particle pool (Structure of Arrays for fast iteration, zero in-air collisions)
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
    active.length = 0; upcoming.length = 0; paintQueue.length = 0;
    pCount = 0;
    counts.fill(0);
    tick = 1;
    dirtyTop = H; dirtyBot = -1;
    prevPartTop = H; prevPartBot = -1;
    partTop = H; partBot = -1;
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

function spawnParticle(x, y, vx, vy, mat, dry, dist) {
    if (pCount >= MAX_PARTICLES) return false;
    const k = pCount++;
    px[k] = x; py[k] = y;
    pvx[k] = vx; pvy[k] = vy;
    // Per-particle gravity variation so things accelerate and fall at different paces
    if (mat === WATER) pgrav[k] = 0.14 + Math.random() * 0.16;
    else if (mat === WET) pgrav[k] = 0.21 + Math.random() * 0.16;
    else pgrav[k] = 0.17 + Math.random() * 0.21;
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
    let vx, vy;
    if (mat === WATER) {
        vx = velX[i] * 0.45 + (Math.random() - 0.5) * 0.4;
        vy = 0.5;
    } else if (mat === WET) {
        vx = (Math.random() - 0.5) * 0.25;
        vy = 0.4;
    } else {
        vx = (Math.random() - 0.5) * 0.4;
        vy = 0.4;
    }
    if (!spawnParticle(x + 0.5, y + 0.5, vx, vy, mat, dryTimer[i], wetDist[i])) return false;
    grid[i] = EMPTY; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
    stepped[i] = tick;
    markDirty(i); wake(i);
    return true;
}

function findNearestEmpty(cx, cy) {
    if (cx >= 0 && cx < W && cy >= 0 && cy < H && grid[cy * W + cx] === EMPTY) return cy * W + cx;
    const d1 = Math.random() < 0.5 ? -1 : 1;
    for (let r = 1; r <= 4; r++) {
        // Prefer sideways/diagonal spread first so heavy pours don't stack into artificial spires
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

function clampVelX(v) {
    const r = Math.round(v);
    return r > 16 ? 16 : r < -16 ? -16 : r;
}

function depositParticle(k, cx, cy) {
    const dest = findNearestEmpty(cx, cy);
    if (dest < 0) {
        // Crowded spot: gently bounce upward for 1 tick rather than losing the particle
        py[k] = Math.max(0.5, cy - 2);
        pvy[k] = -1.2;
        pvx[k] = (Math.random() - 0.5) * 2.5;
        return;
    }
    const mat = pmat[k];
    grid[dest] = mat;
    dryTimer[dest] = pdry[k];
    wetDist[dest] = pdist[k];
    if (mat === WATER) {
        // Convert downward impact speed into sideways fluid splash momentum
        const impact = Math.min(9, Math.abs(pvy[k]) * 0.65);
        const splashDir = Math.abs(pvx[k]) > 0.4 ? (pvx[k] > 0 ? 1 : -1) : (Math.random() < 0.5 ? -1 : 1);
        velX[dest] = clampVelX(pvx[k] * 1.1 + splashDir * impact);
    } else {
        velX[dest] = 0;
    }
    stepped[dest] = tick;
    markDirty(dest); queue(dest); wake(dest);
    removeParticle(k);
}

function stepParticles() {
    // Ensure previous airborne particle band is cleared on next render
    if (prevPartBot >= prevPartTop) {
        if (prevPartTop < dirtyTop) dirtyTop = prevPartTop;
        if (prevPartBot > dirtyBot) dirtyBot = prevPartBot;
    }
    partTop = H; partBot = -1;

    for (let k = pCount - 1; k >= 0; k--) {
        let x = px[k], y = py[k];
        let vx = pvx[k] * 0.994;
        let vy = pvy[k] + pgrav[k];
        if (vy > 18) vy = 18;

        let nx = x + vx;
        let ny = y + vy;

        // Bounce off left/right screen edges
        if (nx < 0) { nx = 0.5; vx = Math.abs(vx) * 0.5; }
        else if (nx >= W) { nx = W - 0.5; vx = -Math.abs(vx) * 0.5; }
        if (ny < 0) { ny = 0.5; vy = Math.abs(vy) * 0.25; }

        const dx = nx - x, dy = ny - y;
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
        const stepX = dx / steps, stepY = dy / steps;

        let lastEx = x | 0, lastEy = y | 0;
        if (lastEx < 0) lastEx = 0; else if (lastEx >= W) lastEx = W - 1;
        if (lastEy < 0) lastEy = 0; else if (lastEy >= H) lastEy = H - 1;

        let landed = false;
        const mat = pmat[k];

        for (let s = 1; s <= steps; s++) {
            const cx = (x + stepX * s) | 0;
            const cy = (y + stepY * s) | 0;
            if (cx < 0 || cx >= W) {
                vx = -vx * 0.5;
                break;
            }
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
                // Hitting underside of a ceiling while moving upward -> bounce instead of sticking
                if (vy < 0 && cy < lastEy) {
                    vy = Math.abs(vy) * 0.25;
                    nx = lastEx + 0.5; ny = lastEy + 0.5;
                    break;
                }
                // Water hitting dry sand directly -> immediate soak
                if (mat === WATER && hit === SAND) {
                    becomeWet(ci, 1);
                    wake(ci);
                    counts[WATER]--;
                    removeParticle(k);
                    landed = true;
                    break;
                }
                // Dry sand hitting water directly -> absorb water and become wet sand
                if (mat === SAND && hit === WATER) {
                    grid[ci] = WET; velX[ci] = 0; dryTimer[ci] = DRY_TICKS; wetDist[ci] = 1;
                    counts[SAND]--; counts[WATER]--; counts[WET]++;
                    stepped[ci] = tick;
                    markDirty(ci); queue(ci); wake(ci);
                    removeParticle(k);
                    landed = true;
                    break;
                }
                // Land on top of/before the struck grid cell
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
                depositParticle(k, Math.min(W - 1, Math.max(0, nx | 0)), H - 1);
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
            // Erase airborne particles along the stroke as well
            for (let k = pCount - 1; k >= 0; k--) {
                const ex = px[k] - s.x1, ey = py[k] - s.y1;
                if (ex * ex + ey * ey <= r2) {
                    counts[pmat[k]]--;
                    removeParticle(k);
                }
            }
        }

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
                            markDirty(i); wake(i);
                        }
                    } else if (grid[i] === EMPTY && Math.random() < s.density * 0.35) {
                        // Throw particle in a random horizontal + vertical direction
                        const angle = Math.random() * Math.PI * 2;
                        const spd = s.mat === WATER
                            ? 0.9 + Math.random() * 3.4
                            : 0.6 + Math.random() * 2.8;
                        const vx = Math.cos(angle) * spd;
                        const vy = Math.sin(angle) * spd;
                        if (spawnParticle(x + 0.5, y + 0.5, vx, vy, s.mat, 0, 0)) {
                            counts[s.mat]++;
                            if (++created >= MAX_PAINT) break;
                        } else {
                            // Pool full fallback: place directly in grid
                            grid[i] = s.mat; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
                            counts[s.mat]++;
                            markDirty(i); queue(i);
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

    const tmp = active; active = upcoming; upcoming = tmp; upcoming.length = 0;
    const len = active.length;
    for (let k = 0; k < len; k++) queued[active[k]] = 0;

    // Step airborne ballistic particles after swapping queues so newly deposited cells
    // are cleanly queued into upcoming for next tick (zero missed steps or trapped gaps)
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

// Compute allowed horizontal slide distance for dry sand based on local neighborhood support.
// Less nearby sand (near the crest of a dune) => shallower allowed slope => rounded dune tops.
function duneMaxRun(x, y) {
    let solid = 0;
    for (let k = 0; k < DUNE_OFFSETS.length; k += 2) {
        const sx = x + DUNE_OFFSETS[k];
        const sy = y + DUNE_OFFSETS[k + 1];
        if (sy < 0) continue;
        if (sy >= H || sx < 0 || sx >= W) {
            solid++;
        } else {
            const m = grid[sy * W + sx];
            if (m === SAND || m === WET) solid++;
        }
    }
    if (solid >= 10) return 1; // Flank or flat ground: crisp 45 deg
    if (solid === 9) return 2; // Upper shoulder: 1:2 (~27 deg)
    if (solid === 8) return 4; // Rounded crest: 1:4 (~14 deg)
    if (solid === 7) return 6; // Broad top: 1:6 (~9.5 deg)
    return MAX_DUNE_RUN;       // Sharp peak: 1:8 (~7 deg) -> smooth rounded dome
}

function stepGrain(i, x, y, wet) {
    const below = y + 1 < H ? i + W : -1;

    // 1. Fall straight down into air (detach to ballistic particle if open drop >= 2px) or sink into water.
    if (below >= 0) {
        const belowMat = grid[below];
        if (belowMat === EMPTY) {
            if (y + 2 < H && grid[below + W] === EMPTY && detachToAir(i, x, y, wet ? WET : SAND)) {
                return;
            }
            moveCell(i, below);
            queue(below); wake(i);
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
            queue(below); wake(i); wake(below);
            return;
        }
    }

    // 2. Slide diagonally off a slope (or absorb/sink diagonally into water).
    // Wet sand has cohesion and can stack at a much steeper angle (~63-72 deg) in air.
    if (below >= 0) {
        const first = Math.random() < 0.5 ? -1 : 1;
        for (let t = 0; t < 2; t++) {
            const d = t ? -first : first, nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d, side = grid[i + d];
            if (grid[dest] === EMPTY && side === EMPTY) {
                if (wet) {
                    // Wet sand only slides in air when facing a steep 2-3px cliff
                    const drop2 = y + 2 < H && grid[dest + W] === EMPTY;
                    if (!drop2) continue;
                    const drop3 = y + 3 < H && grid[dest + 2 * W] === EMPTY;
                    if (!drop3 && Math.random() > 0.22) continue;
                } else if (y + 3 < H && grid[dest + W] === EMPTY && grid[dest + 2 * W] === EMPTY) {
                    // Rolling off a steep cliff: detach into air to avalanche naturally under gravity
                    if (spawnParticle(nx + 0.5, y + 1.5, d * (0.6 + Math.random() * 0.7), 0.7, SAND, 0, 0)) {
                        grid[i] = EMPTY; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
                        stepped[i] = tick;
                        markDirty(i); wake(i);
                        return;
                    }
                }
                moveCell(i, dest);
                queue(dest); wake(i);
                return;
            }
            if (grid[dest] === WATER && side !== SAND && side !== WET) {
                if (!wet) {
                    counts[WATER]--;
                    moveCell(i, dest);
                    becomeWet(dest, 1);
                    queue(dest); wake(i); wake(dest);
                    return;
                }
                swapCells(i, dest);
                velX[i] = 0;
                queue(dest); queue(i); wake(i); wake(dest);
                return;
            }
        }
    }

    // 3. Dry sand dune-crest rounding: exposed top grains with less nearby sand require a shallower slope.
    if (!wet && below >= 0 && (y === 0 || grid[i - W] === EMPTY)) {
        let sL = 99, sR = 99;
        for (let k = 1; k <= MAX_DUNE_RUN; k++) {
            const lx = x - k;
            if (lx < 0 || grid[i - k] !== EMPTY) break;
            if (grid[below - k] === EMPTY) { sL = k; break; }
        }
        for (let k = 1; k <= MAX_DUNE_RUN; k++) {
            const rx = x + k;
            if (rx >= W || grid[i + k] !== EMPTY) break;
            if (grid[below + k] === EMPTY) { sR = k; break; }
        }
        const minS = sL < sR ? sL : sR;
        if (minS >= 2 && minS <= MAX_DUNE_RUN) {
            const allowed = duneMaxRun(x, y);
            if (minS <= allowed) {
                // Always move toward the strictly closer drop (prevents left-right oscillation)
                const dir = sL < sR ? -1 : sR < sL ? 1 : (Math.random() < 0.5 ? -1 : 1);
                const dest = i + dir;
                moveCell(i, dest);
                queue(dest); wake(i);
                return;
            }
        }
    }

    // 4. Percolate excess absorbed water into nearby sand (strictly capped at MAX_SOAK_DIST = 30px).
    if (wet && dryTimer[i] > DRY_TICKS) {
        const curDist = wetDist[i];
        if (curDist < MAX_SOAK_DIST) {
            const nextDist = curDist + 1;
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
                becomeWet(dry, nextDist);
                wake(i); wake(dry);
                return;
            }

            // Pass excess water down (or sideways strictly outward by wetDist) to unsaturated wet sand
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
                queue(pass); wake(i);
                return;
            }
        }
        // Otherwise stay saturated (dryTimer = DRY_TICKS + 1) so water pools above once 30px zone is full
    }

    // 5. Exposed wet sand dries out over time (unless directly touching water).
    if (wet && y > 0 && grid[i - W] === EMPTY) {
        const touchingWater =
            (x > 0 && grid[i - 1] === WATER) ||
            (x + 1 < W && grid[i + 1] === WATER) ||
            (below >= 0 && grid[below] === WATER);
        if (!touchingWater) {
            if (dryTimer[i] > DRY_TICKS) {
                // Saturated damp sand away from water evaporates slowly before drying
                if (Math.random() < 0.015) dryTimer[i]--;
                queue(i);
            } else if (--dryTimer[i] <= 0) {
                grid[i] = SAND; wetDist[i] = 0;
                counts[WET]--; counts[SAND]++;
                markDirty(i); wake(i);
            } else {
                queue(i);
            }
        }
    }
}

function absorbWater(i, target, isDry) {
    if (isDry) {
        becomeWet(target, 1);
    } else {
        wetDist[target] = 0; // Directly touching water resets soak distance to 0
        dryTimer[target] = DRY_TICKS + 1;
        queue(target);
    }
    grid[i] = EMPTY; velX[i] = 0; dryTimer[i] = 0; wetDist[i] = 0;
    counts[WATER]--;
    markDirty(i); wake(i); wake(target);
}

// Hydrostatic communicating-vessels probe:
// From a trapped surface water cell at (x, y), probe down through connected WATER,
// sideways under obstacles, and up to see if a strictly lower free surface (cy > y) exists.
function tryPressureEqualize(i, x, y) {
    const dir = velX[i] !== 0 ? (velX[i] > 0 ? 1 : -1) : (Math.random() < 0.5 ? -1 : 1);
    let cx = x, cy = y;

    // 1. Descend through connected water (up to 48px)
    const maxDown = 48;
    let dSteps = 0;
    while (dSteps < maxDown && cy + 1 < H && grid[(cy + 1) * W + cx] === WATER) {
        cy++; dSteps++;
        // Try turning sideways once deep enough (or periodically) to pass under barriers
        if (dSteps >= 3 && (dSteps % 4 === 0 || cy + 1 >= H || grid[(cy + 1) * W + cx] !== WATER)) {
            let sx = cx, sy = cy;
            // 2. Travel sideways through water (up to 96px)
            for (let s = 0; s < 96; s++) {
                const nx = sx + dir;
                if (nx < 0 || nx >= W) break;
                const nm = grid[sy * W + nx];
                if (nm === EMPTY) {
                    // Found empty space strictly below starting surface y!
                    if (sy > y) {
                        const dest = sy * W + nx;
                        moveCell(i, dest);
                        velX[dest] = dir * 6;
                        queue(dest); wake(i); wake(dest);
                        return true;
                    }
                    break;
                }
                if (nm !== WATER) break;
                sx = nx;

                // 3. Check if we can rise toward a lower surface on the other side
                if (sy > y + 1 && grid[(sy - 1) * W + sx] === EMPTY) {
                    const dest = (sy - 1) * W + sx;
                    moveCell(i, dest);
                    velX[dest] = dir * 4;
                    queue(dest); wake(i); wake(dest);
                    return true;
                }
                if (sy > y + 1 && grid[(sy - 1) * W + sx] === WATER && (s & 3) === 3) {
                    let uy = sy - 1;
                    while (uy > y + 1 && grid[uy * W + sx] === WATER) uy--;
                    if (uy > y && grid[uy * W + sx] === EMPTY) {
                        const dest = uy * W + sx;
                        moveCell(i, dest);
                        velX[dest] = dir * 4;
                        queue(dest); wake(i); wake(dest);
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

    // 1. Fall straight down (detach into ballistic particle when >= 2px of open air below).
    if (below >= 0 && grid[below] === EMPTY) {
        if (y + 2 < H && grid[below + W] === EMPTY && detachToAir(i, x, y, WATER)) {
            return;
        }
        moveCell(i, below);
        queue(below); wake(i);
        return;
    }

    // 2. Soak into touching dry sand.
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

    // 4. Flow diagonally downhill (accelerating horizontal momentum).
    if (below >= 0) {
        const pref = velX[i] > 0 ? 1 : velX[i] < 0 ? -1 : first;
        for (let t = 0; t < 2; t++) {
            const d = t ? -pref : pref, nx = x + d;
            if (nx < 0 || nx >= W) continue;
            const dest = below + d;
            if (grid[dest] === EMPTY && grid[i + d] === EMPTY) {
                moveCell(i, dest);
                velX[dest] = clampVelX(velX[dest] + d * 3);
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

    // 6. Fast fluid horizontal flow with momentum, wall bounce, and drop-seeking.
    const onWater = below >= 0 && grid[below] === WATER;
    const scanDist = 14;
    let openL = 0, dropL = 99;
    while (openL < scanDist && x - openL > 0 && grid[i - openL - 1] === EMPTY) {
        openL++;
        if (below >= 0 && dropL === 99 && grid[below - openL] === EMPTY) { dropL = openL; break; }
    }
    let openR = 0, dropR = 99;
    while (openR < scanDist && x + openR + 1 < W && grid[i + openR + 1] === EMPTY) {
        openR++;
        if (below >= 0 && dropR === 99 && grid[below + openR] === EMPTY) { dropR = openR; break; }
    }

    let vx = velX[i];

    if (openL > 0 || openR > 0) {
        let dir = 0;
        let speed = Math.abs(vx);

        // Strongly seek nearby drops
        if (dropL < dropR) { dir = -1; speed = Math.max(speed, Math.min(12, dropL + 3)); }
        else if (dropR < dropL) { dir = 1; speed = Math.max(speed, Math.min(12, dropR + 3)); }
        else if (vx !== 0) {
            dir = vx > 0 ? 1 : -1;
            const avail = dir < 0 ? openL : openR;
            if (avail === 0) {
                // Hit a wall: reflect momentum with fluid damping (sloshing)
                const otherAvail = dir < 0 ? openR : openL;
                if (otherAvail > 0 && speed >= 2) {
                    dir = -dir;
                    speed = (speed * 0.65) | 0;
                } else {
                    dir = 0;
                }
            }
        } else if (onWater) {
            // Elevated water over a pool always spreads outward fast to level out
            dir = openL > openR ? -1 : openR > openL ? 1 : first;
            speed = 8;
        } else if (y > 0 && grid[i - W] === WATER) {
            // Water pushed from above spreads out over solid ground
            dir = openL > openR ? -1 : openR > openL ? 1 : first;
            speed = 7;
        }

        if (dir !== 0 && speed > 0) {
            const avail = dir < 0 ? openL : openR;
            const maxStep = Math.min(avail, Math.max(1, speed));
            if (maxStep > 0) {
                let dest = i;
                for (let s = 1; s <= maxStep; s++) {
                    dest = i + dir * s;
                    if (below >= 0 && grid[dest + W] === EMPTY) break;
                }
                moveCell(i, dest);
                // Less friction gliding over water than sliding across solid ground
                let nextSpd = onWater ? Math.max(4, speed) : Math.max(0, speed - 1);
                velX[dest] = clampVelX(dir * nextSpd);
                queue(dest); wake(i);
                return;
            }
        }
        velX[i] = 0;
    } else if (vx !== 0) {
        // Blocked on both sides -> dampen momentum
        velX[i] = 0;
    }

    // 7. Incompressible row-level pressure push + communicating-vessels equalization.
    // Eliminates slow plateau erosion so pools level out rapidly like real fluid!
    const isSurface = y === 0 || grid[i - W] === EMPTY;
    if (isSurface && onWater) {
        const pushDir = vx > 0 ? 1 : vx < 0 ? -1 : first;
        for (let t = 0; t < 2; t++) {
            const d = t ? -pushDir : pushDir;
            const maxPush = 96;
            for (let s = 1; s <= maxPush; s++) {
                const nx = x + d * s;
                if (nx < 0 || nx >= W) break;
                const ni = i + d * s;
                const m = grid[ni];
                if (m === EMPTY) {
                    // Equivalent to shifting the entire incompressible horizontal row by 1px
                    moveCell(i, ni);
                    velX[ni] = clampVelX(d * 8);
                    queue(ni); wake(i); wake(ni);
                    return;
                }
                if (m !== WATER) break; // Respect solid sand walls
            }
        }

        // Trapped between walls on this row -> check communicating vessels under obstacles
        if (tryPressureEqualize(i, x, y)) return;
    }
}

function clearGrid() {
    grid.fill(EMPTY); velX.fill(0); dryTimer.fill(0); wetDist.fill(0);
    queued.fill(0); stepped.fill(0);
    active.length = 0; upcoming.length = 0; paintQueue.length = 0;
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
    const savedPx = px.slice(0, oldPCount), savedPy = py.slice(0, oldPCount);
    const savedVx = pvx.slice(0, oldPCount), savedVy = pvy.slice(0, oldPCount);
    const savedG = pgrav.slice(0, oldPCount), savedM = pmat.slice(0, oldPCount);
    const savedD = pdry.slice(0, oldPCount), savedWD = pdist.slice(0, oldPCount);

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
    for (let k = 0; k < oldPCount; k++) {
        if (savedPx[k] < W && savedPy[k] < H) {
            const idx = pCount++;
            px[idx] = savedPx[k]; py[idx] = savedPy[k];
            pvx[idx] = savedVx[k]; pvy[idx] = savedVy[k];
            pgrav[idx] = savedG[k]; pmat[idx] = savedM[k];
            pdry[idx] = savedD[k]; pdist[idx] = savedWD[k];
            counts[savedM[k]]++;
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
        // Overlay airborne particles onto the render buffer (without modifying grid)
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
        self.postMessage({ type: 'stats', active: active.length + pCount, tps, counts: counts.slice() });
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
