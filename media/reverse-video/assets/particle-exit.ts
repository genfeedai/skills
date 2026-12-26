import { type HtmlInCanvasShader, makeHtmlInCanvasPresentation } from '@remotion/transitions';

const VERTEX = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// The outgoing shot breaks into grains that fly out from the centre. The edges
// go first and the subject in the middle goes last.
const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D u_prev;
uniform sampler2D u_next;
uniform float u_time;
uniform vec2 u_size;
in vec2 v_uv;
out vec4 outColor;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x),
             mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  // Remotion binds the outgoing shot to u_next and the incoming one to u_prev.
  float p = u_time * 1.5;
  vec4 color = texture(u_prev, v_uv);
  vec2 aspect = vec2(u_size.x / u_size.y, 1.0);
  vec2 dir = normalize((v_uv - 0.5) * aspect + 1e-5) / aspect;
  // Walk back towards the centre and look for a grain that has flown to here.
  for (int i = 23; i >= 0; i--) {
    float travel = float(i) / 23.0 * 0.22;
    vec2 source = v_uv - dir * travel;
    vec2 cell = floor(source * u_size / 2.5);
    float edge = length((source - 0.5) * aspect);
    float start = 0.62 - edge * 0.6 + noise(source * 9.0) * 0.28;
    float age = max(p - start, 0.0);
    float reach = age * (0.35 + hash(cell) * 1.1);
    bool isIntact = age <= 0.0 && i == 0;
    bool isGrain = age > 0.0 && abs(reach - travel) < 0.012 && hash(cell + 7.0) > age * 2.4;
    if (isIntact || isGrain) color = texture(u_next, source);
  }
  outColor = color;
}`;

const shader: HtmlInCanvasShader<Record<string, never>> = (canvas) => {
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true });
  if (!gl) throw new Error('WebGL2 is not available');
  const compile = (source: string, type: number) => {
    const item = gl.createShader(type);
    if (!item) throw new Error('Could not create the shader');
    gl.shaderSource(item, source);
    gl.compileShader(item);
    if (!gl.getShaderParameter(item, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(item) ?? 'Shader failed');
    return item;
  };
  const program = gl.createProgram();
  if (!program) throw new Error('Could not create the program');
  gl.attachShader(program, compile(VERTEX, gl.VERTEX_SHADER));
  gl.attachShader(program, compile(FRAGMENT, gl.FRAGMENT_SHADER));
  gl.linkProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'a_pos');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const textures = [gl.createTexture(), gl.createTexture()];
  return {
    clear: () => {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    cleanup: () => {
      gl.deleteProgram(program);
      gl.deleteBuffer(buffer);
      for (const texture of textures) gl.deleteTexture(texture);
    },
    draw: ({ prevImage, nextImage, width, height, time }) => {
      gl.viewport(0, 0, width, height);
      gl.useProgram(program);
      for (const [unit, image] of [prevImage, nextImage].entries()) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, textures[unit]);
        for (const [key, value] of [
          [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
          [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
          [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
          [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
        ])
          gl.texParameteri(gl.TEXTURE_2D, key, value);
        if (image) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      }
      gl.uniform1i(gl.getUniformLocation(program, 'u_prev'), 0);
      gl.uniform1i(gl.getUniformLocation(program, 'u_next'), 1);
      gl.uniform2f(gl.getUniformLocation(program, 'u_size'), width, height);
      gl.uniform1f(
        gl.getUniformLocation(program, 'u_time'),
        !prevImage ? 0 : !nextImage ? 1 : time
      );
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
};

export const particles = makeHtmlInCanvasPresentation(shader);
