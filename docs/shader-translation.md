# Shader translation: any AIR, in the page

Apps' shaders reach the host as AIR (Metal's LLVM bitcode): in system and downloaded metallibs, from `newLibraryWithSource` (the guest's own
Metal compiler makes AIR) and from function stitching. One program translates all of it: `airwgsl_js.wasm` (third_party/AirWgsl with our
patches, AGPL-3.0-only, behind the MIT wrapper gpu/metal2webgpu/airwgsl-js). 2.98 MB, 0.81 MB gzipped. It runs in the page and under Node.

## Two paths, one code

- **On the fly** (always there): a pipeline's modules (its stages and the functions linked into them) → link by name → specialize
  (function constants) → static initializers → inline → SROA, mem2reg, constant folding, dead code (`src/passes`) → WGSL (`src/wgsl`).
  Boot 11, Node: 590 translations, 14.6 ms each on average.
- **Cache** of the same code's output: key = hash of the module (so its source id: commit, tree, patches, table, wrapper), the request (pipeline
  state, bindings, formats, constants, the host's features and limits) and the AIR bytes. Filled by use (IndexedDB in the page, a directory under
  Node) and by a pack (`scan/pretranslate.mjs`); `pretranslate.mjs --check` says what a pack would have served. The pack holds WGSL made from
  Apple's shaders: made on the user's Mac, never served. Nothing depends on it.

**Where the time goes** (boot 11, 60 min): translation 8.6 s. `pipelineMs` (111.9 s) is not a cost of that size: it sums, over 977 pipelines, the
wall time from `create*PipelineAsync` to its promise, which overlap and include waiting for the event loop. What the guest waited is
`pipelineWaitMs`: 22.1 s in 777 waits, 28 ms each: the browser's (Dawn's) pipeline compilation at first use. So the cache of translations saves at
most the first 8.6 s; first-use stalls need the *pipelines* early: recipes (key + state) of earlier runs are compiled at start
(`warm`, 200 of them in that boot), which helps where the recipes are the same. Creation is asynchronous already; the stall is that a draw needs its
pipeline. Chrome keeps compiled pipelines on disk between visits (not under our control, not measured here); Node's Dawn does not.

## A separate bitcode-to-bitcode step?

Wanted for including the pass elsewhere. What it would take: AirWgsl reads bitcode and has the IR and the passes (AGPL); it has no bitcode
writer, and an independent step under MIT needs its own reader, IR, passes and writer, or LLVM's (Apache-2.0; `opt` with
the needed passes built for wasm is tens of MB, not built here). What it would give: no coverage (the passes run already, on the
whole pipeline), and little time (the 14.6 ms include them; function constants come at run time, so folding and dead-code removal
must run then in any case; only reading and inlining could be saved). Not built; proposed only if another consumer appears. The passes are in their own files
(`src/passes/`, ours: `visible.rs`), which is the boundary a package would have.

Needs the whole pipeline: function constants, linked functions, vertex/fragment interfaces, bound texture formats. These are known when the
first draw is made, so that is when a pipeline is translated.

## Coverage against the language

`gpu/metal2webgpu/language/table.mjs`: every builtin × value type × form of MSL 3.1 (upstream's generator), compiled by the Mac's runtime
compiler, translated, and run on real Metal and on ours. Gate: `table.tsv` may not get worse. And by weight: `scan/scan.sh`, every function of every
metallib of macOS 26.6.2, `baseline.tsv`.

Latest full run (2026-11-30, 25G83, M-series Mac): 47387 forms, 15098 of them MSL (the compiler takes them).

| state | forms | |
|---|---|---|
| exact | 9057 | bytes equal to real Metal |
| close | 514 | every element within 64 units in the last place of Metal's (half: 6), or 2^-20 (half 2^-10; a texel filtered in the shader 2^-12); `table.tsv` has the most of each row (`ulp=`): over 12 only for determinant, sinh, cosh, one packed format read and filtered border texels |
| bounded | 40 | not near Metal's result, which is a fast formula's: ours is within 4 units of the true value (half 1; refract of half 4 of its terms). tanh, tan, asinh, acosh of large arguments (Metal: NaN or noise), sRGB decoding (Metal: 2e-4 off), ulong2..4 to bool (Metal: always 0) |
| approximate | 1 | anisotropy with the nearest mipmap level, below |
| differ | 0 | |
| translated | 824 | valid WGSL, not run: 712 SIMD and quad shuffles, broadcasts and votes in fragment functions (which pixel is which lane is not stated), 48 `is_null_texture` of multisampled arrays (such textures are refused), and functions of other shapes (several buffers, vertex functions, tessellation) |
| refused | 4572 | below |
| Metal refuses, aborts | 90 | no pipeline on the Mac either |

What the first run called "differ" (139), by cause. Not defined by MSL, now run as defined (the tool rewrites the form): bit ranges past the width (49),
threads that read what others write or uninitialized threadgroup memory (28), the fourth lane of a vector of three (4). Metal's formula poor: bounded
(36). **Wrong here, fixed**: half sinpi, cospi, tanpi, exp10 (up to 33 units: the multiplication by pi was in half), pow of a negative base with a fractional
exponent and of 0 to the 0. And what the first run's comparison hid (integers compared as floats) or did not run: **samplers that are not mipmapped
sampled mipmaps** (every app's default sampler, on textures with levels); integer textures never left level 0 except by `level()`; border colors were
zero; a sampler's compare function was bound where nothing compares, and "always" missing where it does; multisampled array textures took their whole batch with them.

Approximate, drawn and counted (a note in the report): a sampler with anisotropy and the nearest mipmap level (QuartzCore uses one). WebGPU's anisotropy needs linear levels, so
it is isotropic here: equal unless a pixel's footprint is longer one way, then the level of the longer axis.

Shape of support of what is refused (a capability that is not offered is answered no: M2W_CAPS, `tests/gpu/caps.test.mjs`):

| refused as | forms | shape | |
|---|---|---|---|
| simd-quad-functions, simdgroup-matrix | 63 | functions exact (below); matrices not offered | `simd_is_helper_thread` has no WGSL form; `simdgroup_matrix` is Apple7 and later, not offered |
| texture-above-family | 1508 | exact for r32 read_write; else emulated | WebGPU read-write storage: r32 always, more with texture-formats-tier2; ms arrays not expressible. Answered no |
| imageblock-tile | 1508 | not expressible | tile memory; Apple families only, which are not offered |
| texture-fence | 372 | exact | a storage barrier; follows read_write |
| bfloat | 336 | emulated | bit operations on u32; cheap; answered no |
| texture-atomic | 144 | not expressible on textures | would need buffers behind; not offered |
| texture-buffer, texture-null, texture-lod-query, texture-min-lod-clamp | 348 | emulated | buffer-backed textures by buffer reads; LOD query by derivatives; min LOD by clamped explicit levels |
| icb-layout | 89 | not expressible | commands encoded by shaders |
| unbounded-pointer-provenance, pointer-in-memory | 45 | emulated | a tag per buffer and an index; not built |
| (argument buffers) | 0 | exact, with a limit | below |
| ray-tracing, mesh-object | 20 | not expressible natively | ray tracing and mesh stages by compute; answered no |
| pack-unpack, atomic-float, atomic-int64, rasterization-rate, others | 40 | mixed | atomic float by compare-exchange; 64-bit atomics not expressible |

By weight (all functions of all 296 metallibs): 12094 of 15180 stage functions translate (10783 before this work, 11133 before argument buffers, 11234 before SIMD-groups, 11670 before function tables, 11917 before run-time texel offsets), `scan/baseline.tsv` has the rest by kind.

**Not expressible in WebGPU: unoffered, refused, and no object of it** (`tests/gpu/caps.test.mjs` checks all three columns against the built plugin and the translator)

| | what a query says | shaders | objects |
|---|---|---|---|
| ray tracing | `supportsRaytracing`, `FromRender` 0; structure sizes 0 | refused | acceleration structures, intersection tables: nil |
| mesh, object shaders | `supportsMeshShaders` 0, no Metal3, no Apple7 | refused | mesh pipelines: nil with an error, handlers called |
| tile shaders, imageblocks | `supportsTileShaders`, `supportsImageBlocks` 0, no Apple4 | refused | tile pipelines: nil with an error, handlers called |
| sparse textures, placement sparse | `supportsSparseTextures`, `supportsPlacementSparse` 0, tile sizes 0 | `sparse_sample` translates (everything is resident) | sparse heaps: nil |
| 64-bit atomics | no Apple8 | refused | |
| vertex amplification, rasterization rate maps | counts 1 and none | refused | rate maps: nil |
| counter sampling | none, no counter sets | | sample buffers: nil with an error |
| commands encoded by shaders | Common2 and Mac2 imply it: **no query can deny it** | refused | indirect command buffers: nil |
| dynamic libraries, residency sets, I/O queues, log states, Metal 4 objects | 0 where there is a query | | nil with an error |

Framebuffer fetch draws a primitive at a time with a copy before each, 55 microseconds here: exact at any geometry, up to 65536 primitives in a draw.

**SIMD-groups** are WebGPU subgroups where the host's are 32 wide: the width the guest's pipelines state (`threadExecutionWidth`), and what much
code assumes. That is Apple silicon (Dawn says 4 to 32 there and makes 32), or an adapter with no other width. Elsewhere the feature is not requested and the
functions are refused loudly: documented, since `Mac2` implies them and no query can deny them. Operations act on the active threads as in Metal (WGSL's uniformity
diagnostic is off); quads are lanes four by four; shuffles by an inactive or out-of-range lane are undefined in both. Sums of floats are in the host's order. 2120 forms equal real Metal, 41 close, 1 bounded, none differ.

**Function tables** (`passes::tables`): a table is memory, its size and then 1 + each function's place among the stage's linked functions; a call through an entry is a
switch over the linked functions of its type, inlined (the pipeline states the known set: MTLLinkedFunctions). An entry that names no linked function of the type gives zero
(undefined in Metal). Tables bound, in argument buffers, and passed to functions work and equal real Metal (`tests/gpu/tables.test.mjs`); the guest has the objects
(`M2WFunctionTable`). Not offered yet (`supportsFunctionPointers` 0): no boot has shown it, and CoreImage chooses 300 uber shaders by the answer. A function that
reaches itself through a table is refused (inlining), as is a function pointer kept in memory.

**Argument buffers** (both tiers' code; `argumentBuffersSupport` says tier 1). A handle in one is 8 bytes of guest memory: a buffer's `gpuAddress`, a
texture's or sampler's object id. The translator (`passes::arguments`) makes each handle a stage loads an argument of its own and gives the path
to it (buffer, offsets, through pointers); the host follows the path in guest memory at each draw or dispatch (what the GPU wrote there first goes
back to memory) and binds what it finds. `MTLArgumentEncoder` (by function or by descriptors) lays out as real Metal does
(`guest/m2w_args.h`). An array indexed at run time (one index, or one over structs and one into each) becomes one binding per element present and a
choice by the index: up to 128 elements, and no more than the device binds in a stage (`maxSampledTexturesPerShaderStage` and the like); more is a
loud drop of the draw. Not expressible: a pointer made from an integer, a pointer the shader stores to device memory, commands and pipeline states
in argument buffers (indirect command buffers), a pointer chased through a run-time-indexed element. `tests/gpu/arguments.test.mjs` is the gate against real Metal.

**A refused shader** is a drop with its saved request and batch (`drops/`, `refused/`). A software path for one draw exists in principle: AirWgsl's own
interpreter runs AIR (it is what the refinement check uses), so a refused compute kernel or fragment function could be run per thread on the CPU over
read-back memory: thousands of times slower than the GPU, needs a rasterizer for draws, textures and samplers in software. Not built.

Two refusals seen in macOS Studio (SecurityAgent's `custom_effect_fragment` and `mask_color_fragment`) are lifted by
`third_party/AirWgsl/patches/0014-pointer-slots-early-tests-discard.patch`, and both still throw inside the translator before any WebGPU call when
the proof fails (a dropped draw, counted in `st.n.droppedDraws`, as before):
- `store ptr: [compiler:pointer-in-memory]` (`src/wgsl/emit.rs`, `dead_pointer_slot`): the shader stores a texture handle into a field of a
  function-local object (`RB::Layer`) and never reads that field. The store is dropped when the destination is an `alloca` reached by GEPs, every
  use of the alloca is a GEP, load or store, and no load overlaps the 8 stored bytes. A read of those bytes, or the address passed on, is still refused.
- `early_fragment_tests` with `air.discard_fragment` (`src/stage/fragment.rs`, `depth_stencil_unobservable`): lowered when the pass has no depth or
  stencil attachment, or when the request says `depth_stencil_writes: false` (`host/gpu.mjs`, `depthStencilWrites`: the draw's depth-stencil state
  writes no depth and applies no stencil operation but keep). Metal's early tests and WebGPU's late ones differ for a discarding function only in
  a depth or stencil write (or a stencil operation) a discarded fragment makes in Metal and not in WebGPU, so a draw that has none is exact. A draw
  that can write (or one whose request does not say) is still refused. Not covered either way: occlusion queries (Metal counts a fragment that passed
  the early tests and then discarded). `tests/gpu/refused-shaders.test.mjs` holds both.
