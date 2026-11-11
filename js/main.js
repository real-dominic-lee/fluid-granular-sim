const canvas = document.getElementById('simCanvas');
const statsEl = document.getElementById('stats');
const statsToggle = document.getElementById('stuffChk');
const sandToggle = document.getElementById('sandChk');
const waterToggle = document.getElementById('waterChk');
const sandSizeSlider = document.getElementById('sandSizeSlider');
const waterSizeSlider = document.getElementById('waterSizeSlider');
const spawnInfoEl = document.getElementById('spawnInfo');
const clearBtn = document.getElementById('clearBtn');

const FULLSCREEN_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
    v_uv = a_pos * 0.5 + 0.5;
    v_uv.y = 1.0 - v_uv.y;
    gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const GRID_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform highp usampler2D u_grid;
out vec4 c;

void main() {
    uint id = texture(u_grid, v_uv).r;
    if (id == 1u) { c = vec4(0.76, 0.69, 0.5, 1.0); return; }   // sand
    if (id == 3u) { c = vec4(0.55, 0.42, 0.25, 1.0); return; }   // wet sand
    if (id == 2u) { c = vec4(0.35, 0.7, 1.0, 1.0); return; }      // water
    c = vec4(0.05, 0.05, 0.05, 1.0);                              // empty
}`;

// Paints water over the base pass in 4x4 blocks so water reads as chunkier
// than 1px sand without duplicating sim cells.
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
    for (int dy = 0; dy < u_scale; dy++) {
        for (int dx = 0; dx < u_scale; dx++) {
            uint id = texture(u_grid, (vec2(base) + vec2(dx, dy) + 0.5) * u_texel).r;
            if (id == 2u) hit = true;
        }
    }
    c = hit ? vec4(0.35, 0.7, 1.0, 1.0) : vec4(0.0);
}`;

let gl = null;
let gridProg = null, waterProg = null;
let gridTex = null, pbo = null;
let quadVao = null;
let worker = null;

let sandSize = 100, waterSize = 100;
let mouseDown = false, lastX = 0, lastY = 0;
let activeCount = 0, currentTps = 0;
let counts = [0, 0, 0, 0];
let fpsLast = performance.now(), fpsFrames = 0;
let pendingFrame = null, pendingView = null, pendingY0 = 0, pendingRows = 0, uploadedRows = 0;
let canvasRect = null, frameTimeEMA = 0, lastFrameTime = 0, needDraw = true;

function compileShader(type, source, label) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.error(`${label} shader error:`, gl.getShaderInfoLog(shader));
        return null;
    }
    return shader;
}

function linkProgram(vsSource, fsSource, label) {
    const vs = compileShader(gl.VERTEX_SHADER, vsSource, `${label} VS`);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSource, `${label} FS`);
    if (!vs || !fs) return null;
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        console.error(`${label} link error:`, gl.getProgramInfoLog(program));
        return null;
    }
    return program;
}

function createGridTexture() {
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, canvas.width, canvas.height, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE,
        new Uint8Array(canvas.width * canvas.height));
    return tex;
}

function initGL() {
    gl = canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        powerPreference: 'high-performance', desynchronized: true,
    });
    if (!gl) {
        console.error('WebGL2 not available');
        return false;
    }

    gridProg = linkProgram(FULLSCREEN_VS, GRID_FS, 'Grid');
    if (!gridProg) return false;
    gl.useProgram(gridProg);

    // One oversized triangle covering the screen.
    quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(gridProg, 'a_pos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    gridTex = createGridTexture();
    gl.uniform1i(gl.getUniformLocation(gridProg, 'u_grid'), 0);

    waterProg = linkProgram(FULLSCREEN_VS, WATER_OVERLAY_FS, 'Water overlay');
    if (!waterProg) return false;
    gl.useProgram(waterProg);
    gl.uniform1i(gl.getUniformLocation(waterProg, 'u_grid'), 0);
    gl.uniform2f(gl.getUniformLocation(waterProg, 'u_texel'), 1.0 / canvas.width, 1.0 / canvas.height);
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
        const data = e.data;
        if (data.type === 'render') {
            pendingFrame = data.buf;
            pendingView = new Uint8Array(data.buf);
            pendingY0 = data.y0;
            pendingRows = data.rows;
        } else if (data.type === 'stats') {
            activeCount = data.aC;
            currentTps = data.tps;
            counts = data.counts;
        } else if (data.type === 'error') {
            console.error('Worker error:', data.message, data.stack);
        }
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
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, pendingY0, canvas.width, pendingRows,
            gl.RED_INTEGER, gl.UNSIGNED_BYTE, 0);
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
        uploadedRows = pendingRows;
        needDraw = true;
        pendingFrame = null;
        pendingView = null;
    }

    if (needDraw) {
        gl.useProgram(gridProg);
        gl.bindVertexArray(quadVao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.useProgram(waterProg);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);

        needDraw = false;
    }

    fpsFrames++;
    if (lastFrameTime) {
        const dt = now - lastFrameTime;
        frameTimeEMA = frameTimeEMA ? frameTimeEMA * 0.9 + dt * 0.1 : dt;
    }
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
    if (items.length > 0) worker.postMessage({ type: 'paint', x, y, items });
}

function updateSpawnInfo() {
    spawnInfoEl.textContent = `Spawn: ${sandSize * 50} sand / ${waterSize * 50} water`;
}

function setupEvents() {
    canvas.addEventListener('pointerdown', e => {
        mouseDown = true;
        canvas.setPointerCapture(e.pointerId);
        lastX = e.clientX;
        lastY = e.clientY;
    });
    canvas.addEventListener('pointermove', e => {
        if (!mouseDown) return;
        lastX = e.clientX;
        lastY = e.clientY;
    });
    const stopPainting = () => { mouseDown = false; };
    canvas.addEventListener('pointerup', stopPainting);
    canvas.addEventListener('pointercancel', stopPainting);
    window.addEventListener('blur', stopPainting);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) needDraw = true; });

    clearBtn.addEventListener('click', () => {
        if (worker) worker.postMessage({ type: 'clear' });
        needDraw = true;
    });
    sandSizeSlider.addEventListener('input', e => { sandSize = +e.target.value; updateSpawnInfo(); });
    waterSizeSlider.addEventListener('input', e => { waterSize = +e.target.value; updateSpawnInfo(); });
    sandToggle.addEventListener('change', updateSpawnInfo);
    waterToggle.addEventListener('change', updateSpawnInfo);

    statsToggle.addEventListener('change', () => {
        statsEl.style.display = statsToggle.checked ? 'block' : 'none';
    });

    // Resizing recreates the simulation from scratch (simplest correct option).
    window.addEventListener('resize', () => window.location.reload());
}

setInterval(() => {
    if (!statsToggle.checked) return;
    const now = performance.now();
    const fps = (fpsFrames * 1000) / (now - fpsLast);
    fpsLast = now;
    fpsFrames = 0;

    const sand = counts[1] || 0;
    const water = counts[2] || 0;
    const wetSand = counts[3] || 0;
    const total = sand + water + wetSand;
    const totalCells = canvas.width * canvas.height;

    statsEl.textContent = `FPS: ${fps.toFixed(0)}
Frame: ${frameTimeEMA.toFixed(1)}ms
TPS: ${currentTps}
Active: ${activeCount}
Up: ${uploadedRows} rows
Renderer: GPU
Sand: ${sand}
Water: ${water}
Wet Sand: ${wetSand}
Total: ${total}
Empty: ${totalCells - total}
Spawn: ${sandSize * 50} sand / ${waterSize * 50} water
Grid: ${canvas.width}x${canvas.height}`;
}, 500);

function init() {
    canvas.width = Math.max(64, window.innerWidth);
    canvas.height = Math.max(64, window.innerHeight);
    setupEvents();
    updateSpawnInfo();
    canvasRect = canvas.getBoundingClientRect();
    window.addEventListener('resize', () => { canvasRect = canvas.getBoundingClientRect(); });

    if (!initGL()) {
        document.body.insertAdjacentHTML('beforeend',
            '<div style="position:absolute;top:50%;width:100%;text-align:center;font-family:monospace">WebGL2 is required to run this simulation.</div>');
        return;
    }
    initWorker();
    requestAnimationFrame(renderLoop);
}

init();
