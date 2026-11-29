struct Frame {
    viewProj: mat4x4f,
    cameraPos: vec3f,
    time: f32,
    sunDir: vec3f,
    fogDensity: f32,
    resolution: vec2f,
    _pad1: vec2f
};

@group(0) @binding(0) var<uniform> frame: Frame;

const SKY_HORIZON = vec3f(0.85, 0.90, 0.95);
const SKY_TOP = vec3f(0.30, 0.45, 0.70);

const EXPOSURE = 1.8;
const SUN_COLOR = vec3f(1.0, 0.93, 0.82) * 2.5;
const SKY_LIGHT = vec3f(0.12, 0.20, 0.45);
const GROUND_LIGHT = vec3f(0.22, 0.21, 0.20);

fn srgbToLinear(c: vec3f) -> vec3f {
    return pow(c, vec3f(2.2));
}

fn agxContrast(x: vec3f) -> vec3f {
    let x2 = x * x;
    let x4 = x2 * x2;
    return 15.5 * x4 * x2
        - 40.14 * x4 * x
        + 31.96 * x4
        - 6.868 * x2 * x
        + 0.4298 * x2
        + 0.1191 * x
        - 0.00232;
}

fn agxPunchy(v: vec3f) -> vec3f {
    let luma = dot(v, vec3f(0.2126, 0.7152, 0.0722));
    let graded = pow(max(v, vec3f(0.0)), vec3f(1.35));
    let gradedLuma = dot(graded, vec3f(0.2126, 0.7152, 0.0722));
    return gradedLuma + 1.4 * (graded - gradedLuma);
}

fn tonemap(linearColor: vec3f) -> vec3f {
    let inset = mat3x3f(
            0.842479062253094, 0.0423282422610123, 0.0423756549057051,
            0.0784335999999992, 0.878468636469772, 0.0784336,
            0.0792237451477643, 0.0791661274605434, 0.879142973793104,
        );

    let outset = mat3x3f(
            1.19687900512017, -0.0528968517574562, -0.0529716355144438,
            -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
            -0.0990297440797205, -0.0989611768448433, 1.15107367264116,
        );

    let minEv = -12.47393;
    let maxEv = 4.026069;

    var v = inset * (linearColor * EXPOSURE);
    v = clamp(log2(v), vec3f(minEv), vec3f(maxEv));
    v = (v - minEv) / (maxEv - minEv);
    v = agxContrast(v);
    v = agxPunchy(v);
    v = outset * v;
    return clamp(v, vec3f(0.0), vec3f(1.0));
}

fn hemisphereAmbient(n: vec3f) -> vec3f {
    let t = n.y * 0.5 + 0.5;
    return mix(GROUND_LIGHT, SKY_LIGHT, t);
}