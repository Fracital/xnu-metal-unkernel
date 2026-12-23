//! AirWgsl behind a tiny C ABI for JavaScript (host/gpu.mjs): JSON in, JSON out.
//!
//!   m2w_alloc(n) -> ptr, m2w_free(ptr, n)
//!   m2w_metallib(ptr, len) -> result   [{name, type (MTLFunctionType), off, len}] (module ranges in the metallib)
//!   m2w_compile(json, jlen, blob, blen) -> result
//!   m2w_arguments(json, jlen, blob, blen) -> result   the argument buffers of a compile request's stages: [{stage, buffers:
//!                                             declared layouts, paths: where the handles the stage uses are}]
//!   m2w_probe(), m2w_probe_result(ptr, len)   the self-test of the host's f32 arithmetic ("math", "fast_math" in requests)
//!   m2w_source()                              what the module is built from
//!   m2w_result_ptr(), m2w_result_len()  the last result's UTF-8 JSON
//!
//! The compile request names modules as ranges of `blob` (the host concatenates the metallib modules a pipeline
//! uses) plus the pipeline state and the bindings of the draw or dispatch; the reply carries AirWgsl's WGSL, binding
//! layout and pass plans, or its refusal.
use std::sync::Arc;

use airwgsl::api::*;
use airwgsl::num::{NativeRounding, Rounding, selftest};
use serde_json::{Value, json};

static mut RESULT: Vec<u8> = Vec::new();

fn set_result(v: Value) -> u32 {
    let s = v.to_string().into_bytes();
    let n = s.len() as u32;
    unsafe { RESULT = s };
    n
}

/// What the module was built from (build.rs; source-id.mjs compares it with the checkout).
#[unsafe(no_mangle)]
pub extern "C" fn m2w_source() -> u32 {
    set_result(json!(env!("AIRWGSL_JS_SOURCE")))
}

#[unsafe(no_mangle)]
pub extern "C" fn m2w_alloc(n: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(n.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `p` and `n` from `m2w_alloc`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn m2w_free(p: *mut u8, n: usize) {
    unsafe { drop(Vec::from_raw_parts(p, 0, n.max(1))) };
}

#[unsafe(no_mangle)]
pub extern "C" fn m2w_result_ptr() -> *const u8 {
    #[allow(static_mut_refs)]
    unsafe {
        RESULT.as_ptr()
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn m2w_result_len() -> usize {
    #[allow(static_mut_refs)]
    unsafe {
        RESULT.len()
    }
}

fn slice<'a>(p: *const u8, n: usize) -> &'a [u8] {
    if n == 0 { &[] } else { unsafe { std::slice::from_raw_parts(p, n) } }
}

/// # Safety
/// `p` points at `n` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn m2w_metallib(p: *const u8, n: usize) -> u32 {
    let data = slice(p, n);
    // a bare metallib, or one inside a container (a serialized MTLDynamicLibrary: a fat file with AIR slices)
    let parsed = airwgsl::parse_metallib(data).or_else(|e| {
        airwgsl::mtlb::embedded_metallibs(data, &[]).into_iter().next().map(|(_, m)| m).ok_or(e)
    });
    set_result(match parsed {
        Ok(lib) => {
            let base = data.as_ptr() as usize;
            let fns: Vec<Value> = lib
                .functions
                .iter()
                .filter(|f| f.alias_of.is_none())
                .map(|f| {
                    let (off, len) = f.module.map(|m| (m.as_ptr() as usize - base, m.len())).unwrap_or((0, 0));
                    // metallib function types: vertex 0, fragment 1, compute 2 -> MTLFunctionType 1, 2, 3
                    json!({"name": f.name, "type": f.function_type as u64 + 1, "off": off, "len": len})
                })
                .collect();
            json!({"ok": true, "functions": fns})
        }
        Err(e) => json!({"ok": false, "error": format!("{e:?}")}),
    })
}

fn u(v: &Value, k: &str, d: u64) -> u64 {
    v.get(k).and_then(Value::as_u64).unwrap_or(d)
}
fn b(v: &Value, k: &str, d: bool) -> bool {
    v.get(k).and_then(Value::as_bool).unwrap_or(d)
}
fn arr<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map(|a| a.as_slice()).unwrap_or(&[])
}

fn stage(s: &str) -> MetalStage {
    match s {
        "vertex" => MetalStage::Vertex,
        "fragment" => MetalStage::Fragment,
        "tile" => MetalStage::Tile,
        _ => MetalStage::Kernel,
    }
}
fn stage_name(s: MetalStage) -> &'static str {
    match s {
        MetalStage::Vertex => "vertex",
        MetalStage::Fragment => "fragment",
        MetalStage::Kernel => "kernel",
        MetalStage::Tile => "tile",
    }
}

fn texture_slot(t: &Value) -> TextureSlot {
    TextureSlot {
        index: u(t, "index", 0),
        texture_type: u(t, "texture_type", 2),
        pixel_format: u(t, "pixel_format", 80),
        sample_count: u(t, "sample_count", 1),
        swizzle: [2, 3, 4, 5],
        mipmap_level_count: u(t, "mips", 1),
    }
}
fn sampler_slot(s: &Value) -> SamplerSlot {
    let a = arr(s, "address");
    let am = |i: usize| a.get(i).and_then(Value::as_u64).unwrap_or(0);
    SamplerSlot {
        index: u(s, "index", 0),
        min_filter: u(s, "min", 0),
        mag_filter: u(s, "mag", 0),
        mip_filter: u(s, "mip", 0),
        address_modes: [am(0), am(1), am(2)],
        border_color: u(s, "border", 0),
        normalized_coordinates: b(s, "normalized", true),
        compare_function: u(s, "compare", 0),
        max_anisotropy: u(s, "anisotropy", 1),
        lod_min_clamp: s.get("lod_min").and_then(Value::as_f64).unwrap_or(0.0) as f32,
        lod_max_clamp: s.get("lod_max").and_then(Value::as_f64).unwrap_or(f32::MAX as f64) as f32,
        lod_average: false,
    }
}

fn request(j: &Value, blob: &[u8]) -> Result<(Vec<AirModule>, PipelineDesc), String> {
    let mut modules = Vec::new();
    for m in arr(j, "modules") {
        let (off, len) = (u(m, "off", 0) as usize, u(m, "len", 0) as usize);
        let bc = blob.get(off..off + len).ok_or("module range outside the blob")?;
        let entry = m.get("function").and_then(Value::as_str).map(|f| EntryPoint {
            // a linked visible function ("link": the name the stage refers to it by, "stage"): airwgsl::passes::visible::FUNCTION_TYPE_VISIBLE
            function: match m.get("link").and_then(Value::as_str) {
                Some(name) => format!("{f}\u{1f}{name}\u{1f}{}", u(m, "stage", 2)),
                None => f.to_string(),
            },
            function_type: if m.get("link").is_some() { airwgsl::passes::visible::FUNCTION_TYPE_VISIBLE } else { u(m, "function_type", 3) },
            // MTLFunctionConstantValues the guest set: {index, data_type, value: [bytes], name?}
            constants: arr(m, "constants")
                .iter()
                .map(|c| FunctionConstant {
                    index: u(c, "index", 0),
                    name: c.get("name").and_then(Value::as_str).map(str::to_string),
                    data_type: u(c, "data_type", 0),
                    value: arr(c, "value").iter().map(|b| b.as_u64().unwrap_or(0) as u8).collect(),
                })
                .collect(),
        });
        let mut hash = [0u8; 32];
        hash[..8].copy_from_slice(&(off as u64).to_le_bytes());
        hash[8..16].copy_from_slice(&(len as u64).to_le_bytes());
        modules.push(AirModule { hash, bitcode: Arc::from(bc), entry });
    }
    let bindings = arr(j, "bindings")
        .iter()
        .map(|s| StageBindings {
            stage: stage(s.get("stage").and_then(Value::as_str).unwrap_or("kernel")),
            buffers: arr(s, "buffers")
                .iter()
                .map(|i| BufferSlot { index: i.as_u64().unwrap_or(0), alias_group: None, also_vertex_or_index_buffer: false })
                .collect(),
            textures: arr(s, "textures").iter().map(texture_slot).collect(),
            samplers: arr(s, "samplers").iter().map(sampler_slot).collect(),
            argument_buffers: Vec::new(),
        })
        .collect();
    let kind = match j.get("kind").and_then(Value::as_str).unwrap_or("compute") {
        "render" => {
            let colors = arr(j, "colors")
                .iter()
                .map(|c| ColorAttachment {
                    pixel_format: u(c, "pixel_format", 0),
                    blending_enabled: b(c, "blending", false),
                    rgb_blend_operation: u(c, "rgb_op", 0),
                    alpha_blend_operation: u(c, "alpha_op", 0),
                    source_rgb_blend_factor: u(c, "src_rgb", 1),
                    destination_rgb_blend_factor: u(c, "dst_rgb", 0),
                    source_alpha_blend_factor: u(c, "src_alpha", 1),
                    destination_alpha_blend_factor: u(c, "dst_alpha", 0),
                    write_mask: u(c, "write_mask", 15),
                })
                .collect();
            let vd = j.get("vertex_descriptor").map(|v| VertexDescriptor {
                layouts: arr(v, "layouts")
                    .iter()
                    .map(|l| VertexBufferLayout {
                        stride: u(l, "stride", 0),
                        step_function: u(l, "step_function", 1),
                        step_rate: u(l, "step_rate", 1),
                    })
                    .collect(),
                attributes: arr(v, "attributes")
                    .iter()
                    .map(|a| VertexAttribute {
                        format: u(a, "format", 0),
                        offset: u(a, "offset", 0),
                        buffer_index: u(a, "buffer_index", 0),
                    })
                    .collect(),
            });
            PipelineKind::Render(RenderState {
                vertex_descriptor: vd,
                color_attachments: colors,
                depth_attachment_pixel_format: u(j, "depth_format", 0),
                stencil_attachment_pixel_format: u(j, "stencil_format", 0),
                raster_sample_count: u(j, "sample_count", 1),
                alpha_to_coverage_enabled: false,
                alpha_to_one_enabled: false,
                rasterization_enabled: true,
                input_primitive_topology: u(j, "topology_class", 3),
                primitive_type: j.get("primitive_type").and_then(Value::as_u64),
                tessellation: None,
                max_vertex_amplification_count: 1,
                depth_stencil_writes: j.get("depth_stencil_writes").and_then(Value::as_bool),
            })
        }
        _ => {
            let t = arr(j, "threads_per_threadgroup");
            let ti = |i: usize| t.get(i).and_then(Value::as_u64).unwrap_or(1);
            PipelineKind::Compute(ComputeState {
                threads_per_threadgroup: [ti(0), ti(1), ti(2)],
                non_uniform_grid: b(j, "non_uniform_grid", false),
                threadgroup_memory_lengths: arr(j, "threadgroup_memory").iter().filter_map(Value::as_u64).collect(),
                stage_input: None,
            })
        }
    };
    Ok((modules, PipelineDesc { kind, bindings }))
}

fn resource_json(r: &BindingResource) -> Value {
    match r {
        BindingResource::Buffer { ty, has_dynamic_offset, min_binding_size } => json!({"kind": "buffer",
            "type": match ty { BufferBindingType::Uniform => "uniform", BufferBindingType::Storage => "storage",
                BufferBindingType::ReadOnlyStorage => "read-only-storage" },
            "has_dynamic_offset": has_dynamic_offset, "min_binding_size": min_binding_size}),
        BindingResource::Sampler { ty } => json!({"kind": "sampler",
            "type": match ty { SamplerBindingType::Filtering => "filtering",
                SamplerBindingType::NonFiltering => "non-filtering", SamplerBindingType::Comparison => "comparison" }}),
        BindingResource::Texture { sample_type, view_dimension, multisampled } => json!({"kind": "texture",
            "sample_type": match sample_type { TextureSampleType::Float => "float",
                TextureSampleType::UnfilterableFloat => "unfilterable-float", TextureSampleType::Depth => "depth",
                TextureSampleType::Sint => "sint", TextureSampleType::Uint => "uint" },
            "view_dimension": dim(*view_dimension), "multisampled": multisampled}),
        BindingResource::StorageTexture { access, format, view_dimension } => json!({"kind": "storage-texture",
            "access": match access { StorageTextureAccess::WriteOnly => "write-only",
                StorageTextureAccess::ReadOnly => "read-only", StorageTextureAccess::ReadWrite => "read-write" },
            "format": format, "view_dimension": dim(*view_dimension)}),
    }
}
fn dim(d: TextureViewDimension) -> &'static str {
    match d {
        TextureViewDimension::D1 => "1d",
        TextureViewDimension::D2 => "2d",
        TextureViewDimension::D2Array => "2d-array",
        TextureViewDimension::Cube => "cube",
        TextureViewDimension::CubeArray => "cube-array",
        TextureViewDimension::D3 => "3d",
    }
}
fn uniform_json(v: &UniformValue) -> Value {
    match v {
        UniformValue::BaseVertex => json!({"kind": "base_vertex"}),
        UniformValue::BaseInstance => json!({"kind": "base_instance"}),
        UniformValue::ResidualOffset { stage, index } =>
            json!({"kind": "residual_offset", "stage": stage_name(*stage), "index": index}),
        UniformValue::BufferLength { stage, index } =>
            json!({"kind": "buffer_length", "stage": stage_name(*stage), "index": index}),
        other => json!({"kind": format!("{other:?}")}),
    }
}
fn source_json(s: &BindingSource) -> Value {
    match s {
        BindingSource::MetalBuffer { stage, index } => json!({"kind": "buffer", "stage": stage_name(*stage), "index": index}),
        BindingSource::MetalTexture { stage, index } => json!({"kind": "texture", "stage": stage_name(*stage), "index": index}),
        BindingSource::MetalTextureLevel { stage, index, level } =>
            json!({"kind": "texture_level", "stage": stage_name(*stage), "index": index, "level": level}),
        BindingSource::MetalSampler { stage, index } => json!({"kind": "sampler", "stage": stage_name(*stage), "index": index}),
        // the word as text (a JSON number loses bits of a u64 in JavaScript: the address modes among them) and what it
        // says, in MTLSamplerDescriptor's values; lod clamps are binary16 bits
        BindingSource::ConstantSampler { encoding } => {
            let d = airwgsl::air::sampler::decode(*encoding).ok();
            json!({"kind": "constant_sampler", "encoding": encoding.to_string(), "sampler": d.map(|d| json!({
                "min": d.min_filter, "mag": d.mag_filter, "mip": d.mip_filter, "address": d.address_modes,
                "normalized": d.normalized_coordinates, "compare": d.compare_function, "anisotropy": d.max_anisotropy,
                "lod_min_bits": d.lod_min_clamp, "lod_max_bits": d.lod_max_clamp, "border": d.border_color}))})
        }
        BindingSource::Uniforms(block) => json!({"kind": "uniforms", "size": block.size,
            "fields": block.fields.iter().map(|f| json!({"offset": f.offset, "value": uniform_json(&f.value)})).collect::<Vec<_>>()}),
        other => json!({"kind": format!("{other:?}")}),
    }
}

/// How shaders expect each pixel format stored on a host with these features (JSON: names): {value: format or null}.
/// # Safety
/// `p`/`n` point at readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn m2w_formats(p: *const u8, n: usize) -> u32 {
    let mut host = HostCaps::default();
    if let Ok(Value::Array(a)) = serde_json::from_slice::<Value>(slice(p, n)) {
        for f in a.iter().filter_map(Value::as_str) {
            host.features.insert(f.to_string());
        }
    }
    let m: serde_json::Map<String, Value> = airwgsl::tex::format::FORMATS.iter().map(|f| {
        (f.value.to_string(), match airwgsl::tex::format::stored(f.value, &host) {
            Ok(s) => json!({"webgpu": s.webgpu, "name": f.name, "writable": s.writable(&host)}),
            Err(_) => Value::Null,
        })
    }).collect();
    set_result(Value::Object(m))
}

/// The self-test of a host's f32 `+ - *` and `fma` (AirWgsl's num::selftest): its WGSL and input words.
#[unsafe(no_mangle)]
pub extern "C" fn m2w_probe() -> u32 {
    let c = selftest::cases();
    set_result(json!({"wgsl": selftest::probe_wgsl(), "cases": c.len(), "input": selftest::probe_input(&c)}))
}
/// Its verdict on the device's results (one u32 per case): {math: "native+fma" | "native" | null, evidence}.
/// # Safety
/// `p`/`n` point at readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn m2w_probe_result(p: *const u8, n: usize) -> u32 {
    let got: Vec<u32> = slice(p, n).chunks_exact(4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).collect();
    let c = selftest::cases();
    let r = selftest::evaluate(&c, &got);
    let v = if got.len() == c.len() { r.native_rounding() } else { None };
    set_result(json!({"math": v.as_ref().map(|v| if v.fused_fma() { "native+fma" } else { "native" }),
        "evidence": v.map_or_else(|| format!("add/sub {:?} mul {:?} fma {:?}", r.add_sub, r.mul, r.fma), |v| v.evidence().to_string())}))
}

/// The indentation is half of a big function's text.
fn dedent(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for l in s.lines() {
        out.push_str(l.trim_start());
        out.push('\n');
    }
    out
}

/// An argument buffer's layout, for MTLArgumentEncoder: what each `[[id]]` is and where. An array's elements, and those of
/// arrays of structs, are numbered on; a pointer to a struct of arguments has its own layout ("nested").
fn layout_json(info: &airwgsl::air::StructInfo, size: u64, align: u64) -> Value {
    let mut out = Vec::new();
    members(info, 0, None, &mut out);
    json!({"size": size, "align": align, "members": out})
}
fn members(info: &airwgsl::air::StructInfo, at: u64, base: Option<u64>, out: &mut Vec<Value>) {
    use airwgsl::air::{IndirectArgument, Role, Slot};
    // ids of a nested struct's members are its own (from 0 up) when it is reached through an aggregate's id
    let v = |s: &Slot| match s { Slot::Value(n) => *n as u64, Slot::Constant(_) => 0 };
    for m in &info.members {
        let here = at + m.offset as u64;
        match &m.indirect {
            Some(IndirectArgument::Resource(a)) => {
                let (kind, l, nested) = match &a.role {
                    Role::Buffer(b) => ("buffer", &b.location, None),
                    Role::IndirectBuffer(b) => ("buffer", &b.location,
                        b.struct_info.as_ref().map(|s| layout_json(s, a.type_size.unwrap_or(0) as u64, a.type_align.unwrap_or(8) as u64))),
                    Role::Texture { location, .. } => ("texture", location, None),
                    Role::Sampler(l) => ("sampler", l, None),
                    Role::IndirectConstant(l) => ("constant", l, None),
                    Role::CommandBuffer(l) => ("commands", l, None),
                    Role::ComputePipelineState(l) | Role::RenderPipelineState(l) => ("pipeline", l, None),
                    Role::VisibleFunctionTable(l, _) | Role::IntersectionFunctionTable(l, _) => ("table", l, None),
                    Role::InstanceAccelerationStructure(l, _) | Role::PrimitiveAccelerationStructure(l, _) => ("acceleration", l, None),
                    _ => continue,
                };
                let count = v(&l.count).max(1).max(m.array_length as u64);
                let total = m.size as u64 * m.array_length.max(1) as u64;
                let stride = if kind == "constant" { total / count } else { 8 };
                out.push(json!({"id": base.unwrap_or(0) + v(&l.index), "count": count, "kind": kind, "offset": here, "stride": stride, "nested": nested}));
            }
            Some(IndirectArgument::Aggregate(id)) => {
                if let Some(n) = &m.nested {
                    let (mut ids, len) = (Vec::new(), m.array_length.max(1) as u64);
                    members(n, 0, None, &mut ids);
                    let lo = ids.iter().map(|x| u(x, "id", 0)).min().unwrap_or(0);
                    let each = ids.iter().map(|x| u(x, "id", 0) + u(x, "count", 1)).max().unwrap_or(0) - lo;
                    // the members' ids count from the aggregate's when they are not already past it
                    let shift = base.unwrap_or(0) + if lo >= *id as u64 { 0 } else { *id as u64 - lo };
                    for k in 0..len {
                        for x in &ids {
                            let mut y = x.clone();
                            y["id"] = json!(u(x, "id", 0) + shift + k * each);
                            y["offset"] = json!(u(x, "offset", 0) + here + k * m.size as u64);
                            out.push(y);
                        }
                    }
                }
            }
            None => {
                if let Some(n) = &m.nested {
                    members(n, here, base, out);
                }
            }
        }
    }
}

/// # Safety
/// `jp`/`jn` and `bp`/`bn` point at readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn m2w_arguments(jp: *const u8, jn: usize, bp: *const u8, bn: usize) -> u32 {
    let reply = (|| -> Result<Value, String> {
        let j: Value = serde_json::from_slice(slice(jp, jn)).map_err(|e| e.to_string())?;
        let (modules, _) = request(&j, slice(bp, bn))?;
        let stages = airwgsl::wgsl::arguments(&modules).map_err(|r| r.to_string())?;
        Ok(json!({"ok": true, "stages": stages.iter().map(|(s, paths, buffers)| json!({
            "stage": stage_name(*s),
            "buffers": buffers.iter().map(|(i, size, align, info)| { let mut l = layout_json(info, *size, *align); l["index"] = json!(i); l }).collect::<Vec<_>>(),
            "paths": paths.iter().map(|p| json!({"slot": p.slot, "kind": match p.kind {
                    airwgsl::passes::arguments::Kind::Texture => "texture", airwgsl::passes::arguments::Kind::Sampler => "sampler",
                    airwgsl::passes::arguments::Kind::Buffer => "buffer" },
                "buffer": p.buffer, "offsets": p.offsets, "type": p.type_name,
                "array": p.array})).collect::<Vec<_>>(),
        })).collect::<Vec<_>>()}))
    })();
    set_result(match reply {
        Ok(v) => v,
        Err(e) => json!({"ok": false, "error": e}),
    })
}

/// # Safety
/// `jp`/`jn` and `bp`/`bn` point at readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn m2w_compile(jp: *const u8, jn: usize, bp: *const u8, bn: usize) -> u32 {
    let reply = (|| -> Result<Value, String> {
        let j: Value = serde_json::from_slice(slice(jp, jn)).map_err(|e| e.to_string())?;
        let (modules, desc) = request(&j, slice(bp, bn))?;
        let mut host = HostCaps::default();
        for f in arr(&j, "features") {
            if let Some(s) = f.as_str() {
                host.features.insert(s.to_string());
            }
        }
        // the device's WGSL language features and limits (host/gpu.mjs), as the coverage scan uses them
        for f in arr(&j, "wgsl_language_features") {
            if let Some(s) = f.as_str() {
                host.wgsl_language_features.insert(s.to_string());
            }
        }
        if let Some(l) = j.get("limits").and_then(Value::as_object) {
            for (k, v) in l {
                if let Some(n) = v.as_u64() {
                    host.limits.insert(k.clone(), n);
                }
            }
        }
        // what the host's self-test (m2w_probe) showed of its f32 arithmetic; without it, or before: soft float
        let rounding = match j.get("math").and_then(Value::as_str) {
            Some("native") => Rounding::Native(NativeRounding::admitted(false, "host")),
            Some("native+fma") => Rounding::Native(NativeRounding::admitted(true, "host")),
            _ => Rounding::SoftFloat,
        };
        if !matches!(rounding, Rounding::SoftFloat) && j.get("fast_math").and_then(Value::as_bool) == Some(true) {
            host.features.insert(airwgsl::num::HOST_FAST_MATH.to_string());
        }
        match airwgsl::wgsl::compile_rounding(&modules, &desc, &host, &rounding) {
            Ok(c) => Ok(json!({
                "ok": true,
                "wgsl": c.wgsl.iter().map(|s| json!({"stage": match s.stage { ShaderStage::Vertex => "vertex",
                    ShaderStage::Fragment => "fragment", ShaderStage::Compute => "compute" },
                    "entry_point": s.entry_point, "source": dedent(&s.source)})).collect::<Vec<_>>(),
                "layout": c.layout.groups.iter().map(|g| json!({"group": g.group,
                    "entries": g.entries.iter().map(|e| json!({"binding": e.binding, "visibility": e.visibility.0,
                        "resource": resource_json(&e.resource), "source": source_json(&e.source)})).collect::<Vec<_>>()}))
                    .collect::<Vec<_>>(),
                "passes": c.passes.iter().map(|p| match p { PassPlan::Direct => json!("direct"),
                    other => json!(format!("{other:?}")) }).collect::<Vec<_>>(),
            })),
            Err(r) => Ok(json!({"ok": false, "refusal": r.to_string()})),
        }
    })();
    set_result(match reply {
        Ok(v) => v,
        Err(e) => json!({"ok": false, "error": e}),
    })
}
