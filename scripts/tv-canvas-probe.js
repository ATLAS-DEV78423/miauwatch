// Inject with tv-bench.mjs while blocking the app assets (see tv-benchmarks.md).
// Chromium 69. All artwork is synthetic and uploaded before the timed runs.
const observer = new MutationObserver(() => {
  if (!document.head) return;
  observer.disconnect();
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "script-src 'none'";
  document.head.prepend(policy);
});
observer.observe(document, { subtree: true, childList: true });
window.addEventListener('load', function () {
  if (document.querySelector('main,canvas')) throw new Error('Home is already running');
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  document.body.innerHTML = '';
  document.body.style.margin = '0';
  document.body.appendChild(canvas);
  const gl = canvas.getContext('webgl', {
    alpha: false,
    antialias: false,
    preserveDrawingBuffer: true,
  });
  gl.viewport(0, 0, 1920, 1080);
  const program = gl.createProgram();
  function shader(type, source) {
    const part = gl.createShader(type);
    gl.shaderSource(part, source);
    gl.compileShader(part);
    if (!gl.getShaderParameter(part, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(part));
    gl.attachShader(program, part);
  }
  shader(
    gl.VERTEX_SHADER,
    `
    attribute vec2 point;
    uniform vec4 rect;
    varying vec2 uv;
    void main(){
      uv = point;
      vec2 p = (rect.xy + point * rect.zw) / vec2(960.,540.);
      gl_Position = vec4(p.x-1.,1.-p.y,0.,1.);
    }`
  );
  shader(
    gl.FRAGMENT_SHADER,
    `
    precision mediump float;
    uniform sampler2D image;
    uniform float opacity;
    varying vec2 uv;
    void main(){ gl_FragColor = vec4(texture2D(image,uv).rgb,opacity); }`
  );
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const rect = gl.getUniformLocation(program, 'rect');
  const opacity = gl.getUniformLocation(program, 'opacity');
  const point = gl.getAttribLocation(program, 'point');
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(point);
  gl.vertexAttribPointer(point, 2, gl.FLOAT, false, 0, 0);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  function bake(width, height, paint) {
    const source = document.createElement('canvas');
    source.width = width;
    source.height = height;
    paint(source.getContext('2d'));
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    const pixels = source.getContext('2d').getImageData(0, 0, width, height);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      width,
      height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array(pixels.data.buffer)
    );
    return function draw(x, y, alpha = 1) {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform4f(rect, x, y, width, height);
      gl.uniform1f(opacity, alpha);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
  }
  function cards(ctx, y) {
    for (let i = 0; i < 7; i++) {
      ctx.fillStyle = 'hsl(' + ((i % 6) * 48 + 155) + ',55%,35%)';
      ctx.fillRect(i * 320, y, 302, 170);
      ctx.fillStyle = 'white';
      ctx.font = 'bold 34px sans-serif';
      ctx.fillText('Film ' + (1 + (i % 6)), i * 320 + 22, y + 135);
    }
  }
  function backdrop(color) {
    return function (ctx) {
      const gradient = ctx.createLinearGradient(0, 0, 1800, 600);
      gradient.addColorStop(0, '#111427');
      gradient.addColorStop(1, color);
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, 1920, 600);
      ctx.fillStyle = 'white';
      ctx.font = 'bold 72px sans-serif';
      ctx.fillText('Home   /   Canvas test', 90, 290);
    };
  }
  const base = bake(1920, 1080, ctx => {
    backdrop('#457a98')(ctx);
    cards(ctx, 855);
  });
  const hero = bake(1920, 600, backdrop('#872857'));
  const row = bake(2240, 170, ctx => cards(ctx, 0));
  function sample() {
    const pixel = new Uint8Array(4);
    gl.readPixels(100, 350, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return Array.from(pixel);
  }
  let mode = 'idle';
  /** The pending frame: one chain at a time, cancelled on idle. */
  let frame = 0;
  function tick(t) {
    frame = 0;
    if (mode === 'idle') return;
    gl.disable(gl.BLEND);
    if (mode !== 'row') base(0, 0);
    if (mode === 'fade') {
      gl.enable(gl.BLEND);
      hero(0, 0, 0.5 - 0.5 * Math.cos((t * Math.PI) / 600));
    }
    row(-320 * ((t % 600) / 600), 635);
    frame = requestAnimationFrame(tick);
  }
  window.canvasTest = function (next) {
    if (next === 'row') {
      gl.disable(gl.BLEND);
      base(0, 0);
    }
    mode = next;
    if (mode === 'idle') {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    } else if (!frame) frame = requestAnimationFrame(tick);
    return [
      mode,
      canvas.width,
      canvas.height,
      gl.getError(),
      document.querySelectorAll('canvas').length,
    ];
  };
  base(0, 0);
  row(-320, 635);
  const a = sample();
  row(0, 635);
  const b = sample();
  window.canvasProof = [a, b, gl.getError(), Array.from(gl.getParameter(gl.VIEWPORT))];
  if (a.join() === b.join() || window.canvasProof[2]) {
    delete window.canvasTest;
    throw new Error('Canvas failed to draw distinct cards');
  }
});
