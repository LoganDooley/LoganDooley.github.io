export const LAYOUT = {
    seed: { x: 992.422, y: 272.081 },
};

export function packLayout(shiftX = 0, shiftZ = 0): Float32Array {
    const { seed } = LAYOUT;
    return new Float32Array([
        seed.x, seed.y, shiftX, shiftZ
    ]);
}