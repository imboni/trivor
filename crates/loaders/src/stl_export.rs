//! Bounded, geometry-only STL and OBJ export from the original asset's default scene.
use crate::export_guard::ProtectedSources;
use std::collections::BTreeSet;
use std::fs::File;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use glam::{DMat4, DQuat, DVec3};
use serde_json::Value;

use crate::asset_uri::{local_asset_path, parse_error, read_asset};
use crate::model_assets::io_error;
use crate::stl_glb::TRIANGLE_LIMIT;
use crate::LoadError;

const BYTE_LIMIT: usize = 512 * 1024 * 1024;
const JSON_LIMIT: usize = 32 * 1024 * 1024;
const NODE_LIMIT: usize = 100_000;
const DEPTH_LIMIT: usize = 128;
static TEMP_ID: AtomicU64 = AtomicU64::new(0);

fn error(source: &Path, code: &str, detail: &str) -> LoadError {
    parse_error(source, format!("STL_EXPORT_{code}:{detail}"))
}
fn invalid(source: &Path, detail: &str) -> LoadError {
    error(source, "INVALID", detail)
}
fn number(value: &Value, source: &Path) -> Result<usize, LoadError> {
    value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| invalid(source, "invalid integer"))
}
fn optional_number(value: &Value, source: &Path) -> Result<usize, LoadError> {
    if value.is_null() {
        Ok(0)
    } else {
        number(value, source)
    }
}
fn entry<'a>(
    doc: &'a Value,
    key: &str,
    index: usize,
    source: &Path,
) -> Result<&'a Value, LoadError> {
    doc[key]
        .as_array()
        .and_then(|a| a.get(index))
        .ok_or_else(|| invalid(source, "index out of range"))
}
fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>, LoadError> {
    let file = File::open(path).map_err(|e| io_error(path, e))?;
    let length = file.metadata().map_err(|e| io_error(path, e))?.len();
    if length > limit as u64 {
        return Err(error(path, "LIMIT", "input byte budget"));
    }
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(length as usize)
        .map_err(|_| error(path, "LIMIT", "input allocation"))?;
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| io_error(path, e))?;
    if bytes.len() > limit {
        return Err(error(path, "LIMIT", "input grew beyond budget"));
    }
    Ok(bytes)
}

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Stl,
    Obj,
}

struct Output<'a> {
    format: Format,
    source: &'a Path,
    bytes: Vec<u8>,
    triangles: usize,
    attempted: usize,
    work: usize,
    scale: f64,
}
impl<'a> Output<'a> {
    fn new(source: &'a Path, scale: f64, format: Format) -> Self {
        let bytes = match format {
            Format::Stl => {
                let mut bytes = vec![0; 84];
                let header = b"Trivor binary STL; unitless";
                bytes[..header.len()].copy_from_slice(header);
                bytes
            }
            Format::Obj => b"# Trivor static triangle mesh\no Trivor\n".to_vec(),
        };
        Self {
            format,
            source,
            bytes,
            triangles: 0,
            attempted: 0,
            work: 0,
            scale,
        }
    }
    fn triangle(&mut self, mut points: [DVec3; 3], mirrored: bool) -> Result<(), LoadError> {
        if self.attempted >= TRIANGLE_LIMIT {
            return Err(error(self.source, "LIMIT", "triangle budget"));
        }
        self.attempted += 1;
        if mirrored {
            points.swap(1, 2);
        }
        for point in &mut points {
            *point *= self.scale;
            if !point.is_finite() || point.abs().max_element() > f32::MAX as f64 {
                return Err(invalid(self.source, "nonfinite or overflowing vertex"));
            }
            // Normals describe the actual f32 coordinates emitted in either format.
            *point = point.as_vec3().as_dvec3();
        }
        let cross = (points[1] - points[0]).cross(points[2] - points[0]);
        if cross.length_squared() == 0.0 {
            return Ok(());
        }
        let normal = cross.normalize();
        if !normal.is_finite() {
            return Err(invalid(self.source, "invalid facet normal"));
        }
        match self.format {
            Format::Stl => {
                self.reserve(50, 84 + 50 * TRIANGLE_LIMIT)?;
                for v in [normal, points[0], points[1], points[2]] {
                    for component in v.as_vec3().to_array() {
                        self.bytes.extend_from_slice(&component.to_le_bytes());
                    }
                }
                self.bytes.extend_from_slice(&[0, 0]);
            }
            Format::Obj => {
                // Three vertex records, a face normal and one face. Positive
                // one-based indices work with readers that lack relative indices.
                // The fixed scratch space is ample even for subnormal f32s in
                // decimal form. Formatting directly into a slice avoids a heap
                // allocation per facet, and lets us enforce the exact byte cap.
                let mut scratch = [0u8; 1024];
                let mut cursor = Cursor::new(&mut scratch[..]);
                let mut record = || -> std::io::Result<()> {
                    for v in points {
                        let [x, y, z] = v.as_vec3().to_array();
                        writeln!(cursor, "v {x} {y} {z}")?;
                    }
                    let [x, y, z] = normal.as_vec3().to_array();
                    writeln!(cursor, "vn {x} {y} {z}")?;
                    let n = self.triangles + 1;
                    let first = self.triangles * 3 + 1;
                    writeln!(
                        cursor,
                        "f {first}//{n} {}//{n} {}//{n}",
                        first + 1,
                        first + 2
                    )
                };
                record().map_err(|_| error(self.source, "LIMIT", "OBJ record budget"))?;
                let length = cursor.position() as usize;
                // Keep the output within the viewer's own OBJ input budget.
                self.reserve(length, crate::PREVIEW_OPTIMIZE_BYTES as usize - 1)?;
                self.bytes.extend_from_slice(&scratch[..length]);
            }
        }
        self.triangles += 1;
        Ok(())
    }
    fn reserve(&mut self, extra: usize, limit: usize) -> Result<(), LoadError> {
        if extra > limit.saturating_sub(self.bytes.len()) {
            return Err(error(self.source, "LIMIT", "output byte budget"));
        }
        if self.bytes.capacity() - self.bytes.len() < extra {
            // Vec's normal doubling can overshoot the budget by hundreds of MiB.
            let target = self
                .bytes
                .capacity()
                .saturating_mul(2)
                .max(self.bytes.len() + extra)
                .min(limit);
            self.bytes
                .try_reserve_exact(target - self.bytes.len())
                .map_err(|_| error(self.source, "LIMIT", "output allocation"))?;
        }
        Ok(())
    }
    fn finish(mut self) -> Result<Vec<u8>, LoadError> {
        if self.triangles == 0 {
            return Err(error(self.source, "EMPTY", "no nondegenerate triangles"));
        }
        if self.format == Format::Stl {
            self.bytes[80..84].copy_from_slice(&(self.triangles as u32).to_le_bytes());
        }
        Ok(self.bytes)
    }
}

struct Geometry {
    doc: Value,
    buffers: Vec<Vec<u8>>,
}
impl Geometry {
    fn read(source: &Path) -> Result<Self, LoadError> {
        let (doc, blob) =
            crate::gltf_export::read_gltf_document(source, Some((BYTE_LIMIT, JSON_LIMIT)))?;
        if let Some(required) = doc.get("extensionsRequired") {
            let required = required
                .as_array()
                .ok_or_else(|| invalid(source, "invalid required extensions"))?;
            for extension in required {
                let name = extension
                    .as_str()
                    .ok_or_else(|| invalid(source, "invalid required extension"))?;
                // Material/texture extensions do not affect the geometry-only output.
                if name != "KHR_mesh_quantization"
                    && !name.starts_with("KHR_materials_")
                    && !matches!(
                        name,
                        "KHR_texture_transform"
                            | "KHR_texture_basisu"
                            | "EXT_texture_webp"
                            | "EXT_texture_avif"
                            | "KHR_lights_punctual"
                    )
                {
                    return Err(error(source, "UNSUPPORTED", "required geometry extension"));
                }
            }
        }
        let mut blob = blob;
        let mut buffers = Vec::new();
        let mut total = 0usize;
        let mut actual_total = 0usize;
        let definitions = match doc.get("buffers") {
            None => &[][..],
            Some(value) => value
                .as_array()
                .ok_or_else(|| invalid(source, "invalid buffers"))?
                .as_slice(),
        };
        for (index, buffer) in definitions.iter().enumerate() {
            let length = number(&buffer["byteLength"], source)?;
            total = total
                .checked_add(length)
                .filter(|n| *n <= BYTE_LIMIT)
                .ok_or_else(|| error(source, "LIMIT", "buffer byte budget"))?;
            let data = if let Some(uri) = buffer.get("uri") {
                let uri = uri
                    .as_str()
                    .ok_or_else(|| invalid(source, "invalid buffer URI"))?;
                if uri.starts_with("data:") {
                    read_asset(source, uri)?
                } else {
                    read_bounded(
                        &local_asset_path(source, uri)?,
                        length.saturating_add(3).min(BYTE_LIMIT),
                    )?
                }
            } else if index == 0 {
                blob.take()
                    .ok_or_else(|| invalid(source, "missing GLB buffer"))?
            } else {
                return Err(invalid(source, "buffer has no data"));
            };
            if data.len() < length || data.len().saturating_sub(length) > 3 {
                return Err(invalid(source, "buffer length mismatch"));
            }
            actual_total = actual_total
                .checked_add(data.len())
                .filter(|n| *n <= BYTE_LIMIT)
                .ok_or_else(|| error(source, "LIMIT", "actual buffer byte budget"))?;
            buffers.push(data);
        }
        for view in doc["bufferViews"].as_array().into_iter().flatten() {
            if view["extensions"].get("EXT_meshopt_compression").is_some()
                || view["extensions"].get("KHR_meshopt_compression").is_some()
            {
                return Err(error(source, "UNSUPPORTED", "meshopt geometry"));
            }
        }
        Ok(Self { doc, buffers })
    }
    fn region(
        &self,
        view_index: usize,
        offset: usize,
        count: usize,
        element_size: usize,
        source: &Path,
    ) -> Result<(&[u8], usize), LoadError> {
        let view = entry(&self.doc, "bufferViews", view_index, source)?;
        let buffer = number(&view["buffer"], source)?;
        let data = self
            .buffers
            .get(buffer)
            .ok_or_else(|| invalid(source, "missing buffer"))?;
        let view_offset = optional_number(&view["byteOffset"], source)?;
        let length = number(&view["byteLength"], source)?;
        let declared = number(
            &entry(&self.doc, "buffers", buffer, source)?["byteLength"],
            source,
        )?;
        let view_end = view_offset
            .checked_add(length)
            .filter(|end| *end <= declared && *end <= data.len())
            .ok_or_else(|| invalid(source, "buffer view out of range"))?;
        let stride = if view.get("byteStride").is_some() {
            number(&view["byteStride"], source)?
        } else {
            element_size
        };
        if stride < element_size
            || (view.get("byteStride").is_some() && !(4..=252).contains(&stride))
        {
            return Err(invalid(source, "invalid byte stride"));
        }
        let span = count
            .saturating_sub(1)
            .checked_mul(stride)
            .and_then(|n| n.checked_add(if count > 0 { element_size } else { 0 }))
            .ok_or_else(|| invalid(source, "accessor span overflow"))?;
        if offset.checked_add(span).map_or(true, |end| end > length) {
            return Err(invalid(source, "accessor out of range"));
        }
        Ok((&data[view_offset + offset..view_end], stride))
    }
    fn accessor(
        &self,
        index: usize,
        positions: bool,
        source: &Path,
    ) -> Result<Vec<f64>, LoadError> {
        let accessor = entry(&self.doc, "accessors", index, source)?;
        let components = if positions { 3 } else { 1 };
        if accessor["type"].as_str() != Some(if positions { "VEC3" } else { "SCALAR" }) {
            return Err(invalid(source, "accessor type mismatch"));
        }
        let count = number(&accessor["count"], source)?;
        if count == 0 {
            return Err(invalid(source, "empty accessor"));
        }
        if count > TRIANGLE_LIMIT * 3 {
            return Err(error(source, "LIMIT", "accessor count budget"));
        }
        let component = number(&accessor["componentType"], source)?;
        if positions && component == 5125 {
            return Err(invalid(source, "invalid position component"));
        }
        let width = match component {
            5120 | 5121 => 1,
            5122 | 5123 => 2,
            5125 | 5126 => 4,
            _ => return Err(invalid(source, "invalid component type")),
        };
        let normalized = match accessor.get("normalized") {
            None => false,
            Some(value) => value
                .as_bool()
                .ok_or_else(|| invalid(source, "invalid normalized flag"))?,
        };
        if normalized && component == 5126 {
            return Err(invalid(source, "normalized floating-point accessor"));
        }
        if !positions && (!matches!(component, 5121 | 5123 | 5125) || normalized) {
            return Err(invalid(source, "invalid index type"));
        }
        if positions
            && component != 5126
            && !self.doc["extensionsUsed"].as_array().is_some_and(|a| {
                a.iter()
                    .any(|v| v.as_str() == Some("KHR_mesh_quantization"))
            })
        {
            return Err(error(
                source,
                "UNSUPPORTED",
                "quantized positions without extension",
            ));
        }
        let len = count
            .checked_mul(components)
            .filter(|n| *n <= BYTE_LIMIT / 8)
            .ok_or_else(|| error(source, "LIMIT", "decoded accessor budget"))?;
        // Reject impossible byte ranges before reserving memory based on a
        // potentially untrusted accessor count.
        let storage = if !accessor["bufferView"].is_null() {
            Some(self.region(
                number(&accessor["bufferView"], source)?,
                optional_number(&accessor["byteOffset"], source)?,
                count,
                width * components,
                source,
            )?)
        } else if accessor.get("sparse").is_none() {
            return Err(invalid(source, "accessor has no storage"));
        } else {
            None
        };
        let mut values = Vec::new();
        values
            .try_reserve_exact(len)
            .map_err(|_| error(source, "LIMIT", "accessor allocation"))?;
        values.resize(len, 0.0);
        let decode = |bytes: &[u8]| -> f64 {
            match component {
                5120 => {
                    let n = bytes[0] as i8 as f64;
                    if normalized {
                        (n / 127.).max(-1.)
                    } else {
                        n
                    }
                }
                5121 => {
                    let n = bytes[0] as f64;
                    if normalized {
                        n / 255.
                    } else {
                        n
                    }
                }
                5122 => {
                    let n = i16::from_le_bytes(bytes[..2].try_into().unwrap()) as f64;
                    if normalized {
                        (n / 32767.).max(-1.)
                    } else {
                        n
                    }
                }
                5123 => {
                    let n = u16::from_le_bytes(bytes[..2].try_into().unwrap()) as f64;
                    if normalized {
                        n / 65535.
                    } else {
                        n
                    }
                }
                5125 => u32::from_le_bytes(bytes[..4].try_into().unwrap()) as f64,
                _ => f32::from_le_bytes(bytes[..4].try_into().unwrap()) as f64,
            }
        };
        if let Some((data, stride)) = storage {
            for i in 0..count {
                for c in 0..components {
                    values[i * components + c] = decode(&data[i * stride + c * width..]);
                }
            }
        }
        if let Some(sparse) = accessor.get("sparse") {
            let sparse_count = number(&sparse["count"], source)?;
            if sparse_count == 0 || sparse_count > count {
                return Err(invalid(source, "sparse count out of range"));
            }
            let indices = &sparse["indices"];
            let index_type = number(&indices["componentType"], source)?;
            let index_width = match index_type {
                5121 => 1,
                5123 => 2,
                5125 => 4,
                _ => return Err(invalid(source, "invalid sparse index type")),
            };
            let (index_data, index_stride) = self.region(
                number(&indices["bufferView"], source)?,
                optional_number(&indices["byteOffset"], source)?,
                sparse_count,
                index_width,
                source,
            )?;
            let sv = &sparse["values"];
            let (data, stride) = self.region(
                number(&sv["bufferView"], source)?,
                optional_number(&sv["byteOffset"], source)?,
                sparse_count,
                width * components,
                source,
            )?;
            let mut previous = None;
            for i in 0..sparse_count {
                let bytes = &index_data[i * index_stride..];
                let index = match index_type {
                    5121 => bytes[0] as usize,
                    5123 => u16::from_le_bytes(bytes[..2].try_into().unwrap()) as usize,
                    _ => u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize,
                };
                if index >= count || previous.is_some_and(|p| index <= p) {
                    return Err(invalid(source, "invalid sparse indices"));
                }
                previous = Some(index);
                for c in 0..components {
                    values[index * components + c] = decode(&data[i * stride + c * width..]);
                }
            }
        }
        if values.iter().any(|n| !n.is_finite()) {
            return Err(invalid(source, "nonfinite accessor"));
        }
        Ok(values)
    }
    fn node(
        &self,
        index: usize,
        parent: DMat4,
        ancestors: &mut Vec<usize>,
        visits: &mut usize,
        output: &mut Output<'_>,
    ) -> Result<(), LoadError> {
        let source = output.source;
        *visits += 1;
        if *visits > NODE_LIMIT || ancestors.len() >= DEPTH_LIMIT {
            return Err(error(source, "LIMIT", "scene complexity"));
        }
        if ancestors.contains(&index) {
            return Err(invalid(source, "scene cycle"));
        }
        let node = entry(&self.doc, "nodes", index, source)?;
        if node.get("skin").is_some()
            || node.get("weights").is_some()
            || node["extensions"].get("EXT_mesh_gpu_instancing").is_some()
        {
            return Err(error(
                source,
                "UNSUPPORTED",
                "skin, morph weights or GPU instances",
            ));
        }
        let world = parent * transform(node, source)?;
        if !world.is_finite() {
            return Err(invalid(source, "nonfinite world transform"));
        }
        let mirrored = world.determinant() < 0.0;
        if let Some(mesh_index) = node.get("mesh") {
            let mesh = entry(&self.doc, "meshes", number(mesh_index, source)?, source)?;
            let primitives = mesh["primitives"]
                .as_array()
                .ok_or_else(|| invalid(source, "missing primitives"))?;
            for primitive in primitives {
                if primitive.get("targets").is_some()
                    || mesh.get("weights").is_some()
                    || primitive["extensions"]
                        .get("KHR_draco_mesh_compression")
                        .is_some()
                {
                    return Err(error(source, "UNSUPPORTED", "morph or Draco geometry"));
                }
                let position_index = number(&primitive["attributes"]["POSITION"], source)?;
                let position_count = number(
                    &entry(&self.doc, "accessors", position_index, source)?["count"],
                    source,
                )?;
                let index_count = primitive
                    .get("indices")
                    .map(|v| {
                        number(v, source).and_then(|index| {
                            number(
                                &entry(&self.doc, "accessors", index, source)?["count"],
                                source,
                            )
                        })
                    })
                    .transpose()?
                    .unwrap_or(0);
                output.work = output
                    .work
                    .checked_add(position_count)
                    .and_then(|n| n.checked_add(index_count))
                    .filter(|n| *n <= TRIANGLE_LIMIT * 6)
                    .ok_or_else(|| error(source, "LIMIT", "expanded geometry budget"))?;
                let positions = self.accessor(position_index, true, source)?;
                let vertex_count = positions.len() / 3;
                let indices = if let Some(indices) = primitive.get("indices") {
                    Some(self.accessor(number(indices, source)?, false, source)?)
                } else {
                    None
                };
                let count = indices.as_ref().map_or(vertex_count, Vec::len);
                let mode = primitive
                    .get("mode")
                    .map(|v| number(v, source))
                    .transpose()?
                    .unwrap_or(4);
                let triangles = match mode {
                    4 if count % 3 == 0 => count / 3,
                    5 | 6 => count.saturating_sub(2),
                    4 => return Err(invalid(source, "triangle index count")),
                    _ => return Err(error(source, "UNSUPPORTED", "nontriangle primitive")),
                };
                if triangles > TRIANGLE_LIMIT - output.attempted {
                    return Err(error(source, "LIMIT", "triangle budget"));
                }
                let position = |i: usize| -> Result<DVec3, LoadError> {
                    let index = indices.as_ref().map_or(i, |a| a[i] as usize);
                    if index >= vertex_count {
                        return Err(invalid(source, "vertex index out of range"));
                    }
                    let p = DVec3::new(
                        positions[index * 3],
                        positions[index * 3 + 1],
                        positions[index * 3 + 2],
                    );
                    Ok(world.transform_point3(p))
                };
                // Validate all indices, including short strips and unused tails.
                if indices
                    .as_ref()
                    .is_some_and(|a| a.iter().any(|n| *n >= vertex_count as f64))
                {
                    return Err(invalid(source, "vertex index out of range"));
                }
                for triangle in 0..triangles {
                    let ids = match mode {
                        4 => [triangle * 3, triangle * 3 + 1, triangle * 3 + 2],
                        5 if triangle % 2 == 1 => [triangle + 1, triangle, triangle + 2],
                        5 => [triangle, triangle + 1, triangle + 2],
                        _ => [0, triangle + 1, triangle + 2],
                    };
                    output.triangle(
                        [position(ids[0])?, position(ids[1])?, position(ids[2])?],
                        mirrored,
                    )?;
                }
            }
        }
        ancestors.push(index);
        if let Some(children) = node.get("children") {
            for child in children
                .as_array()
                .ok_or_else(|| invalid(source, "invalid children"))?
            {
                self.node(number(child, source)?, world, ancestors, visits, output)?;
            }
        }
        ancestors.pop();
        Ok(())
    }
}
fn components<const N: usize>(
    value: Option<&Value>,
    default: [f64; N],
    source: &Path,
) -> Result<[f64; N], LoadError> {
    let Some(value) = value else {
        return Ok(default);
    };
    let array = value
        .as_array()
        .filter(|a| a.len() == N)
        .ok_or_else(|| invalid(source, "invalid transform array"))?;
    let mut result = default;
    for (i, v) in array.iter().enumerate() {
        result[i] = v
            .as_f64()
            .filter(|n| n.is_finite())
            .ok_or_else(|| invalid(source, "invalid transform number"))?;
    }
    Ok(result)
}
fn transform(node: &Value, source: &Path) -> Result<DMat4, LoadError> {
    if let Some(matrix) = node.get("matrix") {
        if ["translation", "rotation", "scale"]
            .iter()
            .any(|k| node.get(k).is_some())
        {
            return Err(invalid(source, "matrix and TRS both present"));
        }
        let array = components(Some(matrix), DMat4::IDENTITY.to_cols_array(), source)?;
        if array[3] != 0.0 || array[7] != 0.0 || array[11] != 0.0 || array[15] != 1.0 {
            return Err(invalid(source, "nonaffine node matrix"));
        }
        return Ok(DMat4::from_cols_array(&array));
    }
    let t = DVec3::from_array(components(node.get("translation"), [0.; 3], source)?);
    let s = DVec3::from_array(components(node.get("scale"), [1.; 3], source)?);
    let r = DQuat::from_array(components(node.get("rotation"), [0., 0., 0., 1.], source)?);
    if (r.length_squared() - 1.).abs() > 0.001 {
        return Err(invalid(source, "invalid rotation quaternion"));
    }
    Ok(DMat4::from_scale_rotation_translation(s, r.normalize(), t))
}

fn gltf_bytes(source: &Path, scale: f64, format: Format) -> Result<Vec<u8>, LoadError> {
    let geometry = Geometry::read(source)?;
    let scene_index = optional_number(&geometry.doc["scene"], source)?;
    let scene = entry(&geometry.doc, "scenes", scene_index, source)?;
    let nodes = scene["nodes"]
        .as_array()
        .ok_or_else(|| error(source, "EMPTY", "scene has no nodes"))?;
    let mut output = Output::new(source, scale, format);
    let mut ancestors = Vec::new();
    let mut visits = 0;
    for node in nodes {
        geometry.node(
            number(node, source)?,
            DMat4::IDENTITY,
            &mut ancestors,
            &mut visits,
            &mut output,
        )?;
    }
    output.finish()
}
fn stl_bytes(source: &Path, scale: f64, format: Format) -> Result<Vec<u8>, LoadError> {
    let mut output = Output::new(source, scale, format);
    crate::stl_glb::for_each_triangle(source, |vertices| {
        output.triangle(vertices.map(|v| DVec3::from_array(v.map(f64::from))), false)
    })?;
    output.finish()
}
struct TempDirectory(PathBuf);
impl Drop for TempDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn obj_bytes(
    source: &Path,
    scale: f64,
    dependencies: &BTreeSet<PathBuf>,
    format: Format,
) -> Result<Vec<u8>, LoadError> {
    let total = crate::viewer_prepare::check_legacy_obj_dependencies(source, dependencies)?;
    let helper = crate::gltf_optimize::resolve_gltfpack()
        .ok_or_else(|| error(source, "UNSUPPORTED", "OBJ converter unavailable"))?;
    let cache = crate::viewer_cache_dir();
    std::fs::create_dir_all(&cache).map_err(|e| io_error(&cache, e))?;
    let temporary = cache.join(format!(
        "stl-export-{}-{}",
        std::process::id(),
        TEMP_ID.fetch_add(1, Ordering::Relaxed)
    ));
    // Own only a newly created directory; never clean up a pre-existing path.
    std::fs::create_dir(&temporary).map_err(|e| io_error(&temporary, e))?;
    let directory = TempDirectory(temporary);
    let output = directory.0.join("geometry.glb");
    let mut command = Command::new(helper);
    command
        .arg("-i")
        .arg(source)
        .arg("-o")
        .arg(&output)
        .arg("-noq");
    crate::gltf_optimize::run_cancellable(&mut command, source, total, &AtomicBool::new(false))?;
    gltf_bytes(&output, scale, format)
}

/// Convert original default-pose geometry to binary STL. Scale is 1 or 1000;
/// STL does not store a unit. No source assets are modified. Preparation errors
/// leave the destination untouched; final writing uses only the save-panel grant.
pub fn export_model_stl(source: &Path, dest: &Path, scale: f64) -> Result<(), LoadError> {
    export_static_mesh(source, dest, scale, Format::Stl).map_err(normalize_error)
}

/// Export one Wavefront OBJ containing static triangles and per-face normals.
/// No material library is referenced or written. Values keep their source scale.
pub fn export_model_obj(source: &Path, dest: &Path) -> Result<(), LoadError> {
    export_static_mesh(source, dest, 1., Format::Obj).map_err(|err| match normalize_error(err) {
        LoadError::Parse { path, message } => LoadError::Parse {
            path,
            message: message.replacen("STL_EXPORT_", "OBJ_EXPORT_", 1),
        },
        err => err,
    })
}

fn normalize_error(error: LoadError) -> LoadError {
    match error {
        LoadError::Parse { path, message }
            if !message.starts_with("STL_EXPORT_") && !message.starts_with("STATIC_IMPORT_") =>
        {
            let code = if message == "MODEL_PREPARATION_LARGE_FORMAT_UNSUPPORTED"
                || message.contains("glTF metadata exceeds 32 MiB")
                || message == "GLB JSON chunk too large to inspect"
            {
                "LIMIT"
            } else {
                "INVALID"
            };
            LoadError::Parse {
                path,
                message: format!("STL_EXPORT_{code}:{message}"),
            }
        }
        error => error,
    }
}

fn export_static_mesh(
    source: &Path,
    dest: &Path,
    scale: f64,
    format: Format,
) -> Result<(), LoadError> {
    if !matches!(scale, 1.0 | 1000.0) {
        return Err(invalid(source, "scale must be 1 or 1000"));
    }
    let source = source.canonicalize().map_err(|e| io_error(source, e))?;
    if crate::file_size(&source)? > BYTE_LIMIT as u64 {
        return Err(error(&source, "LIMIT", "source byte budget"));
    }
    let sources = ProtectedSources::read(&source)?;
    sources.check(&source, dest)?;
    let extension = source
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut converted = None;
    let bytes = match extension.as_str() {
        "ply" | "fbx" | "dae" => {
            let path = crate::converted_import::cached_glb(&source)?;
            let bytes = gltf_bytes(&path, scale, format)?;
            converted = Some(path);
            Ok(bytes)
        }
        "gltf" | "glb" => gltf_bytes(&source, scale, format),
        "stl" => stl_bytes(&source, scale, format),
        "obj" => obj_bytes(&source, scale, &sources.dependencies, format),
        _ => Err(error(&source, "UNSUPPORTED", "source format")),
    }?;
    sources.write(&source, converted.as_deref(), dest, &bytes)
}

#[cfg(test)]
#[path = "stl_export_tests.rs"]
mod tests;
