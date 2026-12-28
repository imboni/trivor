const RELEASES_URL = "https://github.com/imboni/trivor/releases/latest";
const RELEASE_NOTES_URL = "https://github.com/imboni/trivor/releases/tag/v0.6.0";
const RELEASES_ALL_URL = "https://github.com/imboni/trivor/releases";
const REPO_URL = "https://github.com/imboni/trivor";
const ISSUES_URL = "https://github.com/imboni/trivor/issues";

const copy = {
  en: {
    metaDescription:
      "Trivor 0.6.0 for macOS. Play GLB and glTF animations, inspect seven 3D formats, preview in Finder and export PNG, OBJ or STL.",
    screenshotAlt: "The Trivor workspace showing a 3D camera, animation timeline and material inspector",
    langToggle: "Switch to Chinese",
    themeToggle: "Toggle theme",
    download: "Download for macOS",
    releaseNotes: "New in 0.6.0 · Animation & export",
    heroBrandSub: "极视",
    heroTagline: "See every dimension.",
    heroQuote: "Blank as paper—awaiting the stroke of mountains.",
    heroDesc:
      "Open a model or folder in one dialog. Explore the details, play an animation and save the frame you want. Your models stay on your Mac.",
    heroMeta: "macOS 13+ · Apple Silicon & Intel · Free",
    linkFeatures: "Features",
    linkFaq: "FAQ",
    linkGitHub: "GitHub",
    featuresTitle: "Built for quick inspection",
    featureViewTitle: "Play, pause, inspect",
    featureViewDesc: "Switch GLB or glTF clips, scrub to a pose and play at 0.25× to 2× speed. Turn on wireframe to inspect the mesh.",
    featureBrowseTitle: "One library, seven formats",
    featureBrowseDesc: "Open GLB, glTF, OBJ and STL or import static PLY, FBX and DAE meshes. Drop folders together and press ⌘F to search.",
    featureMacTitle: "Preview right in Finder",
    featureMacDesc: "Press Space on a GLB or glTF to rotate, zoom and fit the model. Finder also shows thumbnails, with a simplified view for some heavy assets.",
    featureCutoutTitle: "Take a frame or a mesh",
    featureCutoutDesc:
      "Adjust colors, copy a transparent PNG or save four views. Export GLB, embedded glTF or static geometry as OBJ or STL.",
    featureAdaptiveTitle: "More room on capable Macs",
    featureAdaptiveDesc: "Quick Look adjusts capacity to your memory, GPU and system conditions, with four file budgets from 128 to 512 MiB.",
    featureLargeTitle: "Large models, in stages",
    featureLargeDesc: "Start with a lightweight overview of large GLB or glTF assets in the app, then load more detail while keeping your view.",
    faqTitle: "FAQ",
    faqQ1: "How do I install Trivor?",
    faqA1: "Download the DMG, drag Trivor to Applications, then launch it from Launchpad or Finder.",
    faqQ2: "macOS says Trivor can't be opened — what should I do?",
    faqA2:
      "The current release is ad-hoc signed and has not been notarized by Apple. If macOS blocks it, try opening it once, then go to System Settings → Privacy & Security and choose Open Anyway for Trivor.",
    faqQ3: "Which file formats are supported?",
    faqA3: "The app opens GLB, glTF, OBJ and STL. Static mesh imports support PLY up to 32 MiB, FBX up to 16 MiB and DAE up to 8 MiB. Finder supports self-contained GLB and glTF with embedded or accessible same-folder resources.",
    faqQ4: "What are the system requirements?",
    faqA4: "macOS 13 Ventura or later. The universal app runs on Apple Silicon and Intel. We tested 0.6.0 on macOS 27.3.1 with Apple Silicon.",
    faqQ6: "How large can a Finder preview be?",
    faqA6: "Space previews use file budgets of 128, 256, 384 or 512 MiB, selected automatically. Decoded textures, geometry and scene complexity also count; memory or thermal pressure can lower capacity. Background thumbnails keep a 64 MiB file limit. Open larger models in the app for progressive previews.",
    faqQ7: "How do I enable Finder previews?",
    faqA7: "Install Trivor in Applications, select a supported GLB or glTF and press Space. If needed, search System Settings for Extensions and enable Trivor GLB & glTF Preview and Trivor GLB & glTF Thumbnail under Quick Look.",
    faqQ5: "Where can I find previous releases?",
    faqA5: "Browse all releases on GitHub",
    footerCopy: "Copyright © 2026 imboni and contributors.",
    footerReleases: "Release history",
    footerIssues: "Feedback",
  },
  zh: {
    metaDescription: "Trivor（极视）0.6.0 是 macOS 三维模型查看器。支持七种模型格式、GLB 和 glTF 动画、访达预览、四视图 PNG 和 OBJ、STL 导出。",
    screenshotAlt: "Trivor 中的三维相机模型、动画时间轴与材质检查器",
    langToggle: "Switch to English",
    themeToggle: "切换主题",
    download: "下载 macOS 版",
    releaseNotes: "0.6.0 新功能 · 动画与导出",
    heroBrandSub: "极视",
    heroTagline: "所见即三维。",
    heroQuote: "空阔如纸，等一笔山河。",
    heroDesc: "在同一个窗口选择模型或文件夹。查看细节、播放动画，停在喜欢的一帧就能导出。模型始终在 Mac 本地处理。",
    heroMeta: "macOS 13+ · Apple Silicon 与 Intel · 免费",
    linkFeatures: "功能",
    linkFaq: "常见问题",
    linkGitHub: "GitHub",
    featuresTitle: "随手查看，不必折腾",
    featureViewTitle: "停在想看的那一帧",
    featureViewDesc: "切换 GLB 或 glTF 的动画片段，拖动时间轴，选择 0.25 到 2 倍速播放。打开线框还能检查网格。",
    featureBrowseTitle: "一个模型库，七种格式",
    featureBrowseDesc: "打开 GLB、glTF、OBJ 和 STL，或导入 PLY、FBX、DAE 静态网格。一次拖入多个文件夹，按 ⌘F 快速搜索。",
    featureMacTitle: "访达里，空格即预览",
    featureMacDesc: "选中 GLB 或 glTF 后按空格，即可旋转、缩放和适应视图。访达也能显示缩略图，部分复杂模型会生成简化版。",
    featureCutoutTitle: "导出画面或网格",
    featureCutoutDesc: "调好颜色，复制透明 PNG 或一次保存四个视角。也可导出 GLB、单文件 glTF，或将静态网格保存为 OBJ、STL。",
    featureAdaptiveTitle: "好硬件，更大预览容量",
    featureAdaptiveDesc: "根据内存、GPU 和系统状态自动选择四档 Quick Look 容量，文件预算从 128 到 512 MiB。",
    featureLargeTitle: "大模型，先概览再细化",
    featureLargeDesc: "在主应用中先查看大型 GLB、glTF 的轻量概览，再逐步加载细节，细化时保留当前观察视角。",
    faqTitle: "常见问题",
    faqQ1: "如何安装 Trivor？",
    faqA1: "下载 .dmg，将 Trivor 拖入「应用程序」，从启动台或访达打开即可。",
    faqQ2: "提示「应用程序 Trivor.app 无法打开」？",
    faqA2:
      "当前版本采用临时签名，尚未通过 Apple 公证。如果系统阻止打开，请先尝试启动一次，再前往「系统设置 → 隐私与安全性」，为 Trivor 选择「仍要打开」。",
    faqQ3: "支持哪些格式？",
    faqA3: "主应用支持 GLB、glTF、OBJ 和 STL。静态网格导入支持 PLY（最大 32 MiB）、FBX（16 MiB）和 DAE（8 MiB）。访达支持自包含 GLB，以及资源内嵌或同目录资源可读取的 glTF。",
    faqQ4: "需要什么系统？",
    faqA4: "最低 macOS 13 Ventura。通用安装包支持 Apple Silicon 与 Intel。0.6.0 已在搭载 Apple Silicon 的 macOS 27.3.1 设备上实测。",
    faqQ6: "访达能预览多大的模型？",
    faqA6: "空格预览自动选择 128、256、384 或 512 MiB 文件预算，还会检查解码后的贴图、几何和场景复杂度。内存压力或过热时会收紧容量。后台缩略图保持 64 MiB 文件上限；更大的模型请在主应用中渐进预览。",
    faqQ7: "如何启用访达预览？",
    faqA7: "将 Trivor 安装到「应用程序」，在访达选中支持的 GLB 或 glTF 后按空格。若未启用，在系统设置中搜索「扩展」，在 Quick Look 下启用 Trivor GLB & glTF Preview 和 Trivor GLB & glTF Thumbnail。",
    faqQ5: "如何获取历史版本？",
    faqA5: "在 GitHub 查看全部发布版本",
    footerCopy: "Copyright © 2026 imboni and contributors.",
    footerReleases: "版本记录",
    footerIssues: "反馈",
  },
};

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const THEME_META = {
  dark: {
    themeColor: "#121316",
    ogImage: "assets/screenshot-dark.png?v=0.6.0",
  },
  light: {
    themeColor: "#e8ebf2",
    ogImage: "assets/screenshot-light.png?v=0.6.0",
  },
};

function applyThemeMeta(theme) {
  const meta = THEME_META[theme];
  if (!meta) return;
  const themeColor = document.getElementById("theme-color");
  const ogImage = document.getElementById("og-image");
  if (themeColor) themeColor.setAttribute("content", meta.themeColor);
  if (ogImage) ogImage.setAttribute("content", meta.ogImage);
}

function detectLang() {
  const saved = localStorage.getItem("trivor-site-lang");
  if (saved === "en" || saved === "zh") return saved;
  const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
  return langs.some((lang) => lang.toLowerCase().startsWith("zh")) ? "zh" : "en";
}

function detectTheme() {
  const saved = localStorage.getItem("trivor-site-theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function langToggleLabel(lang) {
  return lang === "zh" ? "EN" : "中文";
}

function applyLang(lang) {
  const strings = copy[lang];
  document.documentElement.lang = lang === "zh" ? "zh-Hans" : "en";

  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (!key || !(key in strings)) return;
    el.textContent = strings[key];
  });

  document.querySelectorAll("[data-i18n-alt]").forEach((el) => {
    const key = el.getAttribute("data-i18n-alt");
    if (!key || !(key in strings)) return;
    el.setAttribute("alt", strings[key]);
  });

  const meta = document.querySelector('meta[name="description"]');
  if (meta) meta.setAttribute("content", strings.metaDescription);
  const ogDescription = document.querySelector('meta[property="og:description"]');
  if (ogDescription) ogDescription.setAttribute("content", strings.metaDescription);

  document.title =
    lang === "zh" ? "Trivor — macOS 3D 模型查看器" : "Trivor — macOS 3D Model Viewer";

  const brandSub = document.querySelector(".hero-brand-sub");
  if (brandSub) brandSub.hidden = lang !== "zh";

  const langToggle = document.getElementById("lang-toggle");
  if (langToggle) {
    langToggle.textContent = langToggleLabel(lang);
    langToggle.setAttribute("aria-label", strings.langToggle);
  }

  const themeToggle = document.getElementById("theme-toggle");
  if (themeToggle) themeToggle.setAttribute("aria-label", strings.themeToggle);

  localStorage.setItem("trivor-site-lang", lang);
}

function applyTheme(theme, { animate = false } = {}) {
  document.documentElement.dataset.theme = theme;
  applyThemeMeta(theme);

  const toggle = document.getElementById("theme-toggle");
  if (toggle) {
    toggle.textContent = theme === "dark" ? "☀" : "☾";
    if (animate && !reducedMotion()) {
      toggle.classList.remove("is-spinning");
      void toggle.offsetWidth;
      toggle.classList.add("is-spinning");
    }
  }

  localStorage.setItem("trivor-site-theme", theme);
}

function bindExternalLinks() {
  const map = {
    releases: RELEASES_URL,
    "release-notes": RELEASE_NOTES_URL,
    "releases-all": RELEASES_ALL_URL,
    repo: REPO_URL,
    issues: ISSUES_URL,
  };

  document.querySelectorAll("[data-href]").forEach((el) => {
    const key = el.getAttribute("data-href");
    const href = key ? map[key] : null;
    if (!href) return;
    el.setAttribute("href", href);
    el.setAttribute("target", "_blank");
    el.setAttribute("rel", "noopener noreferrer");
  });
}

/** Mouse parallax for the perspective grid background. */
function bindGridParallax() {
  if (reducedMotion()) return;

  const viewportBg = document.getElementById("viewport-bg");
  const scene = document.getElementById("perspective-scene");
  const layerFar = document.getElementById("grid-far");
  const layerNear = document.getElementById("grid-near");
  const glow = document.getElementById("perspective-glow");
  if (!viewportBg || !scene || !layerFar || !layerNear || !glow) return;

  const target = { x: 0, y: 0 };
  const current = { x: 0, y: 0 };
  let idleTimer = null;
  let ticking = false;
  const epsilon = 0.0008;

  const applyParallax = () => {
    const tiltX = 61 + current.y * -1.6;
    const driftX = current.x * 22;
    const driftZ = current.y * 12;
    const glowX = 50 + current.x * 14;
    const glowY = 70 + current.y * 6;

    scene.style.perspectiveOrigin = `${50 + current.x * 7}% ${30 + current.y * 5}%`;
    glow.style.setProperty("--grid-glow-x", `${glowX}%`);
    glow.style.setProperty("--grid-glow-y", `${glowY}%`);

    layerNear.style.transform =
      `rotateX(${tiltX}deg) rotateZ(${current.x * -0.7}deg) translate3d(${driftX}px, -150px, ${driftZ}px)`;
    layerFar.style.transform =
      `rotateX(${tiltX}deg) rotateZ(${current.x * -0.35}deg) translate3d(${driftX * 0.4}px, -150px, ${driftZ * 0.4 - 70}px)`;
  };

  const needsTick = () =>
    Math.abs(target.x - current.x) > epsilon || Math.abs(target.y - current.y) > epsilon;

  const tick = () => {
    ticking = false;
    current.x += (target.x - current.x) * 0.07;
    current.y += (target.y - current.y) * 0.07;
    applyParallax();
    if (needsTick()) scheduleTick();
  };

  const scheduleTick = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(tick);
  };

  const markActive = () => {
    viewportBg.classList.remove("is-grid-idle");
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => viewportBg.classList.add("is-grid-idle"), 2200);
  };

  window.addEventListener(
    "mousemove",
    (e) => {
      target.x = e.clientX / window.innerWidth - 0.5;
      target.y = e.clientY / window.innerHeight - 0.5;
      markActive();
      scheduleTick();
    },
    { passive: true },
  );

  applyParallax();
}

function revealGroup(group) {
  group.classList.add("is-in");
  group.querySelectorAll(".motion-child").forEach((child, index) => {
    child.style.setProperty("--motion-delay", `${index * 90}ms`);
  });
}

function revealElement(el) {
  el.classList.add("is-in");
}

function bindScrollMotion() {
  const targets = document.querySelectorAll("[data-reveal-group], .motion-scroll");
  if (!targets.length) return;

  if (reducedMotion()) {
    targets.forEach((el) => {
      if (el.hasAttribute("data-reveal-group")) revealGroup(el);
      else revealElement(el);
    });
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        if (el.hasAttribute("data-reveal-group")) revealGroup(el);
        else revealElement(el);
        observer.unobserve(el);
      });
    },
    { threshold: 0.08, rootMargin: "0px 0px -5% 0px" },
  );

  targets.forEach((el) => observer.observe(el));

  // Catch elements already in view (e.g. short pages).
  requestAnimationFrame(() => {
    targets.forEach((el) => {
      if (el.classList.contains("is-in")) return;
      const rect = el.getBoundingClientRect();
      if (rect.top < window.innerHeight && rect.bottom > 0) {
        if (el.hasAttribute("data-reveal-group")) revealGroup(el);
        else revealElement(el);
        observer.unobserve(el);
      }
    });
  });
}

function init() {
  applyLang(detectLang());
  applyTheme(detectTheme());
  bindExternalLinks();
  bindGridParallax();
  bindScrollMotion();

  document.getElementById("lang-toggle")?.addEventListener("click", () => {
    const next = document.documentElement.lang === "zh-Hans" ? "en" : "zh";
    applyLang(next);
  });

  document.getElementById("theme-toggle")?.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next, { animate: true });
  });
}

init();
