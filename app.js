/* ============================================================================
   ARCADYA — Student Platform Frontend Logic (Pure JS + Supabase v2)
   Connects to: sections, subjects, chapters, study_materials, announcements
   Private PDF access via signed URLs (bucket configured in config.js)
   ============================================================================ */

(function () {
  "use strict";

  // 1. CONFIG & INITIALIZATION
  const CFG = window.ARCADYA_CONFIG || {};
  const BUCKET = CFG.STORAGE_BUCKET || "study-materials";
  const SIGNED_EXPIRES = Number(CFG.SIGNED_URL_EXPIRES_IN) || 3600;
  const BOOKMARKS_KEY = "arcadya_saved_materials_v1";

  let sbClient = null;
  let realtimeChannel = null;
  let realtimeRefreshTimer = null;
  let isLiveConnected = false;

  // Global App State
  const state = {
    view: "home", // "home" | "explore" | "notices" | "saved"
    loading: true,
    error: null,
    lastSyncedAt: null,

    // Raw data from Supabase
    sections: [],
    subjects: [],
    chapters: [],
    materials: [],
    announcements: [],

    // Lookups
    sectionMap: new Map(),
    subjectMap: new Map(),
    chapterMap: new Map(),

    // Explore drill-down & filters
    selectedSectionId: null,
    selectedSubjectId: null,
    selectedChapterId: null,
    searchQuery: "",
    selectedMaterialType: "all",
    selectedNoticeTag: "all",

    // Local bookmarks (Set of material UUIDs)
    bookmarks: loadBookmarks(),

    // Active PDF modal material
    activeMaterial: null,
  };

  // DOM references
  const appRoot = document.getElementById("appRoot");
  const refreshBtn = document.getElementById("refreshBtn");
  const toastContainer = document.getElementById("toastContainer");
  const brandNameEl = document.getElementById("brandName");
  const brandTaglineEl = document.getElementById("brandTagline");
  const adminLinkEl = document.getElementById("adminLink");

  // Modal references
  const pdfModal = document.getElementById("pdfModal");
  const pdfModalTitle = document.getElementById("pdfModalTitle");
  const pdfModalMeta = document.getElementById("pdfModalMeta");
  const pdfFrame = document.getElementById("pdfFrame");
  const pdfLoader = document.getElementById("pdfLoader");
  const pdfTip = document.getElementById("pdfTip");
  const pdfOpenTabBtn = document.getElementById("pdfOpenTabBtn");
  const pdfDownloadBtn = document.getElementById("pdfDownloadBtn");
  const pdfCloseBtn = document.getElementById("pdfCloseBtn");

  // 2. HELPERS (SECURITY, FORMATTING, STORAGE)
  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatLabel(raw) {
    if (!raw) return "General";
    return String(raw)
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!n || n <= 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }

  function isAndroidWebView() {
    const isNativeCap = Boolean(
      window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === "function" &&
      window.Capacitor.isNativePlatform()
    );
    const ua = navigator.userAgent || "";
    return isNativeCap || (/Android/i.test(ua) && /;\s*wv\)/i.test(ua));
  }

  function sanitizeFilename(title) {
    const clean = String(title || "arcadya-document")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 72);
    return `${clean || "arcadya-document"}.pdf`;
  }

  function loadBookmarks() {
    try {
      const raw = localStorage.getItem(BOOKMARKS_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      return new Set(Array.isArray(parsed) ? parsed : []);
    } catch {
      return new Set();
    }
  }

  function saveBookmarks() {
    try {
      localStorage.setItem(BOOKMARKS_KEY, JSON.stringify([...state.bookmarks]));
    } catch {
      // Ignore storage quota errors in restricted webviews
    }
  }

  function showToast(message, type = "info") {
    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    toast.textContent = message;
    toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateY(-8px)";
      toast.style.transition = "opacity 180ms ease, transform 180ms ease";
      setTimeout(() => toast.remove(), 220);
    }, 3200);
  }

  function isExamSection(section) {
    const blob = `${section.category || ""} ${section.slug || ""} ${section.title || ""}`.toLowerCase();
    return /\b(ssc|rrb|je|ae|exam|exams|competitive|gate|btsc|bpsc|psu|bhel)\b/.test(blob);
  }

  function getSectionIcon(section) {
    if (isExamSection(section)) return "⚡";
    const match = `${section.title || ""} ${section.slug || ""}`.match(/(?:sem|semester)[\s\-_]*([1-6])/i);
    if (match) return `S${match[1]}`;
    return "📘";
  }

  function getMaterialTypeBadgeClass(type) {
    const t = String(type || "").toLowerCase();
    if (t.includes("pyq") || t.includes("paper") || t.includes("question")) return "badge-warning";
    if (t.includes("syllabus")) return "badge-cyan";
    if (t.includes("formula") || t.includes("short") || t.includes("cheat")) return "badge-success";
    return "";
  }

  function getTagBadgeClass(tag) {
    const t = String(tag || "").toLowerCase();
    if (t.includes("exam") || t.includes("urgent") || t.includes("alert")) return "badge-danger";
    if (t.includes("important") || t.includes("notice")) return "badge-warning";
    if (t.includes("new") || t.includes("update") || t.includes("pdf")) return "badge-success";
    return "badge-cyan";
  }

  function getMaterialContextLine(m) {
    const parts = [];
    const sec = state.sectionMap.get(m.section_id);
    const sub = state.subjectMap.get(m.subject_id);
    const ch = state.chapterMap.get(m.chapter_id);
    if (sec) parts.push(sec.title);
    if (sub) parts.push(sub.code ? `${sub.code} · ${sub.name}` : sub.name);
    if (ch) parts.push(ch.chapter_number ? `Ch ${ch.chapter_number}: ${ch.title}` : ch.title);
    return parts.join(" • ");
  }

  function getFilteredMaterials(options = {}) {
    const {
      sectionId = null,
      subjectId = null,
      chapterId = null,
      onlyDirectSection = false,
      onlyDirectSubject = false,
      onlyBookmarked = false,
      query = "",
      materialType = "all",
    } = options;

    const q = query.trim().toLowerCase();

    return state.materials.filter((m) => {
      if (onlyBookmarked && !state.bookmarks.has(m.id)) return false;
      if (sectionId && m.section_id !== sectionId) return false;
      if (onlyDirectSection && m.subject_id) return false;
      if (subjectId && m.subject_id !== subjectId) return false;
      if (onlyDirectSubject && m.chapter_id) return false;
      if (chapterId && m.chapter_id !== chapterId) return false;
      if (materialType !== "all" && (m.material_type || "").toLowerCase() !== materialType.toLowerCase()) {
        return false;
      }

      if (q) {
        const sec = state.sectionMap.get(m.section_id);
        const sub = state.subjectMap.get(m.subject_id);
        const ch = state.chapterMap.get(m.chapter_id);
        const haystack = [
          m.title,
          m.description,
          m.material_type,
          sec?.title,
          sec?.slug,
          sub?.name,
          sub?.code,
          ch?.title,
          ch?.chapter_number ? `chapter ${ch.chapter_number} ch ${ch.chapter_number}` : "",
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();

        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }

  function rebuildMaps() {
    state.sectionMap = new Map(state.sections.map((s) => [s.id, s]));
    state.subjectMap = new Map(state.subjects.map((s) => [s.id, s]));
    state.chapterMap = new Map(state.chapters.map((c) => [c.id, c]));

    // Prune stale selections if admin deactivated/deleted an item
    if (state.selectedSectionId && !state.sectionMap.has(state.selectedSectionId)) {
      state.selectedSectionId = null;
      state.selectedSubjectId = null;
      state.selectedChapterId = null;
    }
    if (state.selectedSubjectId && !state.subjectMap.has(state.selectedSubjectId)) {
      state.selectedSubjectId = null;
      state.selectedChapterId = null;
    }
    if (state.selectedChapterId && !state.chapterMap.has(state.selectedChapterId)) {
      state.selectedChapterId = null;
    }
  }

  // 3. SUPABASE DATA FETCH & REALTIME SYNC
  function initSupabaseClient() {
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error("Supabase SDK failed to load. Check internet connection and refresh.");
    }
    if (
      !CFG.SUPABASE_URL ||
      !CFG.SUPABASE_PUBLISHABLE_KEY ||
      String(CFG.SUPABASE_PUBLISHABLE_KEY).includes("PASTE_YOUR_")
    ) {
      throw new Error("config.js is missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY.");
    }

    sbClient = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
    });
  }

  async function fetchAllData(showToastOnDone = false) {
    state.error = null;
    try {
      const nowIso = new Date().toISOString();

      const [secRes, subRes, chRes, matRes, annRes] = await Promise.all([
        sbClient
          .from("sections")
          .select("id, slug, title, category, sort_order, is_active, created_at, updated_at")
          .eq("is_active", true)
          .order("sort_order", { ascending: true })
          .order("title", { ascending: true }),

        sbClient
          .from("subjects")
          .select("id, section_id, name, code, sort_order, is_active, created_at, updated_at")
          .eq("is_active", true)
          .order("sort_order", { ascending: true })
          .order("name", { ascending: true }),

        sbClient
          .from("chapters")
          .select("id, subject_id, chapter_number, title, sort_order, is_active, created_at, updated_at")
          .eq("is_active", true)
          .order("sort_order", { ascending: true })
          .order("chapter_number", { ascending: true })
          .order("title", { ascending: true }),

        sbClient
          .from("study_materials")
          .select(
            "id, section_id, subject_id, chapter_id, material_type, title, description, file_path, file_size_bytes, page_count, mime_type, version, is_published, is_archived, created_at, updated_at"
          )
          .eq("is_published", true)
          .eq("is_archived", false)
          .order("created_at", { ascending: false }),

        sbClient
          .from("announcements")
          .select(
            "id, title, body, tag, target_section_id, is_pinned, is_published, is_archived, published_at, created_at"
          )
          .eq("is_published", true)
          .eq("is_archived", false)
          .lte("published_at", nowIso)
          .order("is_pinned", { ascending: false })
          .order("published_at", { ascending: false }),
      ]);

      const firstErr = secRes.error || subRes.error || chRes.error || matRes.error || annRes.error;
      if (firstErr) {
        throw firstErr;
      }

      state.sections = secRes.data || [];
      state.subjects = subRes.data || [];
      state.chapters = chRes.data || [];
      state.materials = matRes.data || [];
      state.announcements = annRes.data || [];
      state.lastSyncedAt = new Date();
      rebuildMaps();

      if (showToastOnDone) {
        showToast("Library synced with latest updates.", "success");
      }
    } catch (err) {
      console.error("[ARCADYA fetch error]", err);
      state.error = err?.message || "Could not fetch study data from Supabase.";
      if (showToastOnDone) {
        showToast(state.error, "error");
      }
    } finally {
      state.loading = false;
      render();
    }
  }

  function scheduleRealtimeRefresh() {
    clearTimeout(realtimeRefreshTimer);
    realtimeRefreshTimer = setTimeout(() => {
      fetchAllData(false);
    }, 450);
  }

  function setupRealtime() {
    if (!sbClient || realtimeChannel) return;
    try {
      const tables = ["sections", "subjects", "chapters", "study_materials", "announcements"];
      let ch = sbClient.channel("arcadya-student-live");
      tables.forEach((table) => {
        ch = ch.on("postgres_changes", { event: "*", schema: "public", table }, () => {
          scheduleRealtimeRefresh();
        });
      });

      ch.subscribe((status) => {
        isLiveConnected = status === "SUBSCRIBED";
        const statusText = document.getElementById("liveStatusLabel");
        if (statusText) {
          statusText.textContent = isLiveConnected ? "Live Cloud Sync" : "Cloud Connected";
        }
      });

      realtimeChannel = ch;
    } catch (err) {
      console.warn("[ARCADYA realtime unavailable]", err);
    }
  }

  // 4. PDF SIGNED URL & MODAL VIEWER
  async function getSignedUrl(filePath, downloadName = null) {
    const options = downloadName ? { download: downloadName } : undefined;
    const { data, error } = await sbClient.storage
      .from(BUCKET)
      .createSignedUrl(filePath, SIGNED_EXPIRES, options);
    if (error || !data?.signedUrl) {
      throw new Error(error?.message || "Unable to access this PDF from private storage.");
    }
    return data.signedUrl;
  }

  async function openPdfViewer(materialId) {
    const material = state.materials.find((m) => m.id === materialId);
    if (!material) {
      showToast("Material not found.", "error");
      return;
    }

    state.activeMaterial = material;
    pdfModalTitle.textContent = material.title || "PDF Document";
    const metaParts = [
      formatLabel(material.material_type),
      material.page_count ? `${material.page_count} pages` : "",
      formatBytes(material.file_size_bytes),
      material.version && Number(material.version) > 1 ? `v${material.version}` : "",
    ].filter(Boolean);
    pdfModalMeta.textContent = metaParts.join(" · ");

    pdfFrame.classList.add("hidden");
    pdfFrame.src = "about:blank";
    pdfTip.classList.add("hidden");
    pdfLoader.classList.remove("hidden");
    pdfLoader.innerHTML = `
      <div class="spinner"></div>
      <div class="state-title">Generating secure PDF link…</div>
      <div class="state-desc">Verifying access to private storage.</div>
    `;
    pdfOpenTabBtn.href = "#";
    pdfOpenTabBtn.style.pointerEvents = "none";
    pdfOpenTabBtn.style.opacity = "0.5";

    pdfModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";

    try {
      const signedUrl = await getSignedUrl(material.file_path);
      pdfOpenTabBtn.href = signedUrl;
      pdfOpenTabBtn.style.pointerEvents = "";
      pdfOpenTabBtn.style.opacity = "";

      if (isAndroidWebView()) {
        pdfFrame.classList.add("hidden");
        pdfTip.classList.add("hidden");
        pdfLoader.classList.remove("hidden");
        pdfLoader.innerHTML = `
          <div class="state-icon">📄</div>
          <div class="state-title">Ready to open in PDF Viewer</div>
          <div class="state-desc">Android apps view multi-page PDFs smoothly in your phone's PDF reader or browser. Tap below to open or save this file.</div>
          <div class="flex items-center justify-center flex-wrap gap-2 mt-3">
            <a href="${escapeHtml(signedUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm">Open PDF</a>
            <button type="button" id="pdfModalFallbackDl" class="btn btn-secondary btn-sm">Download PDF</button>
          </div>
        `;
        const fbDl = document.getElementById("pdfModalFallbackDl");
        if (fbDl) {
          fbDl.addEventListener("click", () => downloadPdf(material.id));
        }
      } else {
        pdfFrame.src = signedUrl;
        pdfLoader.classList.add("hidden");
        pdfFrame.classList.remove("hidden");
        pdfTip.classList.remove("hidden");
      }
    } catch (err) {
      console.error("[ARCADYA PDF open error]", err);
      pdfLoader.innerHTML = `
        <div class="state-icon">⚠️</div>
        <div class="state-title">Could not open PDF</div>
        <div class="state-desc">${escapeHtml(err.message)}</div>
      `;
      showToast(err.message, "error");
    }
  }

  async function downloadPdf(materialId) {
    const material = state.materials.find((m) => m.id === materialId);
    if (!material) return;
    try {
      showToast("Preparing secure download…", "info");
      const filename = sanitizeFilename(material.title);
      const signedUrl = await getSignedUrl(material.file_path, filename);
      if (isAndroidWebView()) {
        window.open(signedUrl, "_blank", "noopener,noreferrer");
      } else {
        const a = document.createElement("a");
        a.href = signedUrl;
        a.download = filename;
        a.rel = "noopener noreferrer";
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    } catch (err) {
      console.error("[ARCADYA PDF download error]", err);
      showToast(err.message, "error");
    }
  }

  function closePdfModal() {
    pdfModal.classList.add("hidden");
    pdfFrame.src = "about:blank";
    pdfFrame.classList.add("hidden");
    pdfTip.classList.add("hidden");
    document.body.style.overflow = "";
    state.activeMaterial = null;
  }

  function toggleBookmark(materialId) {
    if (state.bookmarks.has(materialId)) {
      state.bookmarks.delete(materialId);
      showToast("Removed from Saved.", "info");
    } else {
      state.bookmarks.add(materialId);
      showToast("Saved for quick access.", "success");
    }
    saveBookmarks();
    if (state.view === "saved") {
      render();
    } else {
      // Lightweight button state update without full re-render flicker
      document.querySelectorAll(`[data-action="bookmark"][data-id="${CSS.escape(materialId)}"]`).forEach((btn) => {
        const saved = state.bookmarks.has(materialId);
        btn.classList.toggle("active", saved);
        btn.innerHTML = saved ? "★ Saved" : "☆ Save";
      });
    }
  }

  // 5. COMPONENT TEMPLATES
  function renderMaterialCard(m, showContext = true) {
    const isSaved = state.bookmarks.has(m.id);
    const context = showContext ? getMaterialContextLine(m) : "";
    const metaBadges = [];
    if (m.material_type) {
      metaBadges.push(
        `<span class="badge ${getMaterialTypeBadgeClass(m.material_type)}">${escapeHtml(formatLabel(m.material_type))}</span>`
      );
    }
    if (m.page_count) {
      metaBadges.push(`<span class="badge">${escapeHtml(m.page_count)}p</span>`);
    }
    const sizeLabel = formatBytes(m.file_size_bytes);
    if (sizeLabel) {
      metaBadges.push(`<span class="badge">${escapeHtml(sizeLabel)}</span>`);
    }
    if (m.version && Number(m.version) > 1) {
      metaBadges.push(`<span class="badge badge-cyan">v${escapeHtml(m.version)}</span>`);
    }

    return `
      <article class="material-card fade-up">
        <div class="pdf-badge-icon" aria-hidden="true">PDF</div>
        <div class="material-body">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <h3 class="material-title">${escapeHtml(m.title)}</h3>
          </div>
          ${context ? `<div class="material-sub">${escapeHtml(context)}</div>` : ""}
          ${m.description ? `<p class="card-desc mt-2" style="-webkit-line-clamp: 2;">${escapeHtml(m.description)}</p>` : ""}
          <div class="flex items-center flex-wrap gap-2 mt-2">
            ${metaBadges.join("")}
            <span class="text-muted" style="font-size: 0.72rem;">${escapeHtml(formatDate(m.created_at))}</span>
          </div>
          <div class="material-actions">
            <button type="button" class="btn btn-primary btn-sm" data-action="view-pdf" data-id="${escapeHtml(m.id)}">
              View PDF
            </button>
            <button type="button" class="btn btn-secondary btn-sm" data-action="download-pdf" data-id="${escapeHtml(m.id)}">
              Download
            </button>
            <button type="button" class="btn btn-ghost btn-sm ${isSaved ? "active" : ""}" data-action="bookmark" data-id="${escapeHtml(m.id)}" aria-label="${isSaved ? "Remove bookmark" : "Save bookmark"}">
              ${isSaved ? "★ Saved" : "☆ Save"}
            </button>
          </div>
        </div>
      </article>
    `;
  }

  function renderAnnouncementCard(a) {
    const targetSec = a.target_section_id ? state.sectionMap.get(a.target_section_id) : null;
    return `
      <article class="announcement-card ${a.is_pinned ? "pinned" : ""} fade-up">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <div class="flex items-center gap-2 flex-wrap">
            ${a.is_pinned ? `<span class="badge badge-warning">📌 Pinned</span>` : ""}
            ${a.tag ? `<span class="badge ${getTagBadgeClass(a.tag)}">${escapeHtml(formatLabel(a.tag))}</span>` : ""}
            ${targetSec ? `<span class="badge">${escapeHtml(targetSec.title)}</span>` : ""}
          </div>
          <span class="text-muted" style="font-size: 0.74rem;">${escapeHtml(formatDate(a.published_at || a.created_at))}</span>
        </div>
        <h3 class="announcement-title mt-2">${escapeHtml(a.title)}</h3>
        ${a.body ? `<p class="announcement-body">${escapeHtml(a.body)}</p>` : ""}
      </article>
    `;
  }

  function renderSectionCard(sec) {
    const subCount = state.subjects.filter((s) => s.section_id === sec.id).length;
    const matCount = state.materials.filter((m) => m.section_id === sec.id).length;
    const exam = isExamSection(sec);
    const icon = getSectionIcon(sec);

    return `
      <button type="button" class="glass-card interactive fade-up" data-action="open-section" data-id="${escapeHtml(sec.id)}">
        <div class="flex items-center justify-between gap-2 w-full">
          <div class="card-icon ${exam ? "exam" : ""}">${escapeHtml(icon)}</div>
          ${sec.category ? `<span class="badge ${exam ? "badge-warning" : ""}">${escapeHtml(formatLabel(sec.category))}</span>` : ""}
        </div>
        <div class="card-title mt-2">${escapeHtml(sec.title)}</div>
        <div class="card-meta">
          <span>${subCount} subject${subCount === 1 ? "" : "s"}</span>
          <span>${matCount} PDF${matCount === 1 ? "" : "s"}</span>
        </div>
      </button>
    `;
  }

  function renderEmptyState(icon, title, desc, actionHtml = "") {
    return `
      <div class="state-box fade-up">
        <div class="state-icon">${icon}</div>
        <div class="state-title">${escapeHtml(title)}</div>
        <div class="state-desc">${escapeHtml(desc)}</div>
        ${actionHtml}
      </div>
    `;
  }

  function renderSearchBox(placeholder = "Search notes, PYQs, subjects, chapters…") {
    return `
      <div class="search-wrap">
        <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
        </svg>
        <input
          type="search"
          id="globalSearchInput"
          class="search-input"
          placeholder="${escapeHtml(placeholder)}"
          value="${escapeHtml(state.searchQuery)}"
          autocomplete="off"
        >
        <button type="button" id="searchClearBtn" class="search-clear ${state.searchQuery ? "" : "hidden"}" aria-label="Clear search">✕</button>
      </div>
    `;
  }

  function getUniqueMaterialTypes() {
    const set = new Set();
    state.materials.forEach((m) => {
      if (m.material_type) set.add(String(m.material_type));
    });
    return [...set].sort();
  }

  function renderTypeChips() {
    const types = getUniqueMaterialTypes();
    if (!types.length) return "";
    const allChip = `<button type="button" class="chip ${state.selectedMaterialType === "all" ? "active" : ""}" data-action="filter-type" data-value="all">All</button>`;
    const typeChips = types
      .map(
        (t) =>
          `<button type="button" class="chip ${state.selectedMaterialType.toLowerCase() === t.toLowerCase() ? "active" : ""}" data-action="filter-type" data-value="${escapeHtml(t)}">${escapeHtml(formatLabel(t))}</button>`
      )
      .join("");
    return `<div class="chip-row mt-3">${allChip}${typeChips}</div>`;
  }

  // 6. VIEW RENDERERS
  function renderHomeView() {
    const pinned = state.announcements.filter((a) => a.is_pinned);
    const latestNotices = pinned.length ? pinned.slice(0, 2) : state.announcements.slice(0, 1);
    const recentMaterials = state.materials.slice(0, 6);

    // Group sections by category while keeping sort_order
    const grouped = new Map();
    state.sections.forEach((sec) => {
      const cat = sec.category ? formatLabel(sec.category) : "Study Sections";
      if (!grouped.has(cat)) grouped.set(cat, []);
      grouped.get(cat).push(sec);
    });

    const sectionGroupsHtml = state.sections.length
      ? [...grouped.entries()]
          .map(
            ([catTitle, secs]) => `
            <section class="section-block">
              <div class="section-header">
                <div>
                  <h2 class="section-title">${escapeHtml(catTitle)}</h2>
                  <p class="section-subtitle">${secs.length} section${secs.length === 1 ? "" : "s"} available</p>
                </div>
                <button type="button" class="btn btn-ghost btn-sm" data-nav="explore">View All →</button>
              </div>
              <div class="grid-sections">
                ${secs.map(renderSectionCard).join("")}
              </div>
            </section>
          `
          )
          .join("")
      : `<section class="section-block">${renderEmptyState("🗂️", "No sections yet", "Sections added from the Admin Panel will appear here automatically.")}</section>`;

    return `
      <section class="hero-card fade-up">
        <div class="hero-eyebrow">
          <span class="live-dot"></span>
          <span id="liveStatusLabel">${isLiveConnected ? "Live Cloud Sync" : "Cloud Connected"}</span>
        </div>
        <h1 class="hero-title">Civil Engineering, <span class="text-gradient">organized for exams.</span></h1>
        <p class="hero-subtitle">Diploma Semesters 1–6, SSC JE, and RRB JE notes, PYQs, formula sheets, and live updates in one fast library.</p>

        <div class="mt-4">
          ${renderSearchBox("Quick search notes, PYQs, subjects…")}
        </div>

        <div class="hero-stats">
          <div class="stat-pill">
            <div class="stat-value">${state.sections.length}</div>
            <div class="stat-label">Sections</div>
          </div>
          <div class="stat-pill">
            <div class="stat-value">${state.subjects.length}</div>
            <div class="stat-label">Subjects</div>
          </div>
          <div class="stat-pill">
            <div class="stat-value">${state.materials.length}</div>
            <div class="stat-label">PDFs Live</div>
          </div>
        </div>
      </section>

      ${
        latestNotices.length
          ? `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Latest Notices</h2>
            <button type="button" class="btn btn-ghost btn-sm" data-nav="notices">All (${state.announcements.length}) →</button>
          </div>
          <div class="flex-col gap-3">
            ${latestNotices.map(renderAnnouncementCard).join("")}
          </div>
        </section>
      `
          : ""
      }

      ${sectionGroupsHtml}

      <section class="section-block">
        <div class="section-header">
          <div>
            <h2 class="section-title">Recent Uploads</h2>
            <p class="section-subtitle">Newest published study materials</p>
          </div>
          ${state.materials.length > 6 ? `<button type="button" class="btn btn-ghost btn-sm" data-nav="explore">Browse All →</button>` : ""}
        </div>
        ${
          recentMaterials.length
            ? `<div class="grid-cards">${recentMaterials.map((m) => renderMaterialCard(m, true)).join("")}</div>`
            : renderEmptyState(
                "📄",
                "No PDFs uploaded yet",
                "Study materials published from the Admin Panel will appear here in real time."
              )
        }
      </section>
    `;
  }

  function renderExploreResultsInner() {
    const q = state.searchQuery.trim();
    const isFiltering = Boolean(q) || state.selectedMaterialType !== "all";

    // Global search/type-filter mode overrides drill-down cleanly
    if (isFiltering) {
      const results = getFilteredMaterials({
        sectionId: state.selectedSectionId,
        subjectId: state.selectedSubjectId,
        chapterId: state.selectedChapterId,
        query: q,
        materialType: state.selectedMaterialType,
      });

      const scopeNote = state.selectedChapterId
        ? `inside ${state.chapterMap.get(state.selectedChapterId)?.title || "chapter"}`
        : state.selectedSubjectId
        ? `inside ${state.subjectMap.get(state.selectedSubjectId)?.name || "subject"}`
        : state.selectedSectionId
        ? `inside ${state.sectionMap.get(state.selectedSectionId)?.title || "section"}`
        : "across entire library";

      return `
        <div class="section-header mt-4">
          <div>
            <h2 class="section-title">${results.length} result${results.length === 1 ? "" : "s"}</h2>
            <p class="section-subtitle">Searching ${escapeHtml(scopeNote)}</p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" data-action="reset-filters">Reset</button>
        </div>
        ${
          results.length
            ? `<div class="grid-cards">${results.map((m) => renderMaterialCard(m, true)).join("")}</div>`
            : renderEmptyState("🔍", "No matching PDFs", "Try a different keyword, subject name, or switch filter to All.")
        }
      `;
    }

    // Drill-down: Chapter View
    if (state.selectedChapterId) {
      const ch = state.chapterMap.get(state.selectedChapterId);
      const mats = getFilteredMaterials({ chapterId: ch.id });
      return `
        <div class="section-block">
          <div class="section-header">
            <div>
              <h2 class="section-title">${ch.chapter_number ? `Chapter ${escapeHtml(ch.chapter_number)}: ` : ""}${escapeHtml(ch.title)}</h2>
              <p class="section-subtitle">${mats.length} study material${mats.length === 1 ? "" : "s"}</p>
            </div>
          </div>
          ${
            mats.length
              ? `<div class="grid-cards">${mats.map((m) => renderMaterialCard(m, false)).join("")}</div>`
              : renderEmptyState("📂", "No PDFs in this chapter yet", "Materials uploaded for this chapter will show up here.")
          }
        </div>
      `;
    }

    // Drill-down: Subject View (Chapters + direct Subject-level PDFs)
    if (state.selectedSubjectId) {
      const sub = state.subjectMap.get(state.selectedSubjectId);
      const chapters = state.chapters.filter((c) => c.subject_id === sub.id);
      const directMats = getFilteredMaterials({ subjectId: sub.id, onlyDirectSubject: true });

      const chaptersHtml = chapters.length
        ? `
          <div class="section-block">
            <h2 class="section-title mb-2">Chapters (${chapters.length})</h2>
            <div class="grid-cards">
              ${chapters
                .map((ch) => {
                  const count = state.materials.filter((m) => m.chapter_id === ch.id).length;
                  return `
                    <button type="button" class="glass-card interactive fade-up" data-action="open-chapter" data-id="${escapeHtml(ch.id)}">
                      <div class="flex items-center justify-between gap-2 w-full">
                        <span class="badge">${ch.chapter_number ? `Chapter ${escapeHtml(ch.chapter_number)}` : "Unit"}</span>
                        <span class="text-muted" style="font-size: 0.76rem;">${count} PDF${count === 1 ? "" : "s"}</span>
                      </div>
                      <div class="card-title mt-2">${escapeHtml(ch.title)}</div>
                    </button>
                  `;
                })
                .join("")}
            </div>
          </div>
        `
        : "";

      const directMatsHtml = directMats.length
        ? `
          <div class="section-block">
            <h2 class="section-title mb-2">Subject Materials (${directMats.length})</h2>
            <div class="grid-cards">${directMats.map((m) => renderMaterialCard(m, false)).join("")}</div>
          </div>
        `
        : "";

      return (
        chaptersHtml +
        directMatsHtml +
        (!chapters.length && !directMats.length
          ? `<div class="section-block">${renderEmptyState("📘", "Nothing here yet", "Chapters or PDFs added under this subject will appear here.")}</div>`
          : "")
      );
    }

    // Drill-down: Section View (Subjects + direct Section-level PDFs + Section Notices)
    if (state.selectedSectionId) {
      const sec = state.sectionMap.get(state.selectedSectionId);
      const subjects = state.subjects.filter((s) => s.section_id === sec.id);
      const directMats = getFilteredMaterials({ sectionId: sec.id, onlyDirectSection: true });
      const secNotices = state.announcements.filter((a) => a.target_section_id === sec.id);

      const noticesHtml = secNotices.length
        ? `
          <div class="section-block">
            <h2 class="section-title mb-2">Section Notices</h2>
            <div class="flex-col gap-3">${secNotices.map(renderAnnouncementCard).join("")}</div>
          </div>
        `
        : "";

      const subjectsHtml = subjects.length
        ? `
          <div class="section-block">
            <h2 class="section-title mb-2">Subjects (${subjects.length})</h2>
            <div class="grid-cards">
              ${subjects
                .map((sub) => {
                  const chCount = state.chapters.filter((c) => c.subject_id === sub.id).length;
                  const mCount = state.materials.filter((m) => m.subject_id === sub.id).length;
                  return `
                    <button type="button" class="glass-card interactive fade-up" data-action="open-subject" data-id="${escapeHtml(sub.id)}">
                      <div class="flex items-center justify-between gap-2 w-full">
                        <div class="card-icon">📖</div>
                        ${sub.code ? `<span class="badge badge-cyan">${escapeHtml(sub.code)}</span>` : ""}
                      </div>
                      <div class="card-title mt-2">${escapeHtml(sub.name)}</div>
                      <div class="card-meta">
                        <span>${chCount} chapter${chCount === 1 ? "" : "s"}</span>
                        <span>${mCount} PDF${mCount === 1 ? "" : "s"}</span>
                      </div>
                    </button>
                  `;
                })
                .join("")}
            </div>
          </div>
        `
        : "";

      const directMatsHtml = directMats.length
        ? `
          <div class="section-block">
            <h2 class="section-title mb-2">General Materials (${directMats.length})</h2>
            <div class="grid-cards">${directMats.map((m) => renderMaterialCard(m, false)).join("")}</div>
          </div>
        `
        : "";

      return (
        noticesHtml +
        subjectsHtml +
        directMatsHtml +
        (!subjects.length && !directMats.length
          ? `<div class="section-block">${renderEmptyState("🗂️", "This section is empty", "Subjects or PDFs uploaded to this section will appear here automatically.")}</div>`
          : "")
      );
    }

    // Top-level Library: All Sections + All Recent Materials
    return `
      <div class="section-block">
        <div class="section-header">
          <h2 class="section-title">Browse by Section</h2>
          <span class="section-subtitle">${state.sections.length} active</span>
        </div>
        ${
          state.sections.length
            ? `<div class="grid-sections">${state.sections.map(renderSectionCard).join("")}</div>`
            : renderEmptyState("🗂️", "No sections yet", "Add sections from the Admin Panel to populate the library.")
        }
      </div>

      <div class="section-block">
        <div class="section-header">
          <h2 class="section-title">All Materials (${state.materials.length})</h2>
        </div>
        ${
          state.materials.length
            ? `<div class="grid-cards">${state.materials.map((m) => renderMaterialCard(m, true)).join("")}</div>`
            : renderEmptyState("📄", "Library is empty", "Published PDFs will appear here immediately.")
        }
      </div>
    `;
  }

  function renderExploreView() {
    const crumbs = [`<button type="button" class="breadcrumb-btn" data-action="crumb-root">Library</button>`];
    const sec = state.selectedSectionId ? state.sectionMap.get(state.selectedSectionId) : null;
    const sub = state.selectedSubjectId ? state.subjectMap.get(state.selectedSubjectId) : null;
    const ch = state.selectedChapterId ? state.chapterMap.get(state.selectedChapterId) : null;

    if (sec) {
      crumbs.push(`<span class="breadcrumb-sep">/</span>`);
      crumbs.push(
        sub
          ? `<button type="button" class="breadcrumb-btn" data-action="open-section" data-id="${escapeHtml(sec.id)}">${escapeHtml(sec.title)}</button>`
          : `<span class="breadcrumb-current">${escapeHtml(sec.title)}</span>`
      );
    }
    if (sub) {
      crumbs.push(`<span class="breadcrumb-sep">/</span>`);
      crumbs.push(
        ch
          ? `<button type="button" class="breadcrumb-btn" data-action="open-subject" data-id="${escapeHtml(sub.id)}">${escapeHtml(sub.name)}</button>`
          : `<span class="breadcrumb-current">${escapeHtml(sub.name)}</span>`
      );
    }
    if (ch) {
      crumbs.push(`<span class="breadcrumb-sep">/</span>`);
      crumbs.push(`<span class="breadcrumb-current">${ch.chapter_number ? `Ch ${escapeHtml(ch.chapter_number)}: ` : ""}${escapeHtml(ch.title)}</span>`);
    }

    return `
      <div class="section-header" style="margin-bottom: 10px;">
        <div>
          <h1 class="section-title" style="font-size: 1.4rem;">Study Library</h1>
          <p class="section-subtitle">Browse sections, subjects, chapters, and PDFs</p>
        </div>
      </div>

      <nav class="breadcrumbs" aria-label="Breadcrumb">${crumbs.join("")}</nav>

      ${renderSearchBox("Search notes, PYQs, syllabus, subject codes…")}
      ${renderTypeChips()}

      <div id="exploreResultsContainer">
        ${renderExploreResultsInner()}
      </div>
    `;
  }

  function renderNoticesView() {
    const tags = [...new Set(state.announcements.map((a) => a.tag).filter(Boolean))].sort();
    const filtered =
      state.selectedNoticeTag === "all"
        ? state.announcements
        : state.announcements.filter((a) => (a.tag || "").toLowerCase() === state.selectedNoticeTag.toLowerCase());

    const chips = tags.length
      ? `
        <div class="chip-row mt-3 mb-4">
          <button type="button" class="chip ${state.selectedNoticeTag === "all" ? "active" : ""}" data-action="filter-notice-tag" data-value="all">All</button>
          ${tags
            .map(
              (t) =>
                `<button type="button" class="chip ${state.selectedNoticeTag.toLowerCase() === t.toLowerCase() ? "active" : ""}" data-action="filter-notice-tag" data-value="${escapeHtml(t)}">${escapeHtml(formatLabel(t))}</button>`
            )
            .join("")}
        </div>
      `
      : "";

    return `
      <div class="section-header">
        <div>
          <h1 class="section-title" style="font-size: 1.4rem;">Notices & Updates</h1>
          <p class="section-subtitle">${state.announcements.length} published announcement${state.announcements.length === 1 ? "" : "s"}</p>
        </div>
      </div>
      ${chips}
      ${
        filtered.length
          ? `<div class="flex-col gap-3">${filtered.map(renderAnnouncementCard).join("")}</div>`
          : renderEmptyState("🔔", "No announcements right now", "New exam alerts, syllabus updates, and batch notices will appear here live.")
      }
    `;
  }

  function renderSavedView() {
    const savedList = getFilteredMaterials({ onlyBookmarked: true });
    return `
      <div class="section-header">
        <div>
          <h1 class="section-title" style="font-size: 1.4rem;">Saved PDFs</h1>
          <p class="section-subtitle">Bookmarked on this device for quick revision</p>
        </div>
        ${savedList.length ? `<button type="button" class="btn btn-danger btn-sm" data-action="clear-bookmarks">Clear All</button>` : ""}
      </div>
      ${
        savedList.length
          ? `<div class="grid-cards">${savedList.map((m) => renderMaterialCard(m, true)).join("")}</div>`
          : renderEmptyState(
              "🔖",
              "No saved PDFs yet",
              "Tap '☆ Save' on any note, PYQ, or formula sheet to keep it pinned here for instant access.",
              `<button type="button" class="btn btn-primary btn-sm mt-2" data-nav="explore">Browse Library</button>`
            )
      }
    `;
  }

  // 7. MAIN RENDER & NAVIGATION
  function updateActiveNav() {
    document.querySelectorAll("[data-nav]").forEach((el) => {
      if (el.classList.contains("brand")) return;
      el.classList.toggle("active", el.getAttribute("data-nav") === state.view);
    });
  }

  function render() {
    updateActiveNav();

    if (state.loading) return;

    if (state.error) {
      appRoot.innerHTML = renderEmptyState(
        "⚠️",
        "Connection Issue",
        state.error,
        `<button type="button" class="btn btn-primary btn-sm mt-2" id="retryLoadBtn">Retry Connection</button>`
      );
      const retry = document.getElementById("retryLoadBtn");
      if (retry) {
        retry.addEventListener("click", () => {
          state.loading = true;
          render();
          fetchAllData(true);
        });
      }
      return;
    }

    if (state.view === "home") {
      appRoot.innerHTML = renderHomeView();
    } else if (state.view === "explore") {
      appRoot.innerHTML = renderExploreView();
    } else if (state.view === "notices") {
      appRoot.innerHTML = renderNoticesView();
    } else if (state.view === "saved") {
      appRoot.innerHTML = renderSavedView();
    }

    bindSearchInput();
  }

  function bindSearchInput() {
    const input = document.getElementById("globalSearchInput");
    const clearBtn = document.getElementById("searchClearBtn");
    if (!input) return;

    input.addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      if (clearBtn) clearBtn.classList.toggle("hidden", !state.searchQuery);

      if (state.view === "home") {
        // Jumping from Home search into Library preserves focus naturally
        state.view = "explore";
        state.selectedSectionId = null;
        state.selectedSubjectId = null;
        state.selectedChapterId = null;
        history.replaceState(null, "", "#explore");
        render();
        const newInput = document.getElementById("globalSearchInput");
        if (newInput) {
          newInput.focus();
          const len = newInput.value.length;
          newInput.setSelectionRange(len, len);
        }
        return;
      }

      const container = document.getElementById("exploreResultsContainer");
      if (container) {
        container.innerHTML = renderExploreResultsInner();
      }
    });

    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.searchQuery = "";
        input.value = "";
        clearBtn.classList.add("hidden");
        const container = document.getElementById("exploreResultsContainer");
        if (container) {
          container.innerHTML = renderExploreResultsInner();
        }
        input.focus();
      });
    }
  }

  function navigateTo(view, resetDrilldown = false) {
    if (!["home", "explore", "notices", "saved"].includes(view)) return;
    state.view = view;
    if (resetDrilldown) {
      state.selectedSectionId = null;
      state.selectedSubjectId = null;
      state.selectedChapterId = null;
    }
    history.replaceState(null, "", `#${view}`);
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // 8. GLOBAL EVENT DELEGATION
  document.addEventListener("click", (e) => {
    const navTarget = e.target.closest("[data-nav]");
    if (navTarget) {
      e.preventDefault();
      const target = navTarget.getAttribute("data-nav");
      navigateTo(target, target === "explore");
      return;
    }

    const actionEl = e.target.closest("[data-action]");
    if (!actionEl) return;

    const action = actionEl.getAttribute("data-action");
    const id = actionEl.getAttribute("data-id");
    const value = actionEl.getAttribute("data-value");

    switch (action) {
      case "open-section":
        state.view = "explore";
        state.selectedSectionId = id;
        state.selectedSubjectId = null;
        state.selectedChapterId = null;
        state.searchQuery = "";
        history.replaceState(null, "", "#explore");
        render();
        window.scrollTo({ top: 0, behavior: "smooth" });
        break;

      case "open-subject":
        state.view = "explore";
        state.selectedSubjectId = id;
        state.selectedChapterId = null;
        state.searchQuery = "";
        render();
        window.scrollTo({ top: 0, behavior: "smooth" });
        break;

      case "open-chapter":
        state.view = "explore";
        state.selectedChapterId = id;
        state.searchQuery = "";
        render();
        window.scrollTo({ top: 0, behavior: "smooth" });
        break;

      case "crumb-root":
        state.selectedSectionId = null;
        state.selectedSubjectId = null;
        state.selectedChapterId = null;
        state.searchQuery = "";
        state.selectedMaterialType = "all";
        render();
        break;

      case "filter-type":
        state.selectedMaterialType = value || "all";
        render();
        break;

      case "filter-notice-tag":
        state.selectedNoticeTag = value || "all";
        render();
        break;

      case "reset-filters":
        state.searchQuery = "";
        state.selectedMaterialType = "all";
        render();
        break;

      case "view-pdf":
        openPdfViewer(id);
        break;

      case "download-pdf":
        downloadPdf(id);
        break;

      case "bookmark":
        toggleBookmark(id);
        break;

      case "clear-bookmarks":
        state.bookmarks.clear();
        saveBookmarks();
        showToast("All saved PDFs cleared.", "info");
        render();
        break;
    }
  });

  // Topbar Refresh
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      refreshBtn.disabled = true;
      fetchAllData(true).finally(() => {
        refreshBtn.disabled = false;
      });
    });
  }

  // Modal Events
  if (pdfCloseBtn) pdfCloseBtn.addEventListener("click", closePdfModal);
  if (pdfDownloadBtn) {
    pdfDownloadBtn.addEventListener("click", () => {
      if (state.activeMaterial) downloadPdf(state.activeMaterial.id);
    });
  }
  if (pdfModal) {
    pdfModal.addEventListener("click", (e) => {
      if (e.target === pdfModal) closePdfModal();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && pdfModal && !pdfModal.classList.contains("hidden")) {
      closePdfModal();
    }
  });

  // Hash Navigation
  window.addEventListener("hashchange", () => {
    const h = window.location.hash.replace("#", "").toLowerCase();
    if (["home", "explore", "notices", "saved"].includes(h) && h !== state.view) {
      state.view = h;
      render();
    }
  });

  // 9. BOOTSTRAP
  function boot() {
    if (CFG.APP_NAME && brandNameEl) brandNameEl.textContent = CFG.APP_NAME;
    if (CFG.APP_TAGLINE && brandTaglineEl) brandTaglineEl.textContent = CFG.APP_TAGLINE;
    if (CFG.ADMIN_PAGE_PATH && adminLinkEl) adminLinkEl.href = CFG.ADMIN_PAGE_PATH;

    const initialHash = window.location.hash.replace("#", "").toLowerCase();
    if (["home", "explore", "notices", "saved"].includes(initialHash)) {
      state.view = initialHash;
    }

    try {
      initSupabaseClient();
      fetchAllData(false);
      setupRealtime();
    } catch (err) {
      state.loading = false;
      state.error = err.message;
      render();
    }
  }

  boot();
})();
