const RELEASE_NOTES_URL = "https://github.com/imboni/trivor/releases/tag/v0.6.0";
const root = document.documentElement;
const system = matchMedia("(prefers-color-scheme: light)");
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const $ = (selector) => document.querySelector(selector);
const langButton = $("#lang-toggle");
const themeButton = $("#theme-toggle");
const preview = $(".preview");
const dialog = $("dialog");
const canvas = $("canvas");

const zh = {
  title: "Trivor 极视 — macOS 三维模型查看器",
  meta: "Trivor 极视 0.6.0 是免费开源的 Mac 三维模型查看器。支持访达预览、动画播放、网格检查和透明 PNG 导出。",
  navigation: "页面导航",
  menu: "导航菜单",
  features: "功能",
  formats: "格式",
  faq: "常见问题",
  releaseNotes: "版本更新",
  titleOne: "所见",
  titleTwo: "即三维。",
  description: "轻量的 macOS 三维模型查看器。在访达中预览模型，播放动画，从任意角度导出画面。",
  download: "下载 macOS 版",
  explore: "探索功能",
  requirements: "免费开源 · macOS 13+ · Apple Silicon 与 Intel",
  demo: "三维相机演示",
  camera: "橙色与米白色的三维相机模型",
  rotate: "相机模型，可拖动或用方向键旋转",
  drag: "拖动旋转模型",
  spin: "自动旋转",
  reset: "复位视角",
  save: "导出透明 PNG",
  wire: "线框模式",
  supported: "支持的格式",
  gltf: "查看场景、材质与动画，另存为自包含 GLB 或内嵌资源的单文件 glTF。",
  mesh: "打开静态网格，导出带面法线的几何体。导出 OBJ 和 STL 时使用模型的默认姿势。",
  converted: "导入保留基础颜色的静态网格。PLY 最大 32 MiB，FBX 最大 16 MiB，DAE 最大 8 MiB。",
  featureTitle: "走进 Trivor",
  workspace: "Trivor 工作区",
  screenshot: "Trivor 工作区中的相机模型、模型库、动画时间轴和检查器",
  expand: "放大查看工作区",
  close: "关闭工作区截图",
  pan: "左右滑动，查看工作区细节",
  finderTitle: "在访达中，按空格预览",
  finderBody:
    "直接旋转、缩放 GLB 和 glTF 模型。进入 Trivor 后，同一入口就能打开文件或文件夹，按 ⌘F 搜索模型库。",
  largeTitle: "大模型先看概览",
  largeBody: "先查看大型 GLB 或 glTF 的结构，再逐步加载网格与贴图细节。模型细化时，当前视角保持不变。",
  animationTitle: "停在想看的那一帧",
  animationBody: "切换动画片段，以 0.25 到 2 倍速播放，或拖动时间轴定格。打开线框，检查三角网格。",
  exportTitle: "一键复制画面，批量导出四视图",
  exportBody: "调好颜色和透明度，按 ⇧⌘C 复制透明 PNG。也可以一次导出同一姿势的正、右、背、左四张正交图。",
  faqTitle: "常见问题",
  feedback: "在 GitHub 上提问",
  installQ: "怎样安装 Trivor？",
  installA:
    "从 GitHub 发布页下载 DMG，打开后将 Trivor 拖入「应用程序」。通用安装包适用于搭载 Apple Silicon 或 Intel 的 Mac，最低系统要求为 macOS 13 Ventura。",
  openQ: "为什么 macOS 会阻止首次打开？",
  openA:
    "当前版本使用临时签名，尚未通过 Apple 公证。确认安装包来自官方仓库且可信后，先尝试打开一次，再到「系统设置 → 隐私与安全性」中为 Trivor 选择「仍要打开」。",
  previewQ: "访达支持预览哪些文件？",
  previewA:
    "支持自包含 GLB，以及使用内嵌资源或可读取同目录资源的 glTF。如未启用，在系统设置中搜索「扩展」，在 Quick Look 下启用 Trivor GLB & glTF Preview 和 Trivor GLB & glTF Thumbnail。",
  budgetQ: "访达能预览多大的模型？",
  budgetA:
    "Trivor 会根据硬件和当前负载，在 128、256、384 和 512 MiB 四档中自动选择文件上限。几何数据、贴图和场景复杂度也会影响预览。后台缩略图的文件上限是 64 MiB。更大的模型可在主应用中渐进预览。",
  localQ: "模型会上传到云端吗？",
  localA: "打开、转换和渲染都在 Mac 本地完成。离线也能查看模型，包括使用 Draco、meshopt 或 KTX2 的文件。",
  historyQ: "在哪里下载旧版本？",
  history: "历史版本",
  copyright: "© 2026 imboni 与贡献者",
};

// Keep the English, script-free document as the source for switching back.
const translations = [
  ["[data-i18n]", "i18n", "textContent"],
  ["[data-alt]", "alt", "alt"],
  ["[data-label]", "label", "ariaLabel"],
].flatMap(([selector, key, property]) =>
  Array.from(document.querySelectorAll(selector), (element) => ({
    element,
    property,
    key: element.dataset[key],
    original: property === "ariaLabel" ? element.getAttribute("aria-label") : element[property],
  })),
);
const englishTitle = document.title;
const englishDescription = $('meta[name="description"]').content;
const menu = $("#menu");
const navigation = $("#navigation");
const compact = matchMedia("(max-width: 800px)");

function setMenu(open) {
  menu.setAttribute("aria-expanded", String(open));
  navigation.classList.toggle("is-open", open);
}
menu.hidden = false;
menu.onclick = () => {
  const open = menu.getAttribute("aria-expanded") !== "true";
  setMenu(open);
  if (open) navigation.querySelector("a").focus({ preventScroll: true });
};
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target)) setMenu(false);
});
document.addEventListener("focusin", (event) => {
  if (!navigation.contains(event.target) && event.target !== menu) setMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && navigation.classList.contains("is-open")) {
    setMenu(false);
    menu.focus({ preventScroll: true });
  }
});
compact.addEventListener("change", () => setMenu(false));

function readPreference(key) {
  try {
    return localStorage.getItem("trivor-site-" + key);
  } catch {
    return null;
  }
}
function remember(key, value) {
  try {
    localStorage.setItem("trivor-site-" + key, value);
  } catch {
    /* Private browsing */
  }
}

const saved = readPreference("lang");
const languages = navigator.languages?.length ? navigator.languages : [navigator.language];
let chinese = saved === "zh" || (saved !== "en" && languages.some((lang) => /^zh/i.test(lang)));
let light = root.dataset.theme === "light";
let render;
let saveError = false;
const notice = $(".notice");
function localize() {
  root.lang = chinese ? "zh-Hans" : "en";
  document.title = chinese ? zh.title : englishTitle;
  $('meta[property="og:title"]').content = document.title;
  for (const meta of document.querySelectorAll(
    'meta[name="description"],meta[property="og:description"]',
  )) {
    meta.content = chinese ? zh.meta : englishDescription;
  }
  for (const { element, property, key, original } of translations) {
    const value = chinese ? zh[key] : original;
    if (property === "ariaLabel") element.setAttribute("aria-label", value);
    else element[property] = value;
  }
  langButton.querySelector("span").textContent = chinese ? "EN" : "中文";
  langButton.setAttribute("aria-label", chinese ? "Switch to English" : "切换到中文");
  themeButton.setAttribute(
    "aria-label",
    chinese
      ? light
        ? "切换为深色"
        : "切换为浅色"
      : light
        ? "Switch to dark appearance"
        : "Switch to light appearance",
  );
  if (saveError)
    notice.textContent = chinese ? "无法保存 PNG，请重试" : "Could not save the PNG. Try again.";
}
function setTheme() {
  const theme = light ? "light" : "dark";
  root.dataset.theme = theme;
  $('meta[name="theme-color"]').content = light ? "#eff5ff" : "#080e1c";
  const path = "assets/screenshot-" + theme;
  const version = "?v=" + root.dataset.siteVersion;
  preview.querySelector("source").srcset = path + ".webp" + version;
  preview.querySelector("img").src = path + ".png" + version;
  $('meta[property="og:image"]').content = new URL(path + ".png" + version, document.baseURI).href;
  draw();
}

langButton.onclick = () => {
  chinese = !chinese;
  remember("lang", chinese ? "zh" : "en");
  localize();
};
themeButton.onclick = () => {
  light = !light;
  remember("theme", light ? "light" : "dark");
  setTheme();
  localize();
};
system.addEventListener("change", (event) => {
  if (["dark", "light"].includes(readPreference("theme"))) return;
  light = event.matches;
  setTheme();
  localize();
});
for (const link of document.querySelectorAll("a[data-href]")) {
  if (link.dataset.href === "release-notes") link.href = RELEASE_NOTES_URL;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
}

if (typeof dialog.showModal === "function") {
  const enlarge = $("#enlarge");
  enlarge.hidden = false;
  preview.onclick = () => {
    const image = preview.querySelector("img");
    const full = image.cloneNode();
    full.loading = "eager";
    full.src = image.currentSrc || image.src;
    const expanded = dialog.querySelector(".expanded");
    expanded.replaceChildren(full);
    dialog.showModal();
    expanded.scrollLeft = (expanded.scrollWidth - expanded.clientWidth) / 2;
  };
  dialog.onclick = (event) => {
    if (event.target === dialog) dialog.close();
  };
  $("#close-preview").onclick = () => dialog.close();
  dialog.onclose = () => {
    dialog.querySelector(".expanded").replaceChildren();
    enlarge.focus({ preventScroll: true });
  };
}

const stage = $(".stage");
const terrain = $(".terrain");
stage.addEventListener("pointermove", (event) => {
  if (reduceMotion.matches || event.pointerType !== "mouse") return;
  terrain.style.setProperty("--dx", (event.clientX / innerWidth - 0.5) * 18 + "px");
  terrain.style.setProperty("--dy", (event.clientY / innerHeight - 0.5) * 11 + "px");
});
function centerTerrain() {
  terrain.style.removeProperty("--dx");
  terrain.style.removeProperty("--dy");
}
stage.addEventListener("pointerleave", centerTerrain);
reduceMotion.addEventListener("change", centerTerrain);

const spin = $("#spin");
const wire = $("#mesh");
const initial = { yaw: 30, pitch: 18 };
let pose = { ...initial };
let playing = false;
let visible = true;
let frame = 0;
let previous = 0;
let drag;
function draw() {
  render?.(pose.yaw, pose.pitch, wire.getAttribute("aria-pressed") === "true", light);
}
function tick(time) {
  if (previous) pose.yaw = (pose.yaw + Math.min(time - previous, 60) * 0.032) % 360;
  previous = time;
  draw();
  frame = requestAnimationFrame(tick);
}
function syncPlayback() {
  cancelAnimationFrame(frame);
  previous = 0;
  if (playing && visible && !document.hidden && render) frame = requestAnimationFrame(tick);
}
function play(value) {
  playing = value;
  spin.setAttribute("aria-pressed", String(playing));
  syncPlayback();
}
function rotate(dx, dy) {
  pose.yaw = (pose.yaw + dx) % 360;
  pose.pitch = Math.max(-80, Math.min(80, pose.pitch - dy));
  draw();
}
function resize() {
  const ratio = Math.min(Math.max(devicePixelRatio || 1, 1.5), 2);
  canvas.width = Math.round(canvas.clientWidth * ratio);
  canvas.height = Math.round(canvas.clientHeight * ratio);
  draw();
}
function reset() {
  play(false);
  pose = { ...initial };
  wire.setAttribute("aria-pressed", "false");
  draw();
}
canvas.onpointerdown = (event) => {
  if (!event.isPrimary || event.button !== 0) return;
  play(false);
  canvas.setPointerCapture(event.pointerId);
  drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
};
canvas.onlostpointercapture = () => {
  drag = undefined;
};
canvas.onpointermove = (event) => {
  if (event.pointerId !== drag?.id) return;
  const speed = 260 / canvas.clientWidth;
  rotate((event.clientX - drag.x) * speed, (event.clientY - drag.y) * speed);
  drag.x = event.clientX;
  drag.y = event.clientY;
};
canvas.onkeydown = (event) => {
  const moves = { ArrowUp: [0, -10], ArrowDown: [0, 10], ArrowRight: [12, 0], ArrowLeft: [-12, 0] };
  if (event.key === "Home") reset();
  else if (Object.hasOwn(moves, event.key)) {
    play(false);
    rotate(...moves[event.key]);
  } else return;
  event.preventDefault();
};
spin.onclick = () => play(!playing);
wire.onclick = () => {
  wire.setAttribute("aria-pressed", String(wire.getAttribute("aria-pressed") !== "true"));
  draw();
};
$("#reset-view").onclick = reset;
$("#save").onclick = () => {
  // Capture the current frame before the browser discards the WebGL back buffer.
  saveError = false;
  notice.textContent = "";
  draw();
  canvas.toBlob((blob) => {
    if (!blob) {
      saveError = true;
      localize();
      return;
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "Trivor-Orbit.png";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }, "image/png");
};

function showDemo(ready) {
  canvas.hidden = !ready;
  $(".poster").hidden = ready;
  $(".controls").hidden = !ready;
  $(".drag-hint").hidden = !ready;
}
async function mountDemo() {
  try {
    const { cameraRenderer } = await import("./camera.js" + new URL(import.meta.url).search);
    render = cameraRenderer(canvas);
    showDemo(true);
    resize();
  } catch {
    render = undefined;
    showDemo(false);
  }
}
document.addEventListener("visibilitychange", syncPlayback);
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  syncPlayback();
}).observe(canvas);
new ResizeObserver(() => {
  if (render) resize();
}).observe($(".viewport"));
canvas.addEventListener("webglcontextlost", (event) => {
  event.preventDefault();
  play(false);
  render = undefined;
  showDemo(false);
});
canvas.addEventListener("webglcontextrestored", mountDemo);
setTheme();
localize();
mountDemo();
