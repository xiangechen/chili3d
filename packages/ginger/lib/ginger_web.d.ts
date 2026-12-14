/* tslint:disable */
/* eslint-disable */

/**
 * 第一遍空间规划：逐零件登记包围盒，`partOrder()` 首次调用时给出 Morton 顺序。
 */
export class StreamPartsPlan {
    free(): void;
    [Symbol.dispose](): void;
    constructor(chunk_bytes: number);
    /**
     * 按 Morton 空间顺序返回 partId；首次调用时计算一次并缓存。
     */
    partOrder(): Uint32Array;
    /**
     * 登记零件包围盒并返回 partId；`min`/`max` 各须 3 个有限值且 min ≤ max。
     */
    reserve(min: Float32Array, max: Float32Array): number;
    /**
     * 已登记零件总数；超过 u32 时饱和到 `u32::MAX`，不静默回绕。
     */
    readonly partCount: number;
}

/**
 * 第二遍逐零件追加器；第一次 `append` 用该零件的调色板构造内部写入器。
 */
export class StreamPartsWriter {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * 解析一个 GCAD 零件并按规划顺序追加；返回本次新封口的 chunk：
     * `{ chunks, ids, sealedChunks, sealedBytes, payloadBytes }`。
     *
     * 所有零件必须携带逐项一致的完整材质调色板，且 `GeometryKey` 跨零件全局唯一。
     * 零件可以携带稳定 `CadIdMap` 与拓扑选择 ID：写入器会在零件间合并实体表并
     * 重编号全局 `source_id`，不再剥离。首个零件决定整个目录是否进入拓扑模式，
     * 后续零件必须一致。默认 `finish` 返回的 manifest 自然携带 `cadIds`；设置
     * `setCadIdSink` 后改为逐零件外置 delta，`finish` 头不含 `cadIds`，由调用方
     * 合并片段后补回完整 v3 清单。
     */
    append(part_id: number, gcad: Uint8Array): any;
    /**
     * 完成目录：返回 `{ manifest, chunks, ids, sealedChunks, sealedBytes, payloadBytes }`，
     * 其中 chunks 为 finish 封口的最后一批。
     *
     * 全量元数据外置模式下 `manifest` 是缺少 `instances`/`meshEntries`/`cadIds` 的
     * v3 清单头，调用方必须用逐零件片段拼装完整清单；非外置模式返回完整清单。
     * `finish` 按值消费写入器；返回后原 JS 对象不可再调用任何方法或读取统计。
     */
    finish(): any;
    constructor(plan: StreamPartsPlan, edges: boolean);
    /**
     * 规划好的追加顺序（Morton 顺序的 partId）；`plan` 被消费后仍可查询。
     */
    partOrder(): Uint32Array;
    /**
     * 设置 CadIdMap 外置回调：每个成功提交的拓扑零件回调一次 `(fragment: string)`。
     *
     * 回调必须把片段保存到调用方，并在 `finish` 后合并回清单头的 `cadIds`。设置后
     * 写入器不保留全局 `CadIdMap`，`finish` 返回的清单头也不含 `cadIds`。
     * 只能在首次 `append` 之前设置；回调抛错会毒化写入器并拒绝后续完成。
     */
    setCadIdSink(callback: Function): void;
    /**
     * 设置可选几何预算（字节）；`0` 表示不限制。
     *
     * 该值是追加前的近似预检阈值，不是硬上限：只比较写入器几何池 `reserved_bytes`
     * 与零件池 `reserved_bytes` 之和；写入器其它常驻（实例、已封口 chunk 元数据、
     * chunk 包围盒）、元数据 Vec 扩容与封口瞬时峰值不在预检内，实际常驻可以超过预算。
     *
     * 必须为有限且不小于 0 的值；`0` 表示清除预算（不限制），非零值向上取整到
     * 至少 1 字节。只能在首次 `append` 之前调用，写入器已创建时返回错误。
     * 首个零件失败丢弃写入器后预算仍保留。
     *
     * 该方法仅在 wasm32 编译，由 `cargo check --target wasm32-unknown-unknown`
     * 与 CLI/手测覆盖，无原生单测。
     */
    setGeometryBudgetBytes(bytes: number): void;
    /**
     * 设置全量元数据外置回调：每个成功提交零件回调一次 `(fragment: string)`。
     *
     * 片段含该零件的 `instances`/`meshEntries`/`cadIds`；调用方必须落盘/存库并在
     * `finish` 后按 append 顺序拼装完整 v3 清单。设置后写入器不保留实例、
     * mesh_entries 与 CadIdMap，`finish` 返回的清单头也不含它们。与 `setCadIdSink`
     * 互斥，且只能在首次 `append` 之前设置。
     */
    setMetadataSink(callback: Function): void;
    /**
     * 当前 chunk 数（含开放 chunk）。
     */
    readonly chunkCount: number;
    /**
     * 几何数（含派生棱边几何）。
     */
    readonly geometryCount: number;
    /**
     * 已追加实例数。
     */
    readonly instanceCount: number;
    /**
     * 已追加零件数。
     */
    readonly partCount: number;
    /**
     * append 后与 drain 后观测到的请求载荷峰值。
     */
    readonly peakRetainedChunkPayloadBytes: number;
    /**
     * 与请求载荷同口径的 Vec 实际容量峰值（含预留）。
     */
    readonly peakRetainedChunkReservedBytes: number;
    /**
     * 当前保留的 chunk 请求载荷字节数；正常追加时只剩一个开放 chunk。
     */
    readonly retainedChunkPayloadBytes: number;
    /**
     * 累计已封口 chunk 的请求载荷字节（不含 56 B 传输头、累计值）。
     *
     * 注意与 `append`/`finish` 返回对象的同名 `sealedBytes` 区分：后者是本次调用的
     * 实际写入字节（含传输头）；需要累计写入字节时用 `payloadBytes` 同口径相加
     * 并按 chunk 数补 `56 B × chunk 数`。
     */
    readonly sealedBytes: number;
    /**
     * 已封口 chunk 数。
     */
    readonly sealedChunks: number;
    /**
     * 实际插入的源几何数，不含派生棱边几何。
     */
    readonly sourceGeometryCount: number;
}

export class WebModel {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * 追加一条标注，返回 `{index, generation}`。
     */
    addAnnotation(json: string): string;
    addView(canvas: HTMLCanvasElement): number;
    /**
     * A1 计数回读；调用前应已绘制一帧。
     */
    annotationStats(): Promise<string>;
    annotationSummary(): string;
    applyCadPatch(json: string, redraw?: boolean | null, line_segments?: Float32Array | null, mesh_vertices?: Float32Array | null): string;
    /**
     * 每个稳定实体实际占用的渲染槽位，面/线分角色返回；切分 mesh 会产生多个槽位。
     *
     * 调用方不能用文档数组下标推算槽位；新增/替换场景后必须按此映射回填。
     */
    cadEntityInstances(): string;
    /**
     * 当前选择 Overlay 的规模与资源统计。
     */
    cadSelectionStats(): string;
    /**
     * 当前 CPU 权威选择文档；未驻留 chunk 的条目也保留。
     */
    cadSelections(): string;
    clearTransientScene(layer: number): void;
    deferStreamingCapacity(chunk_id: number, reason: string): string;
    deferStreamingChunk(chunk_id: number, reason: string): string;
    drawComputeOnly(yaw: number, pitch: number, distance: number): Promise<void>;
    draw(yaw: number, pitch: number, distance: number): Promise<void>;
    /**
     * 当前动态编辑状态摘要。
     */
    editStats(): string;
    /**
     * 强制应用待处理变更并整树重建。
     */
    flushEdits(): Promise<string>;
    focusChunk(chunk_id: number): void;
    /**
     * 模拟设备丢失（调试用）：销毁当前设备，后续绘制会失败。
     */
    forceDeviceLoss(): void;
    /**
     * 更新实例高亮、显隐、锁定和置顶 flags；只走增量实例上传。
     */
    highlightInstance(index: number, flags: number): Promise<string>;
    /**
     * 实例平移分量；页面用它把标注放在拾取到的构件位置。
     */
    instancePosition(index: number): string;
    /**
     * 当前标注列表（含 slot 与 generation），供页面编辑与拾取回填。
     */
    listAnnotations(): string;
    /**
     * 当前材质列表；`blendSupported` 表示场景是否已启用 WBOIT 透明通道，
     * 每个材质附带 `usage`（引用它的存活实例数），便于页面识别未使用材质。
     */
    listMaterials(): string;
    loadStreamingChunk(chunk_id: number, bytes: Uint8Array): Promise<string>;
    /**
     * 平移一个实例并增量上传，返回同步状态（Refitted/Unchanged 等）。
     */
    moveInstance(index: number, dx: number, dy: number, dz: number): Promise<string>;
    /**
     * 计算下一个要加载的 chunk；`view` 指定使用哪个共享视图的相机。
     *
     * 多视图流式时不能用主视图相机决定辅助视图的可见工作集。
     */
    nextStreamingChunk(view?: number | null): string;
    pan(dx: number, dy: number, css_height: number): void;
    /**
     * 读取静态视图中光标邻域的稳定实体候选；调用方必须继续做 CPU 精确求交。
     */
    pickCandidates(view_id: number, x: number, y: number, radius: number): Promise<string>;
    /**
     * 按实体、面或边拾取；边容差返回实际命中像素、深度与世界点。
     */
    pickWithMode(x: number, y: number, mode: string): Promise<string>;
    /**
     * 拾取屏幕物理像素坐标，返回 record、实例与几何索引；背景返回 null。
     */
    pick(x: number, y: number): Promise<string>;
    prepareView(id: number, width: number, height: number): void;
    readStats(): Promise<string>;
    /**
     * 把共享 canvas 的 GPUCanvasContext 重新配置回当前渲染器的设备。
     *
     * 新渲染器在创建末尾会 configure 同一个 canvas；若随后因代际淘汰或失败未安装，
     * 旧渲染器需要恢复配置，否则会向已销毁设备对应的 surface 提交帧。
     */
    reconfigureSurface(): void;
    recoverDevice(): Promise<string>;
    /**
     * 重做最近撤销的编辑；同样强制整树重建后再上传。
     */
    redoEdit(): Promise<string>;
    /**
     * 只重画临时层和选择 Overlay；基准失效时返回 false，由调用方回退 `redrawView`。
     */
    redrawSelectionView(id: number): Promise<boolean>;
    redrawView(id: number): Promise<void>;
    redraw(): Promise<void>;
    removeAnnotation(index: number, generation: number): string;
    /**
     * 普通场景在阈值内以 generation=0 增量删除；CAD 为同步稳定 ID 映射始终整组重建。
     */
    removeInstance(index: number): Promise<string>;
    removeView(id: number): void;
    /**
     * 与 `replaceCadBinaryScene` 相同，并附带贴图载荷（整组重建时贴图必须一起替换）。
     */
    replaceCadBinarySceneWithTextures(scene_bytes: Uint8Array, textures_json: string, texture_bytes: Uint8Array, chunk_bytes: number, geometry_budget_mib: number): string;
    replaceCadBinaryScene(scene_bytes: Uint8Array, chunk_bytes: number, geometry_budget_mib: number): string;
    /**
     * 用新的内核面/边场景整组替换当前场景；bin 数量可随容量预检后的新资源变化。
     */
    replaceCadScene(scene_json: string, chunk_bytes: number, geometry_budget_mib: number): string;
    /**
     * 用完整的新目录替换流式场景；新资源提交前保留旧目录与驻留。
     */
    replaceStreamingScene(manifest: Uint8Array, chunk_id: number, chunk: Uint8Array, resident_budget_mib: number): string;
    resetPan(): void;
    resize(width: number, height: number): Promise<void>;
    /**
     * 场景包围盒中心与半径，供页面放置演示标注。
     */
    sceneInfo(): string;
    /**
     * 当前剖切状态；设备恢复后应重新调用 setSection。
     */
    sectionState(): string;
    /**
     * 可选轮廓线/表面分析：none、silhouette、zebra、draft、curvature。
     * 参数依次表示线宽、条纹频率、拔模角阈值（度）或法线变化率映射系数。
     */
    setAnalysis(mode: string, parameter: number, pull_direction: Float32Array, hatch_negative: boolean): void;
    /**
     * 用 JSON 数组替换全部标注，返回摘要。
     */
    setAnnotations(json: string): string;
    /**
     * 背景透明开关：主颜色清屏 alpha 置 0 并把 canvas 表面切到预乘 alpha，
     * 让应用视口背景（CSS）透出；`false` 恢复不透明近黑背景。默认不透明，
     * 应用创建渲染器后按需调用（默认透明、可用 `?background=opaque` 切回）。
     */
    setBackgroundTransparent(enabled: boolean): void;
    /**
     * 用实体、局部面和局部边组成的稀疏集合替换当前选择 Overlay。
     *
     * 本方法只上传 Overlay，不主动绘制；调用方随后使用 `redrawView`，或在基准显示帧有效时
     * 使用只重画 Overlay 的 `redrawSelectionView`。
     */
    setCadSelections(json: string): string;
    /**
     * 设置外部透视相机；坐标与 up 由调用方定义，画面不做坐标系旋转。
     */
    setCamera(eye: Float32Array, target: Float32Array, up: Float32Array, fov_degrees: number, near: number): void;
    /**
     * 与 Three 后端一致的显示着色（相机头灯 Lambert + sRGB 编码）。默认关闭；
     * 整组替换与设备恢复后由调用方重新下发。下一次绘制生效。
     */
    setDisplayMode(enabled: boolean): void;
    /**
     * 棱边显示颜色，`red/green/blue` 为显示空间（sRGB）0..1。下一次绘制生效。
     */
    setEdgeColor(red: number, green: number, blue: number): void;
    /**
     * 亚像素棱边剔除阈值（屏幕物理像素）：实例投影小于该值时不再生成棱边 record，
     * 面片与拾取不受影响；0 关闭（默认）。下一次绘制生效。
     */
    setEdgeCullPixels(pixels: number): void;
    /**
     * 棱边屏幕空间线宽（渲染目标物理像素）。HiDPI 下应传 CSS 宽度 × devicePixelRatio；
     * 整组替换场景会保留该值。下一次绘制生效。
     */
    setEdgeWidth(width_px: number): void;
    /**
     * 悬停/选中颜色：JSON 数组 `[悬停面, 悬停边, 选中面, 选中边]`，值为 `0xRRGGBB`
     * （显示空间）。写入相机 uniform；调用方随后 `redrawView` 或 `redrawSelectionView`。
     */
    setHighlightColors(json: string): void;
    /**
     * 设置完整世界变换及其世界 AABB，保持源几何和稳定 ID 不变。
     */
    setInstanceTransform(index: number, transform: Float32Array, world_aabb: Float32Array): Promise<string>;
    /**
     * 更新单个材质的页面可编辑字段。
     *
     * 普通改动只写该材质的 GPU 槽位；把材质切换为 BLEND 而当前场景没有 WBOIT
     * 透明通道时，非流式场景会整组重建以启用透明（MDI 同时退回展开流）。
     */
    setMaterial(index: number, patch_json: string): string;
    /**
     * 显示 pass 的 MSAA 采样数：1 或 4。目标重建后重新绑定所有 present；
     * 拾取与完整校验仍使用 1× 附件。透明/封盖/标注/Hi-Z/MDI 帧自动回退 1×。
     */
    setMsaa(samples: number): void;
    /**
     * 窄锥拾取开关（默认开启）。开启时按需 1× 拾取 pass 先用拾取点邻域的锥体
     * 重跑 C1/C2，只绘制可能覆盖该邻域的实例；MDI 与含透明/封盖/标注/Hi-Z 的帧
     * 仍重放整帧。切换后下一次拾取重新补帧。
     */
    setPickCone(enabled: boolean): void;
    /**
     * 动态分辨率系数（0.1..=1.0）：渲染目标按 `surface × scale` 分配，present 放大回
     * surface。相机帧参数、线宽与拾取坐标仍按 surface 计。整组替换与设备恢复保留该值。
     */
    setRenderScale(scale: number): void;
    /**
     * 设置最多 3 个世界坐标剖切平面 `[[nx,ny,nz,d], ...]` 与封盖开关。
     */
    setSection(planes_json: string, capping: boolean): string;
    /**
     * 替换某一层轻量临时层：预览、吸附提示与半透明原几何。
     *
     * 两层按 `layer` 顺序绘制（0 先、1 后）。1 层用于置顶手柄与标注：层内仍是
     * 「面 → 线 → 点」，但 1 层的面片可以压住 0 层的线段。
     *
     * JSON 只描述结构与实例，几何走二进制切片，避免大预览逐帧经过 JSON。
     * `points` 每点 4 个 f32（世界坐标 xyz、物理像素直径）。
     */
    setTransientScene(layer: number, json: string, vertices: Float32Array, indices: Uint32Array, segments: Float32Array, points: Float32Array): string;
    setViewCamera(id: number, eye: Float32Array, target: Float32Array, up: Float32Array, fov_degrees: number, near: number): void;
    setViewOrthographicCamera(id: number, eye: Float32Array, target: Float32Array, up: Float32Array, height: number, near: number): void;
    statsJson(): string;
    /**
     * 撤销最近一次编辑；撤销可能重新分配 slot，因此强制整树重建后再上传。
     */
    undoEdit(): Promise<string>;
    updateAnnotation(index: number, generation: number, json: string): string;
    /**
     * 批量设置实例 flags：`payload` 是 little-endian 的 `(index: u32, flags: u32)` 定长记录。
     *
     * 编辑会话锁定/解锁会改掉整个文档的实例 flags。这条路径不经过 `updateInstances` 的
     * JSON（10 万条对象），也不走逐槽的 refit/背面/CAD 映射校验：flags 不改变包围盒与
     * region，直接重写 SoA flags 区里覆盖到的连续段并重绘一帧。
     */
    updateInstanceFlagsBinary(payload: Uint8Array): Promise<string>;
    /**
     * 合并提交一帧内的实例变换与 flags；全部输入预检后只同步、上传并绘制一次。
     */
    updateInstances(json: string): Promise<string>;
    /**
     * 标注完整 GPU 校验（含 R6 绘制与 ID 拾取）。
     */
    validateAnnotations(): Promise<string>;
    /**
     * 用当前 CPU 权威场景做一次完整 GPU 校验，返回报告 JSON。
     */
    validateScene(): Promise<string>;
    viewCount(): number;
}

export function createCadBinaryModelRenderer(canvas: HTMLCanvasElement, scene_bytes: Uint8Array, chunk_bytes: number, stream_chunk_bytes: number, view: Float32Array, validation_mode: string, render_path: string, memory_budget_mib: number, geometry_budget_mib: number, fov_degrees: number): Promise<WebModel>;

/**
 * 与 `createCadBinaryModelRenderer` 相同，并附带贴图载荷：`textures_json` 给出
 * 每个材质的贴图引用（与调色板同序），`texture_bytes` 是拼接后的 PNG/JPEG 字节。
 */
export function createCadBinaryModelRendererWithTextures(canvas: HTMLCanvasElement, scene_bytes: Uint8Array, textures_json: string, texture_bytes: Uint8Array, chunk_bytes: number, stream_chunk_bytes: number, view: Float32Array, validation_mode: string, render_path: string, memory_budget_mib: number, geometry_budget_mib: number, fov_degrees: number): Promise<WebModel>;

export function createCadModelRenderer(canvas: HTMLCanvasElement, scene_json: string, chunk_bytes: number, stream_chunk_bytes: number, view: Float32Array, validation_mode: string, render_path: string, memory_budget_mib: number, geometry_budget_mib: number, fov_degrees: number): Promise<WebModel>;

export function createModelRenderer(canvas: HTMLCanvasElement, bytes: Uint8Array, instances: number, chunk_bytes: number, view: Float32Array, stream_chunk_bytes: number, validation_mode: string, render_path: string, memory_budget_mib: number, explode: number, geometry_budget_mib: number, geometry_reserve_mib: number, fov_degrees: number): Promise<WebModel>;

export function createStreamingModelRenderer(canvas: HTMLCanvasElement, manifest: Uint8Array, chunk_id: number, chunk: Uint8Array, view: Float32Array, stream_chunk_bytes: number, resident_budget_mib: number, fov_degrees: number): Promise<WebModel>;

export function exportCadBinaryStreamDirectory(scene_bytes: Uint8Array, chunk_bytes: number, geometry_budget_mib: number): any;

export function install_panic_diagnostics(): void;

export function probeDataVersion(): string;

export function probeReportMarkdown(json: string): string;

export function renderModel(bytes: Uint8Array, instances: number, chunk_bytes: number, yaw: number, pitch: number, distance: number, validate_reference: boolean): Promise<any>;

export function runProbe(iterations: number, warmup: number, record_count: number, width: number, height: number, user_agent: string, power_state: string): Promise<string>;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_streampartsplan_free: (a: number, b: number) => void;
    readonly __wbg_streampartswriter_free: (a: number, b: number) => void;
    readonly __wbg_webmodel_free: (a: number, b: number) => void;
    readonly createCadBinaryModelRenderer: (a: any, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => any;
    readonly createCadBinaryModelRendererWithTextures: (a: any, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number) => any;
    readonly createCadModelRenderer: (a: any, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => any;
    readonly createModelRenderer: (a: any, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number) => any;
    readonly createStreamingModelRenderer: (a: any, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => any;
    readonly exportCadBinaryStreamDirectory: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly install_panic_diagnostics: () => void;
    readonly probeDataVersion: () => [number, number];
    readonly probeReportMarkdown: (a: number, b: number) => [number, number, number, number];
    readonly renderModel: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => any;
    readonly runProbe: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => any;
    readonly streampartsplan_new: (a: number) => [number, number, number];
    readonly streampartsplan_partCount: (a: number) => number;
    readonly streampartsplan_partOrder: (a: number) => any;
    readonly streampartsplan_reserve: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly streampartswriter_append: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly streampartswriter_chunkCount: (a: number) => number;
    readonly streampartswriter_finish: (a: number) => [number, number, number];
    readonly streampartswriter_geometryCount: (a: number) => number;
    readonly streampartswriter_instanceCount: (a: number) => number;
    readonly streampartswriter_new: (a: number, b: number) => [number, number, number];
    readonly streampartswriter_partCount: (a: number) => number;
    readonly streampartswriter_partOrder: (a: number) => any;
    readonly streampartswriter_peakRetainedChunkPayloadBytes: (a: number) => number;
    readonly streampartswriter_peakRetainedChunkReservedBytes: (a: number) => number;
    readonly streampartswriter_retainedChunkPayloadBytes: (a: number) => number;
    readonly streampartswriter_sealedBytes: (a: number) => number;
    readonly streampartswriter_sealedChunks: (a: number) => number;
    readonly streampartswriter_setCadIdSink: (a: number, b: any) => [number, number];
    readonly streampartswriter_setGeometryBudgetBytes: (a: number, b: number) => [number, number];
    readonly streampartswriter_setMetadataSink: (a: number, b: any) => [number, number];
    readonly streampartswriter_sourceGeometryCount: (a: number) => number;
    readonly webmodel_addAnnotation: (a: number, b: number, c: number) => [number, number, number, number];
    readonly webmodel_addView: (a: number, b: any) => [number, number, number];
    readonly webmodel_annotationStats: (a: number) => any;
    readonly webmodel_annotationSummary: (a: number) => [number, number, number, number];
    readonly webmodel_applyCadPatch: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly webmodel_cadEntityInstances: (a: number) => [number, number, number, number];
    readonly webmodel_cadSelectionStats: (a: number) => [number, number];
    readonly webmodel_cadSelections: (a: number) => [number, number];
    readonly webmodel_clearTransientScene: (a: number, b: number) => [number, number];
    readonly webmodel_deferStreamingCapacity: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly webmodel_deferStreamingChunk: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly webmodel_draw: (a: number, b: number, c: number, d: number) => any;
    readonly webmodel_drawComputeOnly: (a: number, b: number, c: number, d: number) => any;
    readonly webmodel_editStats: (a: number) => [number, number];
    readonly webmodel_flushEdits: (a: number) => any;
    readonly webmodel_focusChunk: (a: number, b: number) => [number, number];
    readonly webmodel_forceDeviceLoss: (a: number) => void;
    readonly webmodel_highlightInstance: (a: number, b: number, c: number) => any;
    readonly webmodel_instancePosition: (a: number, b: number) => [number, number, number, number];
    readonly webmodel_listAnnotations: (a: number) => [number, number];
    readonly webmodel_listMaterials: (a: number) => [number, number];
    readonly webmodel_loadStreamingChunk: (a: number, b: number, c: number, d: number) => any;
    readonly webmodel_moveInstance: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly webmodel_nextStreamingChunk: (a: number, b: number) => [number, number, number, number];
    readonly webmodel_pan: (a: number, b: number, c: number, d: number) => void;
    readonly webmodel_pick: (a: number, b: number, c: number) => any;
    readonly webmodel_pickCandidates: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly webmodel_pickWithMode: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly webmodel_prepareView: (a: number, b: number, c: number, d: number) => [number, number];
    readonly webmodel_readStats: (a: number) => any;
    readonly webmodel_reconfigureSurface: (a: number) => void;
    readonly webmodel_recoverDevice: (a: number) => any;
    readonly webmodel_redoEdit: (a: number) => any;
    readonly webmodel_redraw: (a: number) => any;
    readonly webmodel_redrawSelectionView: (a: number, b: number) => any;
    readonly webmodel_redrawView: (a: number, b: number) => any;
    readonly webmodel_removeAnnotation: (a: number, b: number, c: number) => [number, number, number, number];
    readonly webmodel_removeInstance: (a: number, b: number) => any;
    readonly webmodel_removeView: (a: number, b: number) => [number, number];
    readonly webmodel_replaceCadBinaryScene: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly webmodel_replaceCadBinarySceneWithTextures: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly webmodel_replaceCadScene: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly webmodel_replaceStreamingScene: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
    readonly webmodel_resetPan: (a: number) => void;
    readonly webmodel_resize: (a: number, b: number, c: number) => any;
    readonly webmodel_sceneInfo: (a: number) => [number, number];
    readonly webmodel_sectionState: (a: number) => [number, number];
    readonly webmodel_setAnalysis: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly webmodel_setAnnotations: (a: number, b: number, c: number) => [number, number, number, number];
    readonly webmodel_setBackgroundTransparent: (a: number, b: number) => void;
    readonly webmodel_setCadSelections: (a: number, b: number, c: number) => [number, number, number, number];
    readonly webmodel_setCamera: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number];
    readonly webmodel_setDisplayMode: (a: number, b: number) => void;
    readonly webmodel_setEdgeColor: (a: number, b: number, c: number, d: number) => [number, number];
    readonly webmodel_setEdgeCullPixels: (a: number, b: number) => void;
    readonly webmodel_setEdgeWidth: (a: number, b: number) => void;
    readonly webmodel_setHighlightColors: (a: number, b: number, c: number) => [number, number];
    readonly webmodel_setInstanceTransform: (a: number, b: number, c: number, d: number, e: number, f: number) => any;
    readonly webmodel_setMaterial: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly webmodel_setMsaa: (a: number, b: number) => [number, number];
    readonly webmodel_setPickCone: (a: number, b: number) => void;
    readonly webmodel_setRenderScale: (a: number, b: number) => [number, number];
    readonly webmodel_setSection: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly webmodel_setTransientScene: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
    readonly webmodel_setViewCamera: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number];
    readonly webmodel_setViewOrthographicCamera: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number];
    readonly webmodel_statsJson: (a: number) => [number, number];
    readonly webmodel_undoEdit: (a: number) => any;
    readonly webmodel_updateAnnotation: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly webmodel_updateInstanceFlagsBinary: (a: number, b: number, c: number) => any;
    readonly webmodel_updateInstances: (a: number, b: number, c: number) => any;
    readonly webmodel_validateAnnotations: (a: number) => any;
    readonly webmodel_validateScene: (a: number) => any;
    readonly webmodel_viewCount: (a: number) => number;
    readonly wasm_bindgen_dac1bbe17b7ddd8d___convert__closures_____invoke___js_sys_19083a7a31dfa9ad___Function_fn_wasm_bindgen_dac1bbe17b7ddd8d___JsValue_____wasm_bindgen_dac1bbe17b7ddd8d___sys__Undefined___js_sys_19083a7a31dfa9ad___Function_fn_wasm_bindgen_dac1bbe17b7ddd8d___JsValue_____wasm_bindgen_dac1bbe17b7ddd8d___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_dac1bbe17b7ddd8d___convert__closures_____invoke___wasm_bindgen_dac1bbe17b7ddd8d___JsValue__core_d941ad8722425d2e___result__Result_____wasm_bindgen_dac1bbe17b7ddd8d___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac1bbe17b7ddd8d___convert__closures_____invoke___wasm_bindgen_dac1bbe17b7ddd8d___sys__JsNullable_wgpu_5c5cbce1ec808efb___backend__webgpu__webgpu_sys__gen_GpuError__GpuError___core_d941ad8722425d2e___result__Result_____wasm_bindgen_dac1bbe17b7ddd8d___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac1bbe17b7ddd8d___convert__closures_____invoke___wasm_bindgen_dac1bbe17b7ddd8d___sys__JsNullable_wgpu_5c5cbce1ec808efb___backend__webgpu__webgpu_sys__gen_GpuError__GpuError___core_d941ad8722425d2e___result__Result_____wasm_bindgen_dac1bbe17b7ddd8d___JsError___true__111: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac1bbe17b7ddd8d___convert__closures_____invoke___wasm_bindgen_dac1bbe17b7ddd8d___sys__JsNullable_wgpu_5c5cbce1ec808efb___backend__webgpu__webgpu_sys__gen_GpuError__GpuError___core_d941ad8722425d2e___result__Result_____wasm_bindgen_dac1bbe17b7ddd8d___JsError___true__112: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_dac1bbe17b7ddd8d___convert__closures_____invoke___wgpu_5c5cbce1ec808efb___backend__webgpu__webgpu_sys__gen_GpuDeviceLostInfo__GpuDeviceLostInfo______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_dac1bbe17b7ddd8d___convert__closures_____invoke___wgpu_5c5cbce1ec808efb___backend__webgpu__webgpu_sys__gen_GpuDeviceLostInfo__GpuDeviceLostInfo______true__110: (a: number, b: number, c: any) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
