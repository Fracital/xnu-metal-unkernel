# AirWgsl, vendored

AIR (Metal's shader bitcode) to WGSL. AGPL-3.0-only (`upstream/LICENSE`, `upstream/NOTICE`), and so are the patches here.
Nothing outside this directory contains its code; `gpu/metal2webgpu/airwgsl-js` (ours, MIT) links it into
`airwgsl_js.wasm`, which is AGPL-3.0-only as a whole and is served with its complete source (`deploy/build-site.sh`).

| | |
|---|---|
| upstream | https://github.com/BrowserPorts/AirWgsl |
| commit | 16e99622d3523693afd9541c1c9b90bb6962b0b1 (2026-11-20; `main`'s head on 2026-11-30) |
| git tree | 67df8e651dad6d81783cc352fab1ac9048aa281e (`airwgsl-js/source.sh` refuses any other content of `upstream/`) |

- `upstream/`: that commit's files, unmodified.
- `patches/`: ours, applied in name order, each one subject.
  - `0001-macos26.patch` macOS 26's AIR (metadata, names)
  - `0002-gaps.patch` what QuartzCore's shaders needed (constants by name, removed arguments, texture calls)
  - `0003-host-math-formats-filtering.patch` the host's arithmetic, pixel formats, filtering by fetches, constant globals
  - `0004-aggregates-and-single-slices.patch` passes: extractvalue folds, SROA of an object accessed as one type
  - `0005-linked-visible-functions.patch` `src/passes/visible.rs`: functions linked into a stage by name (the pipeline's
    linked functions; `link.rs` brings a linked module's constant samplers along)
  - `0006-accept-stitched-hash-unused.patch` stitched modules' signature, HASH as an identity, attributes nothing reads
  - `0007-native-write-rounding.patch` float writes to half-float textures round as Apple silicon does
  - `0008-argument-buffers.patch` `src/passes/arguments.rs`: the handles a stage loads from argument buffers as arguments of
    their own, with the path to each; a shader whose reflection cannot be made is not refused for it
  - `0009-half-functions-pow.patch` half sinpi, cospi, tanpi, exp10, log10 by single precision; pow of a negative base or of nothing
  - `0010-integer-levels-borders-anisotropy.patch` integer textures' level of detail, mirrored clamping and border colors, filter
    weights as Apple silicon's, anisotropic samplers with a nearest filter refused
  - `0011-simd-groups.patch` `src/sync/subgroup.rs`: SIMD-group and quad-group functions and attributes by WGSL's subgroups
  - `0012-function-tables.patch` `src/passes/tables.rs`: calls through visible function tables as switches over the linked functions
  - `0013-run-time-offsets.patch` texel offsets computed at run time move the coordinates (or the fetched texel), where one level is sampled
  - `0014-pointer-slots-early-tests-discard.patch` a pointer stored into a local object nothing reads back is dropped; early fragment tests with a discard where depth and stencil cannot show the order (`depth_stencil_writes`)
- `intrinsics.toml`: the table of `air.*` names and their families that `upstream/build.rs` asks for, made by
  `gpu/metal2webgpu/tools/intrinsics_table.py` from `upstream/tables/gen/families.toml` and the names in macOS's metallibs.

Change: edit a tree of `airwgsl-js/source.sh`, write the difference as a new patch (or into the one it belongs to),
`airwgsl-js/default.sh`. The module carries an id of commit, tree, patches, table and `lib.rs` (`source-id.mjs`).

Update: replace `upstream/` by `git archive` of a newer commit, set AIRWGSL_REV and AIRWGSL_TREE in `source.sh`, make the
patches apply. Upstream takes no pull requests or issues (its README): nothing is sent there.
