# STL export

Choose **File → Export STL…** with a model open. Review the
geometry-only notice, select a scale, then choose a destination in the native
save dialog. Cancelling either dialog leaves files unchanged.

## Geometry and units

The exporter reads the **original source**, never the simplified viewer cache.
It writes binary STL from the glTF default scene (or first scene), using the
source's default node transforms, including parent transforms and repeated mesh
instances. Triangle strips and fans are triangulated. Mirrored transforms retain
outward winding; facet normals are recalculated. Degenerate triangles are skipped.

STL has no unit metadata. **Keep original values (×1)** is the default. Choose
**Meters to millimeters (×1000)** when the input coordinates are meters and the
receiving software expects millimeters. glTF/GLB normally use meters; OBJ/STL
units depend on their author. This operation does not repair or certify a mesh
for 3D printing, and does not change the source asset.

Materials, textures, colors, animation clips, current playback pose and preview
appearance overrides are not exported. Animated node transforms use their source
default pose. Skinning, morph targets, GPU instancing, Draco/meshopt geometry,
non-triangle primitives and unknown required geometry extensions are currently
rejected rather than silently omitted. Sparse and interleaved accessors are
supported, including supported `KHR_mesh_quantization` position components.

## Formats and limits

- GLB/glTF: original selected scene, with embedded or local external buffers.
- OBJ: a separate gltfpack conversion with no simplification, compression or
  position quantization; it does not use the viewer's meshopt preview cache.
- STL: binary or ASCII input is read directly and written as binary STL.
- PLY, FBX and DAE use the [static mesh conversion](static-import.md).

The current export budgets are 512 MiB for a source file, 32 MiB for glTF JSON,
512 MiB for declared buffers combined, 5 million attempted triangles, 100,000
node visits and depth 128. Accessor expansion also has bounded allocations/work.
These are individual processing budgets, not a peak-memory guarantee. OBJ retains
the existing large-legacy-import restrictions: the source plus dependencies must
total less than 200 MiB, with at most 128 MiB of estimated decoded textures.
OBJ dependency discovery checks these sizes before reading materials, limits an
MTL file to 32 MiB and a text line to 1 MiB, and bounds referenced paths and
filename lookup work. Repeated material references are scanned once per texture
resolution directory.
Models that can be opened as progressive previews may therefore be too large to
export directly: split or simplify the original in a modeling tool first.

The exporter refuses to overwrite a source model or any referenced BIN, MTL or
texture, including symlink/hardlink aliases. Geometry is fully prepared and
validated before writing the selected destination. Preparation failure leaves an
existing destination unchanged. The final write uses the native save panel's
single-file permission; a disk-write failure is not an atomic rollback guarantee.
Before writing, dependency discovery runs again between file-state checks. This
also catches references changed while the first dependency list was being read.
A detected change aborts export so it can be retried against the updated model.

# STL 导出

打开模型后选择**文件 → 导出 STL…**，
确认格式差异和比例，再通过系统保存面板选择文件位置。取消任一对话框不会写文件。

输出为原始模型默认场景的静态三角网格，不使用大模型的简化预览。父子层级变换、
重复网格实例和镜像变换会应用到顶点；重新计算法线，跳过退化三角形。
没有默认场景时使用第一个场景，不会合并其他场景。

STL 没有单位信息，默认**保持原始数值（×1）**。确认源坐标为米、目标软件按毫米
解释时，选择**米转毫米（×1000）**。OBJ / STL 单位由作者决定，请按来源确认。
导出不会自动修复网格或保证模型能直接打印。

STL 不包含材质、贴图、颜色、动画和预览调色，也不捕获当前动画帧。
当前暂不支持蒙皮、变形目标、GPU 实例、Draco / meshopt 压缩几何及线/点图元；
遇到这些内容会明确报错，不会静默漏掉模型部件。

支持普通 GLB / glTF、经独立无简化转换的 OBJ，ASCII / 二进制 STL，以及通过[静态转换](static-import.md)导入的 PLY、FBX 和 DAE。
当前文件上限为 512 MiB、JSON 32 MiB、声明缓冲区合计 512 MiB、500 万待处理
三角形、10 万节点访问与 128 层深度；OBJ 及依赖总计须小于 200 MiB，
估算纹理解码占用不超过 128 MiB。
OBJ 依赖扫描会在读取材质前检查大小，并限制单个 MTL 为 32 MiB、单行为 1 MiB，
同时限制引用数量和文件名查找工作量；同一解析目录中的重复材质引用只扫描一次。
这些限制不等同于峰值内存上限。可渐进预览的大模型，不一定能直接完整导出 STL。

不能覆盖源模型及其 BIN、MTL、贴图等引用文件。先完成转换与验证，再写所选目标；
转换失败会保留已有目标文件，但磁盘写入失败不保证自动回滚。
写入前还会重新发现依赖，并在前后检查文件状态，避免扫描途中保存源模型后漏掉新引用。
若检测到变化会中止，重新导出即可读取新模型。
