# Model animation

Open a GLB or glTF with animation clips. A transport appears above the camera
controls, with a clip selector, play/pause button, timeline and playback speed
(0.25×, 0.5×, 1×, 1.5× or 2×). Assets without animation do not show the panel.
Models start paused. Dragging or using the arrow keys on the timeline pauses at
the selected time, including the last frame. Playback loops. Camera auto-rotation
in cinema mode is independent from model animation.

Switching files resets playback. When a progressive preview is replaced with a
more detailed version, a matching clip keeps its relative progress, speed and
playing/paused state. If the new stage has no matching clip, it starts paused.
Structure-only bounding-box previews contain no animation.

Transparent PNG export freezes the current animation frame during measurement
and capture, then restores playback. Animation controls are disabled during
capture. The crop guide is hidden during playback and recalculated when paused
or scrubbed. The default capture follows your camera. Enable [auto-fit](editing-and-export.md)
to include moving parts outside the original frame. All four orthographic views
share one frozen pose and fit its current bounds. Original GLB/glTF exports retain the source asset and its
animation data; these controls do not edit the asset.

# 模型动画

打开带动画片段的 GLB 或 glTF 后，相机工具栏上方会显示动画控制：切换片段、
播放/暂停、拖动进度，以及 0.25× 至 2× 倍速。无动画模型不显示面板。
默认暂停；拖动或用方向键调整进度会停在对应帧，包括末帧。播放采用循环模式，
与影院模式的相机自动旋转相互独立。

切换文件会重置播放。大模型细化替换时，如果新阶段有同名动画片段，会保留
相对进度、倍速和播放状态；没有同名片段则暂停。结构包围盒预览不包含动画。

PNG 抠图导出会冻结当前帧，完成后恢复播放，捕获期间锁定动画控制。
播放时隐藏裁切框，暂停或拖动进度后重新测量。默认导出当前视角。
动画部件移出画面时，可开启[自动适应](editing-and-export.md)。四视图会固定在同一帧，
按该帧的模型范围分别取景。GLB/glTF 导出保留原始资产及其动画数据，
播放操作不会修改源文件。
