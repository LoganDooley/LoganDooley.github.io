import { mat4 } from "wgpu-matrix"
import { LAYOUT, packLayout } from "./layout"
import type { GpuContext} from "./device";
import { findBase, planTrails, trailSegments, liftSegments, type HeightGrid, type Trail, type Network } from "./trails";
import { OrbitCamera} from "./orbitCamera";
import { GpuTimer } from "./gpuTimer";

import commonSrc from "./shaders/common.wgsl?raw";
import skySrc from "./shaders/sky.wgsl?raw";
import terrainSrc from "./shaders/terrain.wgsl?raw";
import noiseSrc from "./shaders/noise.wgsl?raw";
import terrainBakeSrc from "./shaders/terrain_bake.wgsl?raw";
import treePlacementSrc from "./shaders/tree_placement.wgsl?raw";
import treesSrc from "./shaders/trees.wgsl?raw";
import pathGridSrc from "./shaders/path_grid.wgsl?raw";
import trailMaskSrc from "./shaders/trail_mask.wgsl?raw";
import treeCullSrc from "./shaders/tree_cull.wgsl?raw";
import treeImpostorsSrc from "./shaders/tree_impostors.wgsl?raw";
import snowSrc from "./shaders/snow.wgsl?raw";

const TERRAIN_GRID = 512;
const DEPTH_FORMAT: GPUTextureFormat = "depth24plus";
const TERRAIN_SIZE = 120;
const HEIGHTMAP_SIZE = 2048;

const TREE_CANDIDATES = 1024;
const MAX_TREES = TREE_CANDIDATES * TREE_CANDIDATES;
const TREE_VERTICES = 8 * 3;
const TREE_NEAR_DISTANCE = 15;
const TREE_DRAW_DISTANCE = 60;
const IMPOSTOR_VERTICES = 3;

const PATH_GRID = 256;

const TRAIL_MASK_SIZE = 1024;

const SNOW_FLAKES = 15000;

function frustumPlanes(m: Float32Array): Float32Array  {
    const row = (i: number) => [m[i], m[4 + i], m[8 + i], m[12 + i]];
    const r0 = row(0);
    const r1 = row(1);
    const r2 = row(2);
    const r3 = row(3);

    const planes = [
        r3.map((v, k) => v + r0[k]), // left
        r3.map((v, k) => v - r0[k]), // right
        r3.map((v, k) => v + r1[k]), // bottom
        r3.map((v, k) => v - r1[k]), // top
        r2,                          // near (z >= 0)
        r3.map((v, k) => v - r2[k]), // far  (z <= w)
    ];

    const out = new Float32Array(24);
    planes.forEach((p, i) => {
        const length = Math.hypot(p[0], p[1], p[2]);
        out.set(p.map((v) => v / length), i * 4);
    });
    return out;
}

export class Scene {
    private device: GPUDevice;
    private canvas: HTMLCanvasElement;
    private context: GPUCanvasContext;
    private format: GPUTextureFormat;

    private skyPipeline: GPURenderPipeline;
    private terrainPipeline: GPURenderPipeline;
    private treePipeline: GPURenderPipeline;
    private snowPipeline: GPURenderPipeline;

    private terrainIndexBuffer: GPUBuffer;

    private treeBuffer: GPUBuffer;
    private treeBindGroup: GPUBindGroup;
    private drawArgsBuffer: GPUBuffer;

    private visibleTreeBuffer: GPUBuffer;
    private visibleImpostorBuffer: GPUBuffer;
    private visibleArgsBuffer: GPUBuffer;
    private cullBuffer: GPUBuffer;
    private cullData = new Float32Array(32);
    private cullPipeline: GPUComputePipeline;
    private cullBindGroup: GPUBindGroup;
    private freezeCulling = false;

    private impostorPipeline: GPURenderPipeline;
    private impostorBindGroup: GPUBindGroup;

    private frameBuffer: GPUBuffer;
    private frameBindGroup: GPUBindGroup;
    private frameData = new Float32Array(28);

    private depthTexture: GPUTexture | null = null;

    private heightmap: GPUTexture;
    private heightSampler: GPUSampler;
    private terrainBindGroup: GPUBindGroup;


    private frameId: number | null = null;

    private trails: Trail[] = [];
    private network: Network = { stations: [], lifts: [] };
    private generating = false;
    private trailMask: GPUTexture;

    private cameraMode: "default" | "topDown" | "orbit" = "default";
    private orbit = new OrbitCamera();
    private defaultView = { eye: [0, 20, 48], target: [0, 12, -10] };

    private timer: GpuTimer | null = null;
    private timingPanel: HTMLElement | null = null;
    private lastPanelUpdate = 0;

    constructor(gpu: GpuContext, canvas: HTMLCanvasElement) {
        this.device = gpu.device;
        this.canvas = canvas;

        const context = canvas.getContext("webgpu");
        if (!context) {
            throw new Error("Could not get a WebGPU context from the canvas.");
        }
        this.context = context;

        this.format = navigator.gpu.getPreferredCanvasFormat();
        this.context.configure({
            device: this.device,
            format: this.format,
            alphaMode: "opaque",
        });

        // Bind group layout shared by every pipeline
        const frameLayout = this.device.createBindGroupLayout({
            label: "frame layout",
            entries: [
                {
                    binding: 0,
                    visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
                    buffer: { type: "uniform" },
                },
            ],
        });

        const pipelineLayout = this.device.createPipelineLayout({
            label: "scene pipeline layout",
            bindGroupLayouts: [frameLayout],
        });

        const terrainLayout = this.device.createBindGroupLayout({
            label: "terrain layout",
            entries: [
                {
                    binding: 0,
                    visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
                    texture: { sampleType: "float" },
                },
                {
                    binding: 1,
                    visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
                    sampler: { type: "filtering" },
                },
                {
                    binding: 2,
                    visibility: GPUShaderStage.FRAGMENT,
                    texture: { sampleType: "float" },
                },
            ],
        });
        const terrainPipelineLayout = this.device.createPipelineLayout({
            label: "terrain pipeline layout",
            bindGroupLayouts: [frameLayout, terrainLayout],
        });

        // Sky
        const skyModule = this.device.createShaderModule({
            label: "sky shader",
            code: commonSrc + skySrc,
        });
        this.skyPipeline = this.device.createRenderPipeline({
            label: "sky pipeline",
            layout: pipelineLayout,
            vertex: {
                module: skyModule,
                entryPoint: "vs_main"
            },
            fragment: {
                module: skyModule,
                entryPoint: "fs_main",
                targets: [{format: this.format}],
            },
            depthStencil: {
                format: DEPTH_FORMAT,
                depthWriteEnabled: false,
                depthCompare: "always",
            },
        });

        // Terrain
        const terrainModule = this.device.createShaderModule({
            label: "terrain shader",
            code: commonSrc + noiseSrc + terrainSrc,
        });
        const terrainConstants = { GRID: TERRAIN_GRID, TERRAIN_SIZE };
        this.terrainPipeline = this.device.createRenderPipeline({
            label: "terrain pipeline",
            layout: terrainPipelineLayout,
            vertex: {
                module: terrainModule,
                entryPoint: "vs_main",
                constants: terrainConstants,
            },
            fragment: {
                module: terrainModule,
                entryPoint: "fs_main",
                targets: [{ format: this.format }],
                constants: terrainConstants,
            },
            primitive: { cullMode: "back", frontFace: "cw" },
            depthStencil: {
                format: DEPTH_FORMAT,
                depthWriteEnabled: true,
                depthCompare: "less",
            },
        });

        // Trees
        const treeLayout = this.device.createBindGroupLayout({
            label: "tree layout",
            entries: [
                {
                    binding: 0,
                    visibility: GPUShaderStage.VERTEX,
                    buffer: { type: "read-only-storage" },
                },
            ],
        });
        const treePipelineLayout = this.device.createPipelineLayout({
            label: "tree pipeline layout",
            bindGroupLayouts: [frameLayout, treeLayout],
        });

        const treeModule = this.device.createShaderModule({
            label: "tree shader",
            code: commonSrc + treesSrc
        });
        this.treePipeline = this.device.createRenderPipeline({
            label: "tree pipeline",
            layout: treePipelineLayout,
            vertex: {
                module: treeModule,
                entryPoint: "vs_main",
            },
            fragment: {
                module: treeModule,
                entryPoint: "fs_main",
                targets: [{ format: this.format}],
            },
            primitive: { cullMode: "front" },
            depthStencil: {
                format: DEPTH_FORMAT,
                depthWriteEnabled: true,
                depthCompare: "less",
            },
        });

        const impostorModule = this.device.createShaderModule({
            label: "tree impostor shader",
            code: commonSrc + treeImpostorsSrc,
        });
        this.impostorPipeline = this.device.createRenderPipeline({
            label: "tree impostor pipeline",
            layout: treePipelineLayout,
            vertex: {
                module: impostorModule,
                entryPoint: "vs_main",
            },
            fragment: {
                module: impostorModule,
                entryPoint: "fs_main",
                targets: [{ format: this.format }],
            },
            primitive: { cullMode: "none" },
            depthStencil: {
                format: DEPTH_FORMAT,
                depthWriteEnabled: true,
                depthCompare: "less",
            },
        });

        // Snow
        const snowModule = this.device.createShaderModule({
            label: "snow shader",
            code: commonSrc + snowSrc
        });
        this.snowPipeline = this.device.createRenderPipeline({
            label: "snow pipeline",
            layout: pipelineLayout,
            vertex: {
                module: snowModule,
                entryPoint: "vs_main",
            },
            fragment: {
                module: snowModule,
                entryPoint: "fs_main",
                targets: [
                    {
                        format: this.format,
                        blend: {
                            color: {
                                srcFactor: "src-alpha",
                                dstFactor: "one-minus-src-alpha",
                                operation: "add"
                            },
                            alpha: {
                                srcFactor: "one",
                                dstFactor: "one-minus-src-alpha",
                                operation: "add"
                            },
                        },
                    },
                ],
            },
            primitive: { cullMode: "none" },
            depthStencil: {
                format: DEPTH_FORMAT,
                depthWriteEnabled: false,
                depthCompare: "less",
            },
        });

        // Uniform buffer
        this.frameBuffer = this.device.createBuffer({
            label: "frame uniforms",
            size: this.frameData.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        this.frameBindGroup = this.device.createBindGroup({
            label: "frame bind group",
            layout: frameLayout,
            entries: [{
                binding: 0,
                resource: { buffer: this.frameBuffer }
            }],
        });

        // Heightmap
        this.heightmap = this.device.createTexture({
            label: "heightmap",
            size: [HEIGHTMAP_SIZE, HEIGHTMAP_SIZE],
            format: "rgba16float",
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });

        this.heightSampler = this.device.createSampler({
            label: "heightmap sampler",
            magFilter: "linear",
            minFilter: "linear",
        });

        this.trailMask = this.device.createTexture({
            label: "trail mask",
            size: [TRAIL_MASK_SIZE, TRAIL_MASK_SIZE],
            format: "rgba8unorm",
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });

        this.terrainBindGroup = this.device.createBindGroup({
            label: "terrain bind group",
            layout: terrainLayout,
            entries: [
                {
                    binding: 0,
                    resource: this.heightmap.createView(),
                },
                {
                    binding: 1,
                    resource: this.heightSampler,
                },
                {
                    binding: 2,
                    resource: this.trailMask.createView()
                },
            ],
        });

        this.treeBuffer = this.device.createBuffer({
            label: "trees",
            size: MAX_TREES * 16,
            usage: GPUBufferUsage.STORAGE,
        });

        this.drawArgsBuffer = this.device.createBuffer({
            label: "tree draw args",
            size: 4 * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
        });

        this.visibleTreeBuffer = this.device.createBuffer({
            label: "visible trees",
            size: MAX_TREES * 16,
            usage: GPUBufferUsage.STORAGE,
        });
        this.visibleImpostorBuffer = this.device.createBuffer({
            label: "visible impostors",
            size: MAX_TREES * 16,
            usage: GPUBufferUsage.STORAGE,
        });
        this.visibleArgsBuffer = this.device.createBuffer({
            label: "visible tree draw args",
            size: 8 * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
        });
        this.cullBuffer = this.device.createBuffer({
            label: "tree cull params",
            size: this.cullData.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        const cullModule = this.device.createShaderModule({
            label: "tree cull shader",
            code: treeCullSrc
        });
        this.cullPipeline = this.device.createComputePipeline({
            label: "tree cull pipeline",
            layout: "auto",
            compute: {
                module: cullModule,
                entryPoint: "cs_main"
            }
        });
        this.cullBindGroup = this.device.createBindGroup({
            label: "tree cull bind group",
            layout: this.cullPipeline.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: { buffer: this.treeBuffer }
                },
                {
                    binding: 1,
                    resource: { buffer: this.drawArgsBuffer }
                },
                {
                    binding: 2,
                    resource: { buffer: this.visibleTreeBuffer }
                },
                {
                    binding: 3,
                    resource: { buffer: this.visibleArgsBuffer }
                },
                {
                    binding: 4,
                    resource: { buffer: this.cullBuffer }
                },
                {
                    binding: 5,
                    resource: { buffer: this.visibleImpostorBuffer }
                },
            ],
        });

        this.treeBindGroup = this.device.createBindGroup({
            label: "tree bind group",
            layout: treeLayout,
            entries: [
                {
                    binding: 0,
                    resource: { buffer: this.visibleTreeBuffer }
                }
            ],
        });

        this.impostorBindGroup = this.device.createBindGroup({
            label: "tree impostor bind group",
            layout: treeLayout,
            entries: [{
                binding: 0,
                resource: { buffer: this.visibleImpostorBuffer }
            }],
        });

        if (gpu.hasTimestamps) {
            this.timer = new GpuTimer(this.device, ["cull", "sky", "terrain", "trees", "snow"]);
        }

        this.terrainIndexBuffer = this.createTerrainIndexBuffer();

        void this.generateWorld();

        // Resizing
        const observer = new ResizeObserver(() => this.resize());
        observer.observe(canvas);
        this.resize();
    }

    start(): void {
        if (this.frameId !== null) {
            return;
        }

        const loop = (now: number) => {
            this.render(now / 1000);
            this.frameId = requestAnimationFrame(loop);
        };
        this.frameId = requestAnimationFrame(loop);
    }

    enableDevControls(): void {
        window.addEventListener("keydown", (event) => {
            if (event.key === "n") {
                LAYOUT.seed.x = Math.random() * 1000;
                LAYOUT.seed.y = Math.random() * 1000;
                void this.generateWorld();
                console.log(`seed: { x: ${LAYOUT.seed.x.toFixed(3)}, y: ${LAYOUT.seed.y.toFixed(3)} },`);
            } else if (event.key === "t") {
                this.cameraMode = this.cameraMode === "topDown" ? "default" : "topDown";
            } else if (event.key === "c") {
                if (this.cameraMode !== "orbit") {
                    this.orbit.setFromLookAt(this.defaultView.eye, this.defaultView.target); // start from the default view
                }
                this.cameraMode = this.cameraMode === "orbit" ? "default" : "orbit";
            } else if (event.key === "l") {
                const format = (v: number[]) => `[${v.map((n) => n.toFixed(1)).join(", ")}]`;
                console.log(`camera: { eye: ${format(this.orbit.eye)}, target: ${format(this.orbit.target)} },`);
            } else if (event.key === "f") {
                this.freezeCulling = !this.freezeCulling;
                console.log(`Culling ${this.freezeCulling ? "frozen" : "live"}`);
            }
        });

        this.orbit.attach(() => this.cameraMode === "orbit");

        console.log("Dev controls: N = new seed, T = top-down, C = orbit camera (drag/scroll), L = log camera");
    }

    private async generateWorld(): Promise<void> {
        if (this.generating) {
            return;
        }

        this.generating = true;

        try {
            // Pass 1: Find seed's best valley
            this.bakeTerrain();
            const firstGrid = await this.readHeightGrid();
            const [baseX, baseZ] = findBase(firstGrid);

            // Pass 2: Shift landscape so valley is at center
            this.bakeTerrain(baseX, baseZ);
            const grid = await this.readHeightGrid();
            const plan = planTrails(grid, [0, 0]);

            this.trails = plan.trails;
            this.network = plan.network;
            this.defaultView = plan.camera;
            this.buildTrailMask();
            this.placeTrees();
        } finally {
            this.generating = false;
        }
    }

    private createTerrainIndexBuffer(): GPUBuffer {
        const pointsPerRow = TERRAIN_GRID + 1;
        const indices = new Uint32Array(TERRAIN_GRID * TERRAIN_GRID * 6);

        let k = 0;
        for (let z = 0; z < TERRAIN_GRID; z++) {
            for (let x = 0; x < TERRAIN_GRID; x++) {
                const a = z * pointsPerRow + x;
                const b = a + 1;
                const c = a + pointsPerRow;
                const d = c + 1;
                indices.set([a, b, c, c, b, d], k);
                k += 6;
            }
        }

        const buffer = this.device.createBuffer({
            label: "terrain indices",
            size: indices.byteLength,
            usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        });
        this.device.queue.writeBuffer(buffer, 0, indices);
        return buffer;
    }

    private bakeTerrain(shiftX = 0, shiftZ = 0): void {
        const module = this.device.createShaderModule({
            label: "terrain bake shader",
            code: noiseSrc + terrainBakeSrc,
        });

        const pipeline = this.device.createComputePipeline({
            label: "terrain bake pipeline",
            layout: "auto",
            compute: {
                module,
                entryPoint: "cs_main",
                constants: { TERRAIN_SIZE },
            },
        });

        const layoutData = packLayout(shiftX, shiftZ);
        const layoutBuffer = this.device.createBuffer({
            label: "terrain layout",
            size: layoutData.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.device.queue.writeBuffer(layoutBuffer, 0, layoutData);

        const bindGroup = this.device.createBindGroup({
            label: "terrain bake bind group",
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: this.heightmap.createView()
                },
                {
                    binding: 1,
                    resource: { buffer: layoutBuffer}
                },
            ],
        });

        const encoder = this.device.createCommandEncoder({
            label: "terrain bake"
        });
        const pass = encoder.beginComputePass({
            label: "terrain bake pass",
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);

        // Workgroup size is set to 8, 8 right now
        const workgroups = Math.ceil(HEIGHTMAP_SIZE / 8);
        pass.dispatchWorkgroups(workgroups, workgroups);
        pass.end();

        this.device.queue.submit([encoder.finish()]);
    }

    private placeTrees(): void {
        const module = this.device.createShaderModule({
            label: "tree placement shader",
            code: noiseSrc + treePlacementSrc,
        });

        const pipeline = this.device.createComputePipeline({
            label: "tree placement pipeline",
            layout: "auto",
            compute: {
                module,
                entryPoint: "cs_main",
                constants: {
                    TERRAIN_SIZE,
                    CANDIDATES: TREE_CANDIDATES,
                },
            },
        });

        const bindGroup = this.device.createBindGroup({
            label: "tree placement bind group",
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: this.heightmap.createView()
                },
                {
                    binding: 1,
                    resource: this.heightSampler
                },
                {
                    binding: 2,
                    resource: { buffer: this.treeBuffer }
                },
                {
                    binding: 3,
                    resource: { buffer: this.drawArgsBuffer }
                },
                {
                    binding: 4,
                    resource: this.trailMask.createView()
                }
            ],
        });

        this.device.queue.writeBuffer(
            this.drawArgsBuffer, 0, new Uint32Array([TREE_VERTICES, 0, 0, 0]),
        );

        const encoder = this.device.createCommandEncoder({
            label: "tree placement encoder",
        });

        const pass = encoder.beginComputePass({
            label: "tree placement pass"
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        const workgroups = Math.ceil(TREE_CANDIDATES / 8);
        pass.dispatchWorkgroups(workgroups, workgroups);
        pass.end();

        this.device.queue.submit([encoder.finish()]);
    }

    private async readHeightGrid(): Promise<HeightGrid> {
        const byteSize = PATH_GRID * PATH_GRID * 4;

        const storage = this.device.createBuffer({
            label: "path grid",
            size: byteSize,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
        });
        const readback = this.device.createBuffer({
            label: "path grid readback",
            size: byteSize,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
        });

        const module = this.device.createShaderModule({
            label: "path grid shader",
            code: pathGridSrc
        });
        const pipeline = this.device.createComputePipeline({
            label: "path grid pipeline",
            layout: "auto",
            compute: {
                module, entryPoint: "cs_main",
                constants: { TERRAIN_SIZE, GRID: PATH_GRID}
            },
        });
        const bindGroup = this.device.createBindGroup({
            label: "path grid bind group",
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: this.heightmap.createView()
                },
                {
                    binding: 1,
                    resource: this.heightSampler
                },
                {
                    binding: 2,
                    resource: { buffer: storage }
                },
            ],
        });

        const encoder = this.device.createCommandEncoder({
            label: "path grid encoder",
        });
        const pass = encoder.beginComputePass({
            label: "path grid pass"
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);

        pass.dispatchWorkgroups(Math.ceil(PATH_GRID / 8), Math.ceil(PATH_GRID / 8));
        pass.end();
        encoder.copyBufferToBuffer(storage, 0, readback, 0, byteSize);

        this.device.queue.submit([encoder.finish()]);

        await readback.mapAsync(GPUMapMode.READ);
        const heights = new Float32Array(readback.getMappedRange().slice(0));
        readback.unmap();

        storage.destroy();
        readback.destroy();

        return { size: PATH_GRID, terrainSize: TERRAIN_SIZE, heights };
    }

    private buildTrailMask(): void {
        const data = trailSegments(this.trails);
        const segmentBuffer = this.device.createBuffer({
            label: "trail segments",
            size: data.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        this.device.queue.writeBuffer(segmentBuffer, 0, data);

        const liftData = liftSegments(this.network);
        const liftBuffer = this.device.createBuffer({
            label: "lift segments",
            size: liftData.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        this.device.queue.writeBuffer(liftBuffer, 0, liftData);

        const module = this.device.createShaderModule({
            label: "trail mask shader",
            code: trailMaskSrc
        });
        const pipeline = this.device.createComputePipeline({
            label: "trail mask pipeline",
            layout: "auto",
            compute: {
                module, entryPoint: "cs_main",
                constants: { TERRAIN_SIZE}
            },
        });
        const bindGroup = this.device.createBindGroup({
            label: "trail mask bind group",
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                {
                    binding: 0,
                    resource: this.trailMask.createView()
                },
                {
                    binding: 1,
                    resource: { buffer: segmentBuffer }
                },
                {
                    binding: 2,
                    resource: { buffer: liftBuffer }
                },
            ],
        });

        const encoder = this.device.createCommandEncoder({
            label: "trail mask encoder",
        });
        const pass = encoder.beginComputePass({
            label: "trail mask pass"
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        const workgroups = Math.ceil(TRAIL_MASK_SIZE / 8);
        pass.dispatchWorkgroups(workgroups, workgroups);
        pass.end();

        this.device.queue.submit([encoder.finish()]);
    }

    private resize(): void {
        const dpr = Math.min(window.devicePixelRatio, 1.0);
        const maxSize = this.device.limits.maxTextureDimension2D;

        const width = Math.floor(this.canvas.clientWidth * dpr);
        const height = Math.floor(this.canvas.clientHeight * dpr);

        this.canvas.width = Math.max(1, Math.min(width, maxSize));
        this.canvas.height = Math.max(1, Math.min(height, maxSize));
    }

    private ensureDepthTexture(): GPUTexture {
        const { width, height } = this.canvas;
        if (!this.depthTexture ||
            this.depthTexture.width !== width ||
            this.depthTexture.height !== height) {
            this.depthTexture?.destroy();
            this.depthTexture = this.device.createTexture({
                label: "depth",
                size: [width, height],
                format: DEPTH_FORMAT,
                usage: GPUTextureUsage.RENDER_ATTACHMENT,
            });
        }
        return this.depthTexture;
    }

    private updateFrameUniforms(t: number): void {
        const aspect = this.canvas.width / this.canvas.height;
        const proj = mat4.perspective((50 * Math.PI) / 180, aspect, 0.1, 300);

        const { eye: viewEye, target: viewTarget } = this.defaultView;
        const fx = viewTarget[0] - viewEye[0];
        const fz = viewTarget[2] - viewEye[2];
        const flat = Math.hypot(fx, fz) || 1;
        const drift = Math.sin(t * 0.1) * 3;

        let eye = [viewEye[0] - (fz / flat) * drift, viewEye[1], viewEye[2] + (fx / flat) * drift];
        let target = viewTarget;
        let up = [0, 1, 0];

        if (this.cameraMode === "topDown") {
            eye = [0, 140, 0];
            target = [0, 0, 0];
            up = [0, 0, -1];
        } else if (this.cameraMode === "orbit") {
            eye = this.orbit.eye;
            target = this.orbit.target;
        }

        const view = mat4.lookAt(eye, target, up);
        const viewProj = mat4.multiply(proj, view);

        if (!this.freezeCulling) {
            this.cullData.set(frustumPlanes(viewProj), 0);
            this.cullData.set(eye, 24);
            this.cullData[27] = this.cameraMode === "topDown" ? 1000 : TREE_DRAW_DISTANCE;
            this.cullData[28] = TREE_NEAR_DISTANCE;

            this.device.queue.writeBuffer(this.cullBuffer, 0, this.cullData);
        }

        this.frameData.set(viewProj, 0);
        this.frameData.set(eye, 16);
        this.frameData[19] = t;
        this.frameData.set([0.5, 0.6, 0.3], 20);
        this.frameData[23] = this.cameraMode === "topDown" ? 0 : 0.004;
        this.frameData[24] = this.canvas.width;
        this.frameData[25] = this.canvas.height;

        this.device.queue.writeBuffer(this.frameBuffer, 0, this.frameData);
    }

    private render(timeSeconds: number): void {
        this.updateFrameUniforms(timeSeconds);
        const depth = this.ensureDepthTexture();

        const encoder = this.device.createCommandEncoder({ label: "frame" });
        const colorView = this.context.getCurrentTexture().createView();
        const depthView = depth.createView();

        this.device.queue.writeBuffer(this.visibleArgsBuffer, 0, new Uint32Array([TREE_VERTICES, 0, 0, 0, IMPOSTOR_VERTICES, 0, 0, 0]));

        const cullPass = encoder.beginComputePass({
            label: "tree cull pass",
            timestampWrites: this.timer?.passWrites(0),
        });
        cullPass.setPipeline(this.cullPipeline);
        cullPass.setBindGroup(0, this.cullBindGroup);
        cullPass.dispatchWorkgroups(Math.ceil(MAX_TREES / 64));
        cullPass.end();

        const beginPass = (name: string, index: number, clear: boolean) =>
            encoder.beginRenderPass({
                label: `${name} pass`,
                colorAttachments: [
                    {
                        view: colorView,
                        clearValue: { r: 0, g: 0, b: 0, a: 1 },
                        loadOp: clear ? "clear" : "load",
                        storeOp: "store",
                    },
                ],
                depthStencilAttachment: {
                    view: depthView,
                    depthClearValue: 1.0,
                    depthLoadOp: clear ? "clear" : "load",
                    depthStoreOp: "store",
                },
                timestampWrites: this.timer?.passWrites(index),
            });

        let pass = beginPass("sky", 1, true);
        pass.setBindGroup(0, this.frameBindGroup);
        pass.setPipeline(this.skyPipeline);
        pass.draw(3);
        pass.end();

        pass = beginPass("terrain", 2, false);
        pass.setBindGroup(0, this.frameBindGroup);
        pass.setPipeline(this.terrainPipeline);
        pass.setBindGroup(1, this.terrainBindGroup);
        pass.setIndexBuffer(this.terrainIndexBuffer, "uint32");
        pass.drawIndexed(TERRAIN_GRID * TERRAIN_GRID * 6);
        pass.end();

        pass = beginPass("trees", 3, false);
        pass.setBindGroup(0, this.frameBindGroup);

        pass.setPipeline(this.treePipeline);
        pass.setBindGroup(1, this.treeBindGroup);
        pass.drawIndirect(this.visibleArgsBuffer, 0);

        pass.setPipeline(this.impostorPipeline);
        pass.setBindGroup(1, this.impostorBindGroup);
        pass.drawIndirect(this.visibleArgsBuffer, 16);
        pass.end();

        pass = beginPass("snow", 4, false);
        pass.setBindGroup(0, this.frameBindGroup);
        pass.setPipeline(this.snowPipeline);
        pass.draw(6, SNOW_FLAKES);
        pass.end();

        this.timer?.resolve(encoder);
        this.device.queue.submit([encoder.finish()]);
        this.timer?.read();
        this.updateTimingPanel(timeSeconds);
    }

    showTimings(): void {
        if (!this.timer) {
            console.log("GPU timings unavailable. Timestamp queries not supported.");
            return;
        }
        const panel = document.createElement("pre");
        panel.className = "panel gpu-timings";
        document.body.appendChild(panel);
        this.timingPanel = panel;
    }

    private updateTimingPanel(t: number): void {
        if (!this.timer || !this.timingPanel || t - this.lastPanelUpdate < 0.25) {
            return;
        }
        this.lastPanelUpdate = t;

        const rows = this.timer.results();
        const total = rows.reduce((sum, r) => sum + r.ms, 0);
        this.timingPanel.textContent = [
            "GPU frame time",
            ...rows.map((r) => `${r.name.padEnd(8)} ${r.ms.toFixed(2)} ms`),
            `${"total".padEnd(8)} ${total.toFixed(2)} ms`,
        ].join("\n");
    }
}