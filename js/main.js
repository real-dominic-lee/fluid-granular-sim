// Main thread: read the mouse, ask the worker to paint, draw what it sends.
// Drawing uses WebGL (fast, on the graphics card) with a plain Canvas2D
// fallback for browsers without it.

// --- page elements -----------------------------------------------------------
const canvasEl = document.getElementById('simCanvas');
const statsBox = document.getElementById('stats');
const statsToggle = document.getElementById('stuffChk');
const brushInfo = document.getElementById('spawnInfo');
const sandBox = document.getElementById('sandChk');
const waterBox = document.getElementById('waterChk');
const sandSlider = document.getElementById('sandSizeSlider');
const waterSlider = document.getElementById('waterSizeSlider');

let canvas = canvasEl;   // may be swapped for the fallback (see initFallback)
let sandSize = 200;      // brush slider values, 0..200
let waterSize = 100;
let painting = false;    // mouse button held down?
let erasing = false;     // right button (or Alt) held?
let mouseX = 0, mouseY = 0;   // current pointer, in grid cells
let lastX = 0, lastY = 0;     // previous pointer position
let hasLast = false;
let incoming = null;     // latest rows from the worker, waiting to be drawn
let incomingY0 = 0, incomingRows = 0;
let worker = null;
let needDraw = true;
let activeCount = 0, ticksPerSecond = 0, cellCounts = [0, 0, 0, 0], updatedRows = 0;

// Sliders go 0..200; brush radius in cells is a tenth of that.
const brushRadius = value => Math.max(1, Math.round(value / 10));

// --- drawing with WebGL ------------------------------------------------------

let gl = null, program = null, texture = null, vertexArray = null;

function makeShader(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.error(gl.getShaderInfoLog(shader));
        return null;
    }
    return shader;
}

// The canvas holds one byte per cell (the material number).
// The shader turns those numbers into colours.
function makeTexture() {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, canvas.width, canvas.height, 0,
        gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(canvas.width * canvas.height));
    gl.uniform2f(gl.getUniformLocation(program, 'u_res'), canvas.width, canvas.height);
}

function initGL() {
    gl = canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        powerPreference: 'high-performance', desynchronized: true,
    });
    if (!gl) return false;

    const vertex = makeShader(gl.VERTEX_SHADER, `#version 300 es
        in vec2 a_pos; out vec2 v_uv;
        void main() {
            v_uv = a_pos * 0.5 + 0.5;
            v_uv.y = 1.0 - v_uv.y;
            gl_Position = vec4(a_pos, 0.0, 1.0);
        }`);
    const fragment = makeShader(gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        in vec2 v_uv;
        uniform highp usampler2D u_grid;
        uniform vec2 u_res;
        out vec4 c;
        float grain(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        void main() {
            uint id = texture(u_grid, v_uv).r;
            float g = 0.90 + 0.20 * grain(floor(v_uv * u_res)); // sandy speckle
            if (id == 1u) c = vec4(vec3(0.82, 0.70, 0.45) * g, 1.0);       // dry sand
            else if (id == 3u) c = vec4(vec3(0.55, 0.42, 0.26) * g, 1.0);  // wet sand
            else if (id == 2u) { // water: lighter at the surface
                uint above = texture(u_grid, v_uv - vec2(0.0, 1.0 / u_res.y)).r;
                c = above == 2u ? vec4(0.20, 0.55, 0.95, 1.0) : vec4(0.45, 0.75, 1.00, 1.0);
            } else c = vec4(1.0); // empty: white
        }`);
    if (!vertex || !fragment) return false;

    program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        console.error(gl.getProgramInfoLog(program));
        return false;
    }
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'u_grid'), 0);

    // One big triangle covering the screen.
    vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const pos = gl.getAttribLocation(program, 'a_pos');
    gl.enableVertexAttribArray(pos);
    gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);

    texture = gl.createTexture();
    makeTexture();
    return true;
}

// --- fallback drawing with plain Canvas2D (slower, still works) --------------

let ctx2d = null, offscreen = null, offscreenCtx = null, imageData = null, pixels = null;
const COLORS = [null, [209, 178, 115], [77, 166, 245], [140, 107, 64]]; // by material

function initFallback() {
    // A canvas that already has a WebGL context can never switch to 2D,
    // so replace it with a fresh canvas element.
    const fresh = document.createElement('canvas');
    fresh.width = canvas.width;
    fresh.height = canvas.height;
    fresh.title = canvas.title;
    canvas.replaceWith(fresh);
    canvas = fresh;

    ctx2d = canvas.getContext('2d');
    offscreen = document.createElement('canvas');
    offscreenCtx = offscreen.getContext('2d');
    sizeFallback();
}
function sizeFallback() {
    offscreen.width = canvas.width;
    offscreen.height = canvas.height;
    imageData = offscreenCtx.createImageData(canvas.width, canvas.height);
    pixels = new Uint8Array(canvas.width * canvas.height); // mirror of the grid
}
function drawFallback() {
    const data = imageData.data;
    for (let i = 0; i < pixels.length; i++) {
        const color = COLORS[pixels[i]];
        const o = i * 4;
        if (color) { data[o] = color[0]; data[o + 1] = color[1]; data[o + 2] = color[2]; }
        else { data[o] = data[o + 1] = data[o + 2] = 255; }
        data[o + 3] = 255;
    }
    offscreenCtx.putImageData(imageData, 0, 0);
    ctx2d.imageSmoothingEnabled = false;
    ctx2d.drawImage(offscreen, 0, 0);
}

// --- talking to the worker ----------------------------------------------------

// Ask the worker to paint between the last and current pointer
// positions, so fast strokes have no gaps. Material numbers:
// 1 = sand, 2 = water, 0 = erase.
function paint() {
    if (!worker) return;
    const stamps = [];
    if (hasLast) {
        const radius = erasing ? 6 : Math.max(brushRadius(sandSize), brushRadius(waterSize));
        const step = Math.max(1, Math.round(radius * 0.6));
        const count = Math.max(1, Math.ceil(Math.hypot(mouseX - lastX, mouseY - lastY) / step));
        for (let k = 0; k <= count; k++) {
            stamps.push({
                x: Math.round(lastX + (mouseX - lastX) * k / count),
                y: Math.round(lastY + (mouseY - lastY) * k / count),
            });
        }
    } else {
        stamps.push({ x: mouseX, y: mouseY });
    }
    lastX = mouseX; lastY = mouseY; hasLast = true;

    if (erasing) {
        worker.postMessage({ type: 'paint', stamps, radius: Math.max(6, brushRadius(Math.max(sandSize, waterSize))), mat: 0 });
    } else {
        if (sandBox.checked && sandSize > 0)
            worker.postMessage({ type: 'paint', stamps: stamps.slice(), radius: brushRadius(sandSize), mat: 1 });
        if (waterBox.checked && waterSize > 0)
            worker.postMessage({ type: 'paint', stamps: stamps.slice(), radius: brushRadius(waterSize), mat: 2 });
    }
}

function initWorker() {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = e => {
        const d = e.data;
        if (d.type === 'render') {
            incoming = d.buf; incomingY0 = d.y0; incomingRows = d.rows;
        } else if (d.type === 'stats') {
            activeCount = d.active; ticksPerSecond = d.tps; cellCounts = d.counts;
        } else if (d.type === 'error') {
            console.error('Worker error:', d.message, d.stack);
        }
    };
    worker.postMessage({ type: 'init', w: canvas.width, h: canvas.height });
}

// --- pointer and controls -----------------------------------------------------

// Convert a screen position to grid coordinates.
function toGrid(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    return [
        Math.floor((clientX - rect.left) * canvas.width / rect.width),
        Math.floor((clientY - rect.top) * canvas.height / rect.height),
    ];
}

function showBrushSizes() {
    brushInfo.textContent = `Brush sand ${sandSize} / water ${waterSize}`;
}

function setupEvents() {
    canvas.addEventListener('pointerdown', e => {
        painting = true;
        erasing = e.button === 2 || e.altKey; // right-drag or Alt-drag erases
        [mouseX, mouseY] = toGrid(e.clientX, e.clientY);
        hasLast = false;
        canvas.setPointerCapture(e.pointerId);
        e.preventDefault();
    });
    canvas.addEventListener('pointermove', e => {
        if (painting) [mouseX, mouseY] = toGrid(e.clientX, e.clientY);
    });
    const stopPainting = () => { painting = false; hasLast = false; };
    canvas.addEventListener('pointerup', stopPainting);
    canvas.addEventListener('pointercancel', stopPainting);
    window.addEventListener('blur', stopPainting);
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) needDraw = true; });

    document.getElementById('clearBtn').onclick = () => worker?.postMessage({ type: 'clear' });
    sandSlider.oninput = e => { sandSize = +e.target.value; showBrushSizes(); };
    waterSlider.oninput = e => { waterSize = +e.target.value; showBrushSizes(); };
    statsToggle.onchange = () => { statsBox.style.display = statsToggle.checked ? 'block' : 'none'; };

    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(applySize, 200); // wait until resizing stops
    });
}

// Match the canvas to the window size and tell the worker.
function applySize() {
    const w = Math.max(64, window.innerWidth);
    const h = Math.max(64, window.innerHeight);
    if (w === canvas.width && h === canvas.height) return;
    canvas.width = w;
    canvas.height = h;
    incoming = null; // rows in flight are for the old size
    if (gl) makeTexture(); else if (ctx2d) sizeFallback();
    worker?.postMessage({ type: 'resize', w, h });
    needDraw = true;
}

// --- drawing loop -------------------------------------------------------------

// Called by requestAnimationFrame every time the screen refreshes.
function frame() {
    framesCounted++;
    if (painting) paint();

    if (incoming) {
        updatedRows = incomingRows;
        // Ignore rows that no longer fit (the window was resized).
        if (incoming.byteLength === incomingRows * canvas.width) {
            const rows = new Uint8Array(incoming);
            if (gl) {
                try {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, incomingY0, canvas.width, incomingRows,
                        gl.RED_INTEGER, gl.UNSIGNED_BYTE, rows);
                } catch (err) { console.error('texture update failed', err); }
            } else if (pixels) {
                pixels.set(rows, incomingY0 * canvas.width);
            }
            needDraw = true;
        }
        incoming = null;
    }

    if (needDraw) {
        if (gl) {
            gl.useProgram(program);
            gl.bindVertexArray(vertexArray);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        } else if (ctx2d) {
            drawFallback();
        }
        needDraw = false;
    }
    requestAnimationFrame(frame);
}

// Every half second, refresh the stats box (if it is shown).
let framesCounted = 0, framesTimer = performance.now();
setInterval(() => {
    const now = performance.now();
    const fps = Math.round(framesCounted * 1000 / Math.max(1, now - framesTimer));
    framesCounted = 0;
    framesTimer = now;
    if (!statsToggle.checked) return;
    const total = cellCounts[1] + cellCounts[2] + cellCounts[3];
    statsBox.innerText =
`FPS: ${fps}
TPS: ${ticksPerSecond}
Active cells: ${activeCount}
Updated rows: ${updatedRows}
Renderer: ${gl ? 'GPU' : 'Canvas 2D'}
Sand: ${cellCounts[1]}
Water: ${cellCounts[2]}
Wet sand: ${cellCounts[3]}
Total: ${total}
Empty: ${canvas.width * canvas.height - total}
${brushInfo.textContent}
Grid: ${canvas.width}x${canvas.height}`;
}, 500);

// --- start --------------------------------------------------------------------

function init() {
    canvas.width = Math.max(64, window.innerWidth);
    canvas.height = Math.max(64, window.innerHeight);
    let ok = false;
    try { ok = initGL(); } catch (e) { console.error(e); }
    if (!ok) { gl = null; initFallback(); }
    setupEvents();
    showBrushSizes();
    initWorker();
    requestAnimationFrame(frame);
}
init();
