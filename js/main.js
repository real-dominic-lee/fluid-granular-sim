// Main thread: input, worker messaging, and WebGL2 (with Canvas2D fallback) rendering.
const $ = id => document.getElementById(id);
const statsBox = $('stats'), statsToggle = $('stuffChk'), brushInfo = $('spawnInfo');
const sandBox = $('sandChk'), waterBox = $('waterChk');
const sandSlider = $('sandSizeSlider'), waterSlider = $('waterSizeSlider');

let canvas = $('simCanvas');
let sandSize = +sandSlider.value, waterSize = +waterSlider.value;
let painting = false, erasing = false, hasLast = false;
let mouseX = 0, mouseY = 0, lastX = 0, lastY = 0;
let worker = null, incoming = null, needDraw = true;
let activeCount = 0, ticksPerSecond = 0, cellCounts = [0, 0, 0, 0], updatedRows = 0;

const brushRadius = v => Math.max(1, Math.round(v / 10));

// --- WebGL2 renderer ---------------------------------------------------------
let gl = null, program = null, texture = null, vao = null, uRes = null;

function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.error(gl.getShaderInfoLog(s));
        return null;
    }
    return s;
}

function resizeGL() {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, canvas.width, canvas.height, 0,
        gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array(canvas.width * canvas.height));
    gl.uniform2i(uRes, canvas.width, canvas.height);
}

function initGL() {
    gl = canvas.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false,
        powerPreference: 'high-performance', desynchronized: true,
    });
    if (!gl) return false;

    const vs = compile(gl.VERTEX_SHADER, `#version 300 es
        void main() {
            gl_Position = vec4(float((gl_VertexID & 1) * 4 - 1), float((gl_VertexID & 2) * 2 - 1), 0.0, 1.0);
        }`);
    const fs = compile(gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float;
        uniform highp usampler2D u_grid;
        uniform ivec2 u_res;
        out vec4 c;
        void main() {
            ivec2 p = ivec2(gl_FragCoord.x, float(u_res.y) - gl_FragCoord.y);
            uint id = texelFetch(u_grid, p, 0).r;
            if (id == 0u) { c = vec4(1.0); return; }
            if (id == 2u) {
                uint above = p.y > 0 ? texelFetch(u_grid, p - ivec2(0, 1), 0).r : 0u;
                c = above == 2u ? vec4(0.20, 0.55, 0.95, 1.0) : vec4(0.45, 0.75, 1.00, 1.0);
                return;
            }
            uint h = uint(p.x) * 374761393u + uint(p.y) * 668265263u;
            h = (h ^ (h >> 13u)) * 1274126177u;
            float g = 0.90 + 0.20 * float((h ^ (h >> 16u)) & 255u) / 255.0;
            c = vec4((id == 1u ? vec3(0.82, 0.70, 0.45) : vec3(0.55, 0.42, 0.26)) * g, 1.0);
        }`);
    if (!vs || !fs) return false;

    program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        console.error(gl.getProgramInfoLog(program));
        return false;
    }
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'u_grid'), 0);
    uRes = gl.getUniformLocation(program, 'u_res');
    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    texture = gl.createTexture();
    resizeGL();
    return true;
}

// --- Canvas2D fallback -------------------------------------------------------
const COLORS32 = new Uint32Array([0xFFFFFFFF, 0xFF73B2D1, 0xFFF5A64D, 0xFF406B8C]);
let ctx2d = null, imageData = null, img32 = null;

function initFallback() {
    const fresh = document.createElement('canvas');
    fresh.id = canvas.id; fresh.width = canvas.width; fresh.height = canvas.height; fresh.title = canvas.title;
    canvas.replaceWith(fresh);
    canvas = fresh;
    ctx2d = canvas.getContext('2d', { alpha: false });
    sizeFallback();
}

function sizeFallback() {
    imageData = ctx2d.createImageData(canvas.width, canvas.height);
    img32 = new Uint32Array(imageData.data.buffer);
    img32.fill(0xFFFFFFFF);
    ctx2d.putImageData(imageData, 0, 0);
}

// --- Worker messaging --------------------------------------------------------
function paint() {
    if (!worker) return;
    const x0 = hasLast ? lastX : mouseX, y0 = hasLast ? lastY : mouseY;
    lastX = mouseX; lastY = mouseY; hasLast = true;
    if (erasing) {
        worker.postMessage({ type: 'paint', x0, y0, x1: mouseX, y1: mouseY, r: Math.max(6, brushRadius(Math.max(sandSize, waterSize))), mat: 0 });
        return;
    }
    const doSand = sandBox.checked && sandSize > 0;
    const doWater = waterBox.checked && waterSize > 0;
    if (doSand) worker.postMessage({ type: 'paint', x0, y0, x1: mouseX, y1: mouseY, r: brushRadius(sandSize), mat: 1, density: doWater ? 0.5 : 0.88 });
    if (doWater) worker.postMessage({ type: 'paint', x0, y0, x1: mouseX, y1: mouseY, r: brushRadius(waterSize), mat: 2, density: 0.88 });
}

function initWorker() {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data: d }) => {
        if (d.type === 'render') incoming = d;
        else if (d.type === 'stats') { activeCount = d.active; ticksPerSecond = d.tps; cellCounts = d.counts; }
    };
    worker.onerror = e => console.error('Worker error:', e.message);
    worker.postMessage({ type: 'init', w: canvas.width, h: canvas.height });
}

// --- Input & resize ----------------------------------------------------------
function toGrid(clientX, clientY) {
    const r = canvas.getBoundingClientRect();
    return [
        Math.floor((clientX - r.left) * canvas.width / r.width),
        Math.floor((clientY - r.top) * canvas.height / r.height),
    ];
}

const showBrushSizes = () => { brushInfo.textContent = `Brush sand ${sandSize} / water ${waterSize}`; };

function applySize() {
    const w = Math.max(64, window.innerWidth), h = Math.max(64, window.innerHeight);
    if (w === canvas.width && h === canvas.height) return;
    canvas.width = w; canvas.height = h;
    incoming = null;
    if (gl) resizeGL(); else if (ctx2d) sizeFallback();
    worker?.postMessage({ type: 'resize', w, h });
    needDraw = true;
}

function setupEvents() {
    canvas.addEventListener('pointerdown', e => {
        painting = true;
        erasing = e.button === 2 || e.altKey;
        [mouseX, mouseY] = toGrid(e.clientX, e.clientY);
        hasLast = false;
        canvas.setPointerCapture(e.pointerId);
        paint();
        e.preventDefault();
    });
    canvas.addEventListener('pointermove', e => { if (painting) [mouseX, mouseY] = toGrid(e.clientX, e.clientY); });
    const stop = () => { painting = false; hasLast = false; };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('webglcontextlost', e => e.preventDefault());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) needDraw = true; });

    $('clearBtn').onclick = () => worker?.postMessage({ type: 'clear' });
    sandSlider.oninput = e => { sandSize = +e.target.value; showBrushSizes(); };
    waterSlider.oninput = e => { waterSize = +e.target.value; showBrushSizes(); };
    statsToggle.onchange = () => { statsBox.style.display = statsToggle.checked ? 'block' : 'none'; };

    let timer = null;
    window.addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(applySize, 200); });
}

// --- Render loop & stats -----------------------------------------------------
let framesCounted = 0, framesTimer = performance.now();

function frame() {
    framesCounted++;
    if (painting) paint();

    if (incoming) {
        const { buf, w, h, y0, rows } = incoming;
        incoming = null;
        if (w === canvas.width && h === canvas.height) {
            updatedRows = rows;
            const view = new Uint8Array(buf, 0, rows * w);
            if (gl) {
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y0, w, rows, gl.RED_INTEGER, gl.UNSIGNED_BYTE, view);
                needDraw = true;
            } else if (img32) {
                const off = y0 * w;
                for (let i = 0; i < view.length; i++) img32[off + i] = COLORS32[view[i]];
                ctx2d.putImageData(imageData, 0, 0, 0, y0, w, rows);
                needDraw = false;
            }
            worker.postMessage({ type: 'ack', buf }, [buf]);
        }
    }

    if (needDraw) {
        if (gl) gl.drawArrays(gl.TRIANGLES, 0, 3);
        else if (ctx2d) ctx2d.putImageData(imageData, 0, 0);
        needDraw = false;
    }
    requestAnimationFrame(frame);
}

setInterval(() => {
    const now = performance.now();
    const fps = Math.round(framesCounted * 1000 / Math.max(1, now - framesTimer));
    framesCounted = 0; framesTimer = now;
    if (!statsToggle.checked) return;
    const total = cellCounts[1] + cellCounts[2] + cellCounts[3];
    statsBox.textContent =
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

// --- Init --------------------------------------------------------------------
canvas.width = Math.max(64, window.innerWidth);
canvas.height = Math.max(64, window.innerHeight);
let ok = false;
try { ok = initGL(); } catch (e) { console.error(e); }
if (!ok) { gl = null; initFallback(); }
setupEvents();
showBrushSizes();
initWorker();
requestAnimationFrame(frame);
