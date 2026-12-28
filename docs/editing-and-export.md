# 外观与导出

## 选择输出

| 想得到的结果 | 操作 | 保留的内容 |
|---|---|---|
| 透明贴图 | 在「场景」开启「抠图」，选择「设计稿」 | 自动适应模型，按轮廓裁切，默认留白 16 像素 |
| 演示图片 | 选择「演示」 | 自动适应、整视口、白底和阴影 |
| 保留当前构图 | 选择「原图」 | 当前相机、整视口、透明背景，包含阴影和已开启的辅助线 |
| 四张正交图 | 选择「保存四视图…」并选父目录 | 同一姿势的正、右、背、左四个视角，分别自动适应 |
| 继续编辑三维模型 | 从「文件」菜单选择 GLB、内嵌 glTF、OBJ 或 STL | 依据输入和导出格式保留模型数据 |

## 查找模型与查看线框

把文件或文件夹拖入窗口会将支持的模型加入列表，并预览首个可用条目。模型库最多容纳 100 项。**⌘F** 展开搜索框，多个关键词用空格隔开，可同时匹配路径、文件名和扩展名。回车打开第一项，Esc 清空搜索。历史按钮仅显示当前会话最近成功打开的最多 20 项。移除模型或清空模型库会同步移除对应记录，保留磁盘文件。

底部工具栏或「设置」里的「线框模式」可查看三角网格。应用会按当前预览估算边索引所需的额外空间。超过 192 MiB 时暂停线框并保留偏好，换到预算内的模型后自动恢复。PNG 会呈现当前线框效果。

## 调色与抠图

1. 在场景中选择原始、粘土、暖色、冷色、黑白、复古或高对比度，再调整色相、饱和度、明度和整体透明度。重置可还原外观。这些效果应用到视口与 PNG，源文件和三维导出保持原始外观。
2. 默认使用当前相机、透明背景和轮廓裁切，不包含地面阴影或辅助线。可切换纯色底、开启自动适应或保留整视口。轮廓留白可设 0–64 像素，按成品像素计算。整视口忽略留白。开启阴影或辅助线后，它们也会影响裁切范围。
3. 单图长边可选 1024、2048（默认）或 4096 像素。2× 超采样会提高渲染分辨率后缩小，显存或内存紧张时可用 1×。窗口大小不会限制输出长边。
4. 默认先预览。也可直接复制、保存或同时执行两者。**⌘⇧C** 可从视口直接复制，剪贴板不可用时可从预览重试或保存。快捷键可在设置里修改。
5. 「保存四视图…」的每张图片长边最多 2048 像素。例如 `sample.glb` 会新建 `sample-cutouts`，内含 `front.png`、`right.png`、`back.png`、`left.png`。重名时自动使用 `sample-cutouts 2` 等新目录。渲染会暂时冻结[正在播放的动画](animation.md)，结束后恢复。

## 模型导出边界

GLB 与内嵌 glTF 将模型和可用资源保存在单个文件。主应用可离线解码 Draco、meshopt 和 KTX2。能显示压缩模型并不保证能导出其三角网格。

OBJ 和[二进制 STL](stl-export.md)只写入静态三角面与面法线，采用源文件默认姿势并跳过退化面。OBJ 沿用坐标值，输出小于 200 MiB 的单个文件，不生成 MTL。STL 默认 ×1，仅在源单位为米且目标按毫米读取时选择 ×1000。当前不支持直接将压缩几何、蒙皮或变形目标转为 OBJ/STL。源文件上限 512 MiB，最多处理 500 万个待转换三角形，另有依赖与解码限制。

[PLY、FBX、DAE](static-import.md)导出使用本地转换得到的静态网格。需要保留当前动画帧或预览调色时，请选 PNG。

# Appearance and export

## Choose an output

| Goal | Action | Result |
|---|---|---|
| Transparent artwork | Open Cutout in Scene and choose Design | Fitted silhouette with 16 px padding |
| Slide image | Choose Presentation | Fitted viewport, white background and shadow |
| Current composition | Choose Original | Current camera, full viewport, transparency, shadow and enabled guides |
| Four orthographic images | Select Save four views and choose a parent folder | Separate fitted front, right, back and left views of one pose |
| 3D asset | Choose GLB, embedded glTF, OBJ or STL from File | Model data supported by the import and export formats |

## Search and wireframe

Drop files or folders onto the window to add supported models and open the first available entry. The library holds up to 100 models. **⌘F** opens search. Combine space-separated terms to match paths, names and extensions. Return opens the first match and Escape clears the query. The history button filters the library to the last 20 models successfully opened in the current session. Removing or clearing entries also removes their history and leaves files on disk.

Toggle Wireframe from the dock or Settings to inspect triangles. Trivor pauses wireframe if estimated extra edge-index memory exceeds 192 MiB for the current preview. It remembers your preference for smaller models. PNGs include the active wireframe effect.

## Color and PNG settings

1. In Scene, choose Original, Clay, Warm, Cool, Monochrome, Vintage or High contrast. Fine-tune hue, saturation, lightness and opacity. Reset restores the original look. These settings affect the viewport and PNGs only.
2. The default capture trims the visible silhouette from the current camera with a transparent background. Enable auto-fit to include moving parts, or choose a solid background. Padding ranges from 0 to 64 output pixels and only applies to silhouette crops. Shadows and visible guides are optional and count toward the crop.
3. Choose a long edge of 1024, 2048 (default) or 4096 pixels. The default 2× supersampling renders at higher resolution before downscaling. Use 1× to reduce memory demand.
4. Preview is the default. You can also copy, save or do both. **⌘⇧C** copies a PNG from the viewport. If clipboard access fails, retry or save from the preview. Customize the shortcut in Settings.
5. Four-view export caps each long edge at 2048 pixels. For `sample.glb`, the app creates `sample-cutouts` with `front.png`, `right.png`, `back.png` and `left.png`. A repeat export uses a new folder such as `sample-cutouts 2`. All four captures share one frozen [animation frame](animation.md). Playback resumes afterward.

## Mesh export limits

GLB and embedded glTF store the model and available resources in one file. The main app includes local Draco, meshopt and KTX2 decoders for viewing.

OBJ and [binary STL](stl-export.md) write static triangles and face normals from the source’s default pose. Both skip degenerate triangles. OBJ keeps coordinate values and produces a single file under 200 MiB without an MTL. STL defaults to ×1. Choose ×1000 only for meters to millimeters. Compressed geometry, skins and morph targets are unsupported for direct OBJ/STL export. Each conversion allows up to 512 MiB of source data and five million attempted triangles. Separate dependency and decoding limits apply.

Exports from [PLY, FBX and DAE](static-import.md) use the locally converted static mesh. Choose PNG to capture a playback pose or color adjustments.
