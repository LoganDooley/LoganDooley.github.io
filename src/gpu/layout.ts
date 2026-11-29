export const LAYOUT = {
    seed: { x: 0, y: 0},
};

export function packLayout(shiftX = 0, shiftZ = 0): Float32Array {
    const { seed } = LAYOUT;
    return new Float32Array([
        seed.x, seed.y, shiftX, shiftZ
    ]);
}