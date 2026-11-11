const SPAWN_PER_UNIT = 5;

const canvas = document.getElementById('simCanvas');
const statsEl = document.getElementById('stats');
const statsToggle = document.getElementById('stuffChk');
const sandToggle = document.getElementById('sandChk');
const waterToggle = document.getElementById('waterChk');
const sandSlider = document.getElementById('sandSizeSlider');
const waterSlider = document.getElementById('waterSizeSlider');
const spawnInfoEl = document.getElementById('spawnInfo');
const clearBtn = document.getElementById('clearBtn');

const FULLSCREEN_VS = `#version 300 es
in vec2 a_pos; out vec2 v_uv;
void main() { v_uv = vec2(a_pos.x, -a_pos.y) * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

const GRID_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform highp usampler2D u_grid;
out vec4 c;
void main() {
    uint id = texture(u_grid, v_uv).r;
    if (id == 1u) { c = vec4(0.76, 0.69, 0.5, 1.0); return; }
    if (id == 3u) { c = vec4(0.55, 0.42, 0.25, 1.0); return; }
    if (id == 2u) { c = vec4(0.35, 0.7, 1.0, 1.0); return; }
    c = vec4(0.05, 0.05, 0.05, 1.0);
}`;

// Paints water in 4x4 blocks so it reads chunkier than 1px sand.
const WATER_OVERLAY_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform highp usampler2D u_grid;
uniform vec2 u_texel;
uniform int u_scale;
out vec4 c;
void main() {
    ivec2 px = ivec2(v_uv * vec2(textureSize(u_grid, 0)));
    ivec2 base = (px / u_scale) * u_scale;
    bool hit = false;
    for (int dy = 0; dy < u_scale; dy++)
        for (int dx = 0; dx < u_scale; dx++)
            if (texture(u_grid, (vec2(base) + vec2(dx, dy) + 0.5) * u_texel).r == 2u) hit = true;
    c = hit ? vec4(0.35, 0.7, 1.0, 1.0) : vec4(0.0);
}`;

let gl, gridProg, waterProg, gridTex, pbo, quadVao, worker = null;
let sandSize = 100, waterSize = 100;
let mouseDown = false, lastX = 0, lastY = 0;
let activeCount = 0, currentTps = 0, counts = [0, 0, 0, 0];
let fpsLast = performance.now(), fpsFrames = 0;
let pendingFrame = null, pendingView = null, pendingY0 = 0, pendingRows = 0, uploadedRows = 0;
let canvasRect = null, frameTimeEMA = 0, lastFrameTime = 0, needDraw = true;

function linkProgram(vsSrc, fsSrc, label) {
    const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { console.error(label, gl.getShaderInfoLog(s)); return null; }
        return s;
    };
    const vs = compile(gl.VERTEX_SHADER, vsSrc), fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { console.error(label, gl.getProgramInfoLog(prog)); return null; }
    return prog;
}

function initGL() {
    gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: true });
    if (!gl) { console.error('WebGL2 not available'); return false; }

    gridProg = linkProgram(FULLSCREEN_VS, GRID_FS, 'grid');
    if (!gridProg) return false;
    gl.useProgram(gridProg);

    quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(gridProg, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    gridTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gridTex);
    for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]])
        gl.texParameteri(gl.TEXTURE_2D, p, v);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, canvas.width, canvas.height, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(canvas.width * canvas.height));
    gl.uniform1i(gl.getUniformLocation(gridProg, 'u_grid'), 0);

    waterProg = linkProgram(FULLSCREEN_VS, WATER_OVERLAY_FS, 'water overlay');
    if (!waterProg) return false;
    gl.useProgram(waterProg);
    gl.uniform1i(gl.getUniformLocation(waterProg, 'u_grid'), 0);
    gl.uniform2f(gl.getUniformLocation(waterProg, 'u_texel'), 1 / canvas.width, 1 / canvas.height);
    gl.uniform1i(gl.getUniformLocation(waterProg, 'u_scale'), 4);

    pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, canvas.width * canvas.height, gl.STREAM_DRAW);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    return true;
}

function initWorker() {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = e => {
        const d = e.data;
        if (d.type === 'render') { pendingFrame = d.buf; pendingView = new Uint8Array(d.buf); pendingY0 = d.y0; pendingRows = d.rows; }
        else if (d.type === 'stats') { activeCount = d.aC; currentTps = d.tps; counts = d.counts; }
        else if (d.type === 'error') console.error('Worker error:', d.message, d.stack);
    };
    worker.postMessage({ type: 'init', w: canvas.width, h: canvas.height });
}

function renderLoop(now) {
    if (mouseDown) paintAt(lastX, lastY);

    if (pendingFrame) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, gridTex);
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pbo);
        gl.bufferSubData(gl.PIXEL_UNPACK_BUFFER, 0, pendingView);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, pendingY0, canvas.width, pendingRows, gl.RED_INTEGER, gl.UNSIGNED_BYTE, 0);
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
        uploadedRows = pendingRows;
        needDraw = true;
        pendingFrame = null; pendingView = null;
    }

    if (needDraw) {
        gl.bindVertexArray(quadVao);
        gl.useProgram(gridProg);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.useProgram(waterProg);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);
        needDraw = false;
    }

    fpsFrames++;
    if (lastFrameTime) { const dt = now - lastFrameTime; frameTimeEMA = frameTimeEMA ? frameTimeEMA * 0.9 + dt * 0.1 : dt; }
    lastFrameTime = now;
    requestAnimationFrame(renderLoop);
}

function paintAt(clientX, clientY) {
    if (!worker || !canvasRect) return;
    const x = Math.floor((clientX - canvasRect.left) * (canvas.width / canvasRect.width));
    const y = Math.floor((clientY - canvasRect.top) * (canvas.height / canvasRect.height));
    const items = [];
    if (sandToggle.checked) items.push({ mat: 1, size: sandSize });
    if (waterToggle.checked) items.push({ mat: 2, size: waterSize });
    if (items.length) worker.postMessage({ type: 'paint', x, y, items });
}

const updateSpawnInfo = () => { spawnInfoEl.textContent = `Spawn: ${sandSize * SPAWN_PER_UNIT} sand / ${waterSize * SPAWN_PER_UNIT} water`; };

function setupEvents() {
    canvas.addEventListener('pointerdown', e => { mouseDown = true; canvas.setPointerCapture(e.pointerId); lastX = e.clientX; lastY = e.clientY; });
    canvas.addEventListener('pointermove', e => { if (mouseDown) { lastX = e.clientX; lastY = e.clientY; } });
    const stop = () => { mouseDown = false; };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) needDraw = true; });

    clearBtn.addEventListener('click', () => { if (worker) worker.postMessage({ type: 'clear' }); });
    sandSlider.addEventListener('input', e => { sandSize = +e.target.value; updateSpawnInfo(); });
    waterSlider.addEventListener('input', e => { waterSize = +e.target.value; updateSpawnInfo(); });
    statsToggle.addEventListener('change', () => { statsEl.style.display = statsToggle.checked ? 'block' : 'none'; });

    // Resizing recreates the simulation from scratch (simplest correct option).
    window.addEventListener('resize', () => window.location.reload());
}

setInterval(() => {
    if (!statsToggle.checked) return;
    const now = performance.now();
    const fps = fpsFrames * 1000 / (now - fpsLast);
    fpsLast = now; fpsFrames = 0;
    const sand = counts[1] || 0, water = counts[2] || 0, wet = counts[3] || 0, total = sand + water + wet;
    const totalCells = canvas.width * canvas.height;
    statsEl.textContent = `FPS: ${fps.toFixed(0)}
Frame: ${frameTimeEMA.toFixed(1)}ms
TPS: ${currentTps}
Active: ${activeCount}
Up: ${uploadedRows} rows
Renderer: GPU
Sand: ${sand}
Water: ${water}
Wet Sand: ${wet}
Total: ${total}
Empty: ${totalCells - total}
Spawn: ${sandSize * SPAWN_PER_UNIT} sand / ${waterSize * SPAWN_PER_UNIT} water
Grid: ${canvas.width}x${canvas.height}`;
}, 500);

function init() {
    canvas.width = Math.max(64, window.innerWidth);
    canvas.height = Math.max(64, window.innerHeight);
    setupEvents();
    updateSpawnInfo();
    canvasRect = canvas.getBoundingClientRect();

    if (!initGL()) {
        document.body.insertAdjacentHTML('beforeend', '<div style="position:absolute;top:50%;width:100%;text-align:center;font-family:monospace">WebGL2 is required to run this simulation.</div>');
        return;
    }
    initWorker();
    requestAnimationFrame(renderLoop);
}

init();
