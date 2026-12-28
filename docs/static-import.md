# Static mesh import

Open a model or folder in the
main app, or choose Trivor in Finder’s **Open With** menu. Finder thumbnails
and Quick Look previews have their own format support.

| Input | File limit | Supported mesh data |
| --- | ---: | --- |
| PLY | 32 MiB | ASCII, little- or big-endian binary. Vertices followed by triangles or quads, with optional vertex normals and RGB. |
| FBX | 16 MiB | Standard ASCII 7.x and binary meshes, including compressed arrays. |
| DAE | 8 MiB | UTF-8 COLLADA with one visual scene, triangles or polylist, Y-up or Z-up. |

The importer accepts at most 500,000 triangles and 2,048 meshes after
triangulation and instancing. Additional limits apply to decoded arrays, XML
complexity and conversion time. For larger models, use GLB or glTF.

Conversion runs locally without fetching textures or other files. The cached
GLB contains transformed static triangles, normals and available base colors.
Textures, animation and the original material network are omitted. Convert
point clouds, curves, skins and morph targets to static meshes first.
PLY and FBX keep source coordinate units. DAE dimensions are in meters.

The inspector shows the original filename, format and file size. Geometry
counts describe the converted mesh, with three vertex records per triangle.
GLB and embedded glTF exports use that conversion. OBJ and STL exports
contain geometry only. Clearing the preview cache keeps the source intact.
The next open or export rebuilds the cached model.

# 静态网格导入

可在主应用打开模型或文件夹，也可以在 Finder
的「打开方式」中选择极视。Finder 缩略图和空格预览的格式支持范围独立。

| 输入 | 文件上限 | 支持的网格数据 |
| --- | ---: | --- |
| PLY | 32 MiB | ASCII 及大、小端二进制。先写顶点，再写三角面或四边面，可带顶点法线和 RGB。 |
| FBX | 16 MiB | 常见的 7.x 文本和二进制网格，支持压缩数组。 |
| DAE | 8 MiB | UTF-8 编码的 COLLADA，支持单个可视场景、三角面或 polylist，向上轴为 Y 或 Z。 |

三角化并展开实例后，最多支持 50 万个三角形、2048 个网格。解码数组、
XML 复杂度及转换时间也有上限。更大的模型建议使用 GLB 或 glTF。

转换在本机完成，不加载外部贴图或其他文件。缓存的 GLB 包含应用场景变换后
的静态三角网格、法线和可读取的基础色，不含贴图、动画和原始材质系统。
请先将点云、曲线、蒙皮或变形目标转为静态网格。
PLY、FBX 沿用源文件坐标单位，DAE 尺寸以米显示。

检查器显示原文件名、格式和大小。几何统计基于转换后的网格，每个三角形
记录三个顶点。导出 GLB 或内嵌 glTF 时使用该转换结果，OBJ 和 STL 仅导出
几何体。清除预览缓存会保留原文件，下次打开或导出时自动重建缓存。
