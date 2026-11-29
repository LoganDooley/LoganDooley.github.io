const BOX = vec3f(40.0, 24.0, 40.0);
const FALL_SPEED = 0.6;
const WIND = vec2f(0.35, 0.12);
const FLAKE_SIZE = 0.05;
const SNOW_OPACITY = 0.85;

struct VsOut {
    @builtin(position) position: vec4f,
    @location(0) corner: vec2f,
    @location(1) dist: f32,
};

fn hash11(n: f32) -> f32 {
    return fract(sin(n) * 43758.5453);
}

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
    let id = f32(ii);
    let t = frame.time;

    let start = vec3f(hash11(id * 1.31 + 0.1), hash11(id * 2.17 + 0.2), hash11(id * 3.73 + 0.3)) * BOX;
    let speed = FALL_SPEED * (0.7 + 0.6 * hash11(id * 5.11));
    let sway = vec3f(sin(t * 1.3 + id), 0.0, cos(t * 1.1 + id * 1.7)) * 0.3;
    let p = start + vec3f(WIND.x * t, -speed * t, WIND.y * t) + sway;

    let origin = frame.cameraPos - BOX * 0.5;
    let local = p - origin;
    let world = origin + (local - floor(local / BOX) * BOX);

    var corners = array<vec2f, 6>(
        vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
        vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
    );
    let corner = corners[vi];

    let toCamera = normalize(frame.cameraPos - world);
    let r = cross(vec3f(0.0, 1.0, 0.0), toCamera);
    let right = select(vec3f(1.0, 0.0, 0.0), normalize(r), length(r) > 1e-4);
    let up = cross(toCamera, right);
    let position = world + (right * corner.x + up * corner.y) * FLAKE_SIZE;

    var out: VsOut;
    out.position = frame.viewProj * vec4f(position, 1.0);
    out.corner = corner;
    out.dist = length(world - frame.cameraPos);
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
    let circle = 1.0 - smoothstep(0.4, 1.0, length(in.corner));

    let nearFade = smoothstep(0.3, 1.5, in.dist);
    let farFade = 1.0 - smoothstep(BOX.y * 0.35, BOX.y * 0.5, in.dist);
    let alpha = circle * nearFade * farFade * SNOW_OPACITY;

    let light = SUN_COLOR * 0.6 + SKY_LIGHT * 2.0;
    let color = tonemap(srgbToLinear(vec3f(1.0)) * light);
    return vec4f(color, alpha);
}