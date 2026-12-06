/* global CN, CN_UI */

(async function () {
  const { $, toast } = CN_UI;
  const TIME = CN.time;
  let profile;

  try {
    profile = await CN.getProfile();
  } catch (e) {
    toast(e.message || String(e), "error");
    return;
  }

  if (!["staff", "admin"].includes(profile.role)) {
    toast("Access denied (staff only).", "error");
    window.location.href = "login.html";
    return;
  }

  const tenantId = profile.tenant_id;
  const userId = profile.id;

  const roleTag = $("roleTag");
  if (roleTag) roleTag.textContent = profile.role.toUpperCase();
  const userTag = $("userTag");
  if (userTag) userTag.textContent = profile.name || "Staff";
  const logoutBtn = $("logoutBtn");
  if (logoutBtn) logoutBtn.addEventListener("click", () => CN.signOut().catch((e) => toast(e.message || String(e), "error")));

  const state = {
    rangeDays: 1,
    items: []
  };
  let timelineRequest;
  let detailVersion = 0;
  const galleryLoads = new WeakMap();

  const taskDetail = {
    modal: null,
    title: null,
    meta: null,
    checklist: null,
    checklistHint: null,
    checklistNoteInput: null,
    checklistNoteSaveBtn: null,
    refGallery: null,
    workGallery: null,
    startBtn: null,
    doneBtn: null,
    currentTask: null
  };

  const rangeToggle = $("staffRangeToggle");
  const exportBtn = $("staffExportCsv");
  const listEl = $("staffBookings") || document.body;

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function toDateInputValue(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function addDays(date, days) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
  }

  function fmtDateLabel(date) {
    return date.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric"
    });
  }

  function fmtTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return TIME.formatTime(d);
  }

  function fmtTimeRange(startAt, endAt, durationMinutes) {
    if (!startAt) return "Time TBD";
    const startLabel = fmtTime(startAt);
    if (endAt) return `${startLabel} - ${fmtTime(endAt)}`;
    if (durationMinutes) {
      return `${startLabel} - ${fmtTime(TIME.addWallMinutesFromInstantIso(startAt, durationMinutes))}`;
    }
    return startLabel;
  }

  function getMediaBucket() {
    const cfg = window.CN_CONFIG || {};
    const bucket = String(cfg.SUPABASE_MEDIA_BUCKET || "media").trim();
    return bucket || "media";
  }

  function newId() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    } catch {}
    return `id_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }

  function fileExt(file) {
    const name = (file && file.name) ? String(file.name) : "";
    const m = name.match(/\.([a-z0-9]+)$/i);
    if (m) return `.${m[1].toLowerCase()}`;
    const type = (file && file.type) ? String(file.type) : "";
    if (type.includes("jpeg")) return ".jpg";
    if (type.includes("png")) return ".png";
    if (type.includes("webp")) return ".webp";
    return ".bin";
  }

  function buildWorkPath(taskId, file, sourceHash) {
    const prefix = sourceHash ? `${String(sourceHash).toLowerCase()}_` : "";
    return `${tenantId}/tasks/${taskId}/work/${prefix}${newId()}${fileExt(file)}`;
  }

  const referenceHashCache = new Map();

  function extFromMimeType(mimeType) {
    const value = String(mimeType || "").toLowerCase();
    if (value.includes("png")) return ".png";
    if (value.includes("webp")) return ".webp";
    if (value.includes("jpeg") || value.includes("jpg")) return ".jpg";
    return ".jpg";
  }

  function withFileExtension(fileName, extension) {
    const base = String(fileName || "work").replace(/\.[^.]+$/, "");
    return `${base}${extension}`;
  }

  function extractWorkSourceHashFromPath(path) {
    const raw = String(path || "");
    const m = raw.match(/\/work\/([a-f0-9]{64})_/i);
    return m ? String(m[1]).toLowerCase() : "";
  }

  function canvasToBlob(canvas, mimeType, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
          return;
        }
        reject(new Error("Failed to render image blob."));
      }, mimeType, quality);
    });
  }

  function loadImageFromBlob(blob) {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error("Failed to decode image."));
      };
      img.src = objectUrl;
    });
  }

  async function blobSha256Hex(blob) {
    const input = blob instanceof Blob ? blob : new Blob([blob]);
    const digest = await crypto.subtle.digest("SHA-256", await input.arrayBuffer());
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  async function getReferenceHashSet(propertyId) {
    const references = await loadMediaLinks({ propertyId, tag: "reference" });
    const missing = references.filter((row) => row.media?.path && !referenceHashCache.has(row.media.path));
    for (const item of await attachSignedUrls(missing)) {
      if (!item.signedUrl) continue;
      try {
        const res = await fetch(item.signedUrl, { cache: "no-store" });
        if (res.ok) referenceHashCache.set(item.media.path, await blobSha256Hex(await res.blob()));
      } catch {}
    }
    const hashes = new Set();
    for (const item of references) {
      const hash = referenceHashCache.get(item.media?.path);
      if (hash) hashes.add(hash);
    }
    return hashes;
  }

  async function getUsedWorkSourceHashSet(propertyId) {
    const key = String(propertyId || "");
    if (!key) return new Set();
    const raw = await loadMediaLinks({ propertyId: key });
    const hashes = new Set();
    (raw || []).forEach((item) => {
      if (!item || item.tag === "reference") return;
      const hash = extractWorkSourceHashFromPath(item.media && item.media.path);
      if (hash) hashes.add(hash);
    });
    return hashes;
  }

  async function watermarkWorkFile(file) {
    const mimeType = String(file && file.type ? file.type : "");
    if (!mimeType.startsWith("image/")) return file;

    const img = await loadImageFromBlob(file);
    const width = img.naturalWidth || img.width || 0;
    const height = img.naturalHeight || img.height || 0;
    if (!width || !height) throw new Error("Invalid work image.");

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to create image context.");

    ctx.drawImage(img, 0, 0, width, height);

    const stamp = TIME.dateTimeKey(new Date());
    const text = `WORK ${stamp}`;
    const fontSize = Math.max(14, Math.round(Math.min(width, height) / 24));
    const padX = Math.round(fontSize * 0.8);
    const padY = Math.round(fontSize * 0.45);
    const jitterX = (Math.random() * 0.3 - 0.15) * width;
    const jitterY = (Math.random() * 0.24 - 0.12) * height;
    const centerX = width / 2 + jitterX;
    const centerY = height / 2 + jitterY;
    const angle = (Math.random() * 20 - 10) * (Math.PI / 180);

    ctx.save();
    ctx.translate(centerX, centerY);
    ctx.rotate(angle);
    ctx.font = `700 ${fontSize}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const metrics = ctx.measureText(text);
    const boxW = Math.ceil(metrics.width + padX * 2);
    const boxH = Math.ceil(fontSize + padY * 2);
    const boxX = -boxW / 2;
    const boxY = -boxH / 2;

    ctx.fillStyle = "rgba(0,0,0,0.26)";
    ctx.fillRect(boxX, boxY, boxW, boxH);
    ctx.lineWidth = Math.max(1, Math.round(fontSize / 14));
    ctx.strokeStyle = "rgba(0,0,0,0.45)";
    ctx.strokeText(text, 0, 0);
    ctx.fillStyle = "rgba(255,255,255,0.82)";
    ctx.fillText(text, 0, 0);
    ctx.restore();

    const outputType = /^image\/(png|jpeg|webp)$/i.test(mimeType) ? mimeType : "image/jpeg";
    const quality = outputType === "image/png" ? undefined : 0.92;
    const blob = await canvasToBlob(canvas, outputType, quality);
    const ext = extFromMimeType(blob.type || outputType);
    return new File([blob], withFileExtension(file.name, ext), {
      type: blob.type || outputType,
      lastModified: Date.now()
    });
  }

  async function loadTaskChecklistItems(taskId) {
    const { data, error } = await CN.sb
      .from("task_checklist_items")
      .select("id, label, done, sort_order")
      .eq("task_id", taskId)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (error) throw error;
    return data || [];
  }

  async function updateTaskChecklistItem(itemId, done) {
    const { error } = await CN.sb
      .from("task_checklist_items")
      .update({ done })
      .eq("id", itemId);
    if (error) throw error;
  }

  async function loadTaskDetail(taskId) {
    const { data, error } = await CN.sb
      .from("tasks")
      .select("id, day_date, status, duration_minutes, start_at, end_at, notes, checklist_note, assigned_user_id, property_id, label_id, property:properties(address), label:task_labels(name)")
      .eq("id", taskId)
      .single();
    if (error) throw error;
    return data;
  }

  async function loadMediaLinks({ propertyId, taskId, tag } = {}) {
    let query = CN.sb
      .from("media_links")
      .select("id, tag, created_at, media:media(id, path, mime_type, created_at)")
      .eq("tenant_id", tenantId)
      .order("created_at", { ascending: false });
    if (propertyId) query = query.eq("property_id", propertyId);
    if (taskId) query = query.eq("task_id", taskId);
    if (tag) query = query.eq("tag", tag);
    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  }

  async function attachSignedUrls(items) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return [];
    const bucket = getMediaBucket();
    const paths = list.map((item) => item.media && item.media.path).filter(Boolean);
    if (!paths.length) return list;
    const { data, error } = await CN.sb.storage.from(bucket).createSignedUrls(paths, 3600);
    if (error) throw error;
    const urlMap = new Map();
    (data || []).forEach((row) => {
      if (row && row.path) urlMap.set(row.path, row.signedUrl || "");
    });
    return list.map((item) => ({
      ...item,
      signedUrl: item.media && item.media.path ? (urlMap.get(item.media.path) || "") : ""
    }));
  }

  function fmtPhotoDate(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return TIME.formatDate(d, "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric"
    });
  }

  function renderGallery(container, items) {
    if (!container) return;
    container.innerHTML = "";
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      container.innerHTML = '<div class="small-note">No photos yet.</div>';
      return;
    }
    const gallery = document.createElement("div");
    gallery.className = "gallery";
    list.forEach((item) => {
      const shot = document.createElement("div");
      shot.className = "shot";
      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.src = item.signedUrl || "";
      img.alt = item.tag === "reference" ? "Reference photo" : "Work photo";
      img.setAttribute("data-action", "open-photo");
      if (item.signedUrl) img.setAttribute("data-src", item.signedUrl);
      img.setAttribute("data-date", fmtPhotoDate(item.media && item.media.created_at) || "");
      img.setAttribute("data-kind", item.tag || "other");
      shot.appendChild(img);

      const date = document.createElement("div");
      date.className = "date";
      date.textContent = fmtPhotoDate(item.media && item.media.created_at) || "";
      shot.appendChild(date);

      gallery.appendChild(shot);
    });
    container.appendChild(gallery);
  }

  async function uploadMediaAndLink({ file, path, propertyId, taskId, tag }) {
    const bucket = getMediaBucket();
    const mimeType = file.type || "application/octet-stream";
    const { error: uploadError } = await CN.sb.storage.from(bucket).upload(path, file, { contentType: mimeType });
    if (uploadError) throw uploadError;

    const { data: mediaRow, error: mediaError } = await CN.sb
      .from("media")
      .insert({
        tenant_id: tenantId,
        uploader_user_id: userId,
        path,
        mime_type: mimeType
      })
      .select("id, path, mime_type, created_at")
      .single();
    if (mediaError) throw mediaError;

    const linkRow = {
      tenant_id: tenantId,
      media_id: mediaRow.id,
      tag: tag || "other"
    };
    if (propertyId) linkRow.property_id = propertyId;
    if (taskId) linkRow.task_id = taskId;

    const { data: linkData, error: linkError } = await CN.sb
      .from("media_links")
      .insert(linkRow)
      .select("id, tag, created_at")
      .single();
    if (linkError) throw linkError;

    return { ...linkData, media: mediaRow };
  }

  function renderTaskChecklist(container, items, onToggle) {
    if (!container) return { done: 0, total: 0 };
    container.innerHTML = "";
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      container.innerHTML = '<div class="small-note">No checklist items yet.</div>';
      return { done: 0, total: 0 };
    }
    let doneCount = 0;
    list.forEach((item) => {
      const row = document.createElement("div");
      row.className = "check-item";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(item.done);
      const label = document.createElement("label");
      label.textContent = item.label || "Checklist item";
      if (item.done) {
        doneCount += 1;
        label.classList.add("done");
      }
      input.addEventListener("change", () => {
        if (typeof onToggle === "function") {
          onToggle(item, input.checked, label, input);
        }
      });
      row.appendChild(input);
      row.appendChild(label);
      container.appendChild(row);
    });
    return { done: doneCount, total: list.length };
  }

  function closeTaskDetailModal() {
    detailVersion++;
    taskDetail.currentTask = null;
    if (taskDetail.modal) taskDetail.modal.setAttribute("hidden", "");
  }

  function ensureTaskDetailModal() {
    if (taskDetail.modal) return taskDetail;
    let modal = document.getElementById("taskDetailModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.className = "cn-modal";
      modal.id = "taskDetailModal";
      modal.setAttribute("hidden", "");
      modal.innerHTML = `
        <div class="cn-modal__overlay" data-action="task-detail-close"></div>
        <div class="cn-modal__panel" role="dialog" aria-modal="true">
          <div class="cn-modal__head">
            <div>
              <strong id="taskDetailTitle">Task</strong>
              <div class="small-note" id="taskDetailMeta"></div>
            </div>
            <button class="btn" data-action="task-detail-close" type="button">Close</button>
          </div>
          <div class="form" style="margin-top:10px;">
            <div class="card">
              <h3 style="margin:0;">Work photos</h3>
              <div class="row" style="flex-wrap:wrap; gap:8px; margin-top:8px;">
                <button class="btn btn-ref" id="taskTakePhoto" type="button">Take photo</button>
                <button class="btn" id="taskWorkUpload" type="button">Upload from gallery</button>
              </div>
              <input id="taskCameraInput" type="file" accept="image/*" capture="environment" hidden>
              <input id="taskGalleryInput" type="file" accept="image/*" multiple hidden>
              <div id="taskWorkGallery"></div>
            </div>
            <div class="card">
              <div class="row" style="justify-content:space-between; align-items:center;">
                <h3 style="margin:0;">Checklist</h3>
                <span class="small-note" id="taskChecklistHint"></span>
              </div>
              <div class="checklist" id="taskChecklistList"></div>
              <div class="checklist-note-editor">
                <label class="label" for="taskChecklistNote">Checklist note</label>
                <textarea class="input checklist-note-input" id="taskChecklistNote" rows="3" maxlength="2000" placeholder="Explain why an item could not be completed."></textarea>
                <div class="row checklist-note-actions">
                  <span class="small-note">Visible to the client.</span>
                  <button class="btn" id="taskChecklistNoteSave" type="button">Save note</button>
                </div>
              </div>
            </div>
            <div class="card">
              <div class="row" style="justify-content:space-between; align-items:center;">
                <h3 style="margin:0;">Reference photos</h3>
              </div>
              <div id="taskRefGallery"></div>
            </div>
            <div class="row" style="justify-content:flex-end; gap:8px; margin-top:12px;">
              <button class="btn" id="taskStartBtn" type="button">Start</button>
              <button class="btn" id="taskDoneBtn" type="button">Done</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
    }

    taskDetail.modal = modal;
    taskDetail.title = modal.querySelector("#taskDetailTitle");
    taskDetail.meta = modal.querySelector("#taskDetailMeta");
    taskDetail.checklist = modal.querySelector("#taskChecklistList");
    taskDetail.checklistHint = modal.querySelector("#taskChecklistHint");
    taskDetail.checklistNoteInput = modal.querySelector("#taskChecklistNote");
    taskDetail.checklistNoteSaveBtn = modal.querySelector("#taskChecklistNoteSave");
    taskDetail.refGallery = modal.querySelector("#taskRefGallery");
    taskDetail.workGallery = modal.querySelector("#taskWorkGallery");
    taskDetail.startBtn = modal.querySelector("#taskStartBtn");
    taskDetail.doneBtn = modal.querySelector("#taskDoneBtn");

    modal.addEventListener("click", (ev) => {
      if (ev.target && ev.target.dataset && ev.target.dataset.action === "task-detail-close") {
        closeTaskDetailModal();
      }
    });

    for (const [buttonId, inputId] of [
      ["#taskTakePhoto", "#taskCameraInput"],
      ["#taskWorkUpload", "#taskGalleryInput"]
    ]) {
      const input = modal.querySelector(inputId);
      modal.querySelector(buttonId).addEventListener("click", () => input.click());
      input.addEventListener("change", () => {
        const files = Array.from(input.files);
        input.value = "";
        if (!files.length) return;
        handleWorkUpload(files).catch((e) => toast(e.message || String(e), "error"));
      });
    }

    if (taskDetail.startBtn) {
      taskDetail.startBtn.addEventListener("click", () => {
        const task = taskDetail.currentTask;
        if (!task) return;
        startTask(task).catch((e) => toast(e.message || String(e), "error"));
      });
    }
    if (taskDetail.doneBtn) {
      taskDetail.doneBtn.addEventListener("click", () => {
        const task = taskDetail.currentTask;
        if (!task) return;
        completeTask(task).catch((e) => toast(e.message || String(e), "error"));
      });
    }
    if (taskDetail.checklistNoteSaveBtn) {
      taskDetail.checklistNoteSaveBtn.addEventListener("click", () => {
        saveTaskChecklistNote({ silent: false }).catch((e) => toast(e.message || String(e), "error"));
      });
    }

    return taskDetail;
  }

  function updateTaskDetailActions(task) {
    if (!taskDetail.startBtn || !taskDetail.doneBtn) return;
    const closed = task.status === "done" || task.status === "canceled";
    taskDetail.startBtn.style.display = closed ? "none" : "";
    taskDetail.doneBtn.style.display = closed ? "none" : "";
    const noteLocked = task.status === "canceled";
    if (taskDetail.checklistNoteInput) taskDetail.checklistNoteInput.disabled = noteLocked;
    if (taskDetail.checklistNoteSaveBtn) taskDetail.checklistNoteSaveBtn.disabled = noteLocked;
  }

  async function staffStartTask(taskId) {
    const { error } = await CN.sb.rpc("staff_start_task", { p_task_id: taskId });
    if (error) throw error;
  }

  async function staffCompleteTask(taskId) {
    const { error } = await CN.sb.rpc("staff_complete_task", { p_task_id: taskId });
    if (error) throw error;
  }

  async function staffSetTaskChecklistNote(taskId, note) {
    const { error } = await CN.sb.rpc("staff_set_task_checklist_note", {
      p_task_id: taskId,
      p_checklist_note: note || null
    });
    if (error) throw error;
  }

  async function saveTaskChecklistNote(options = {}) {
    const task = taskDetail.currentTask;
    if (!task || !taskDetail.checklistNoteInput) return "";
    const note = taskDetail.checklistNoteInput.value.trim();
    const previous = String(task.checklist_note || "").trim();
    if (note === previous) {
      if (!options.silent) toast("Checklist note saved.", "ok");
      return note;
    }

    const button = taskDetail.checklistNoteSaveBtn;
    if (button) button.disabled = true;
    try {
      await staffSetTaskChecklistNote(task.id, note);
      task.checklist_note = note || null;
      if (!options.silent) toast("Checklist note saved.", "ok");
      return note;
    } finally {
      if (button) button.disabled = task.status === "canceled";
    }
  }

  async function refreshAfterTaskChange(taskId) {
    await Promise.all([
      refresh(),
      taskDetail.currentTask?.id === taskId ? openTaskDetail(taskId) : undefined
    ]);
  }

  async function startTask(item) {
    await staffStartTask(item.id);
    toast("Started.", "ok");
    await refreshAfterTaskChange(item.id);
  }

  async function completeTask(item) {
    await saveTaskChecklistNote({ silent: true });
    const checklist = await loadTaskChecklistItems(item.id);
    const remaining = checklist.filter((row) => !row.done).length;
    if (remaining > 0) {
      const confirmed = window.confirm(
        `There are ${remaining} incomplete checklist items. Complete the task anyway? Add a checklist note if the client needs an explanation.`
      );
      if (!confirmed) return;
    }
    await staffCompleteTask(item.id);
    toast("Completed.", "ok");
    await refreshAfterTaskChange(item.id);
  }

  async function handleWorkUpload(files) {
    const task = taskDetail.currentTask;
    if (!task) return;
    const [referenceHashes, usedWorkHashes] = task.property_id ? await Promise.all([
      getReferenceHashSet(task.property_id), getUsedWorkSourceHashSet(task.property_id)
    ]) : [new Set(), new Set()];
    let skipped = 0;
    for (const file of files) {
      const sourceHash = await blobSha256Hex(file);
      if (sourceHash && (referenceHashes.has(sourceHash) || usedWorkHashes.has(sourceHash))) {
        skipped += 1;
        continue;
      }
      const watermarked = await watermarkWorkFile(file);
      await uploadMediaAndLink({
        file: watermarked,
        path: buildWorkPath(task.id, watermarked, sourceHash),
        propertyId: task.property_id,
        taskId: task.id,
        tag: "after"
      });
      if (sourceHash) usedWorkHashes.add(sourceHash);
    }
    if (skipped) {
      toast(skipped === 1
        ? "1 photo skipped: reused or reference image detected."
        : `${skipped} photos skipped: reused or reference images detected.`, "error");
    }
    if (skipped < files.length && taskDetail.currentTask?.id === task.id) {
      await loadDetailGallery(taskDetail.workGallery, { taskId: task.id }, detailVersion);
    }
  }

  async function loadDetailGallery(container, filter, version) {
    const request = {};
    galleryLoads.set(container, request);
    const current = () => version === detailVersion && galleryLoads.get(container) === request;
    try {
      const rows = await loadMediaLinks(filter);
      if (!current()) return;
      const items = await attachSignedUrls(rows);
      if (current()) renderGallery(container, items);
    } catch (e) {
      if (current()) {
        container.textContent = "Unable to load photos. Reopen details to retry.";
        toast(e.message || String(e), "error");
      }
    }
  }

  async function openTaskDetail(taskOrId) {
    const detail = ensureTaskDetailModal();
    if (!taskOrId) return;
    const version = ++detailVersion;
    const taskId = typeof taskOrId === "string" ? taskOrId : taskOrId.id;
    detail.currentTask = null;
    detail.modal.setAttribute("hidden", "");
    const task = await loadTaskDetail(taskId);
    if (version !== detailVersion) return;

    detail.currentTask = task;
    if (detail.checklistNoteInput) {
      detail.checklistNoteInput.value = task.checklist_note || "";
    }

    if (detail.title) {
      detail.title.textContent = task.label ? task.label.name : "Task";
    }
    if (detail.meta) {
      detail.meta.textContent = [
        task.day_date,
        fmtTimeRange(task.start_at, task.end_at, task.duration_minutes),
        task.property ? task.property.address : "Property"
      ].filter(Boolean).join(" | ");
    }

    detail.checklist.replaceChildren();
    detail.checklistHint.textContent = "Loading checklist…";
    detail.refGallery.textContent = "Loading photos…";
    detail.workGallery.textContent = "Loading photos…";
    updateTaskDetailActions(task);
    detail.doneBtn.disabled = true;
    detail.modal.removeAttribute("hidden");
    detail.modal.querySelector(".cn-modal__panel").scrollTop = 0;
    loadDetailGallery(detail.refGallery, { propertyId: task.property_id, tag: "reference" }, version);
    loadDetailGallery(detail.workGallery, { taskId: task.id }, version);
    let checklistItems;
    try {
      checklistItems = await loadTaskChecklistItems(task.id);
      if (!checklistItems.length && version === detailVersion) {
        await CN.ensureCleaningChecklist(task.id);
        checklistItems = await loadTaskChecklistItems(task.id);
      }
    } catch (e) {
      if (version === detailVersion) {
        detail.checklistHint.textContent = "Unable to load checklist. Reopen details to retry.";
        toast(e.message || String(e), "error");
      }
      return;
    }
    if (version !== detailVersion) return;
    detail.doneBtn.disabled = false;
    const checklistStats = renderTaskChecklist(detail.checklist, checklistItems, async (item, done, labelEl, inputEl) => {
      try {
        await updateTaskChecklistItem(item.id, done);
        item.done = done;
        if (labelEl) labelEl.classList.toggle("done", done);
        const counts = checklistItems.reduce((acc, row) => {
          if (row.done) acc.done += 1;
          acc.total += 1;
          return acc;
        }, { done: 0, total: 0 });
        if (detail.checklistHint && version === detailVersion) {
          detail.checklistHint.textContent = counts.total ? `${counts.done}/${counts.total} done` : "No checklist items yet.";
        }
      } catch (e) {
        if (inputEl) inputEl.checked = !done;
        toast(e.message || String(e), "error");
      }
    });
    if (detail.checklistHint) {
      detail.checklistHint.textContent = checklistStats.total ? `${checklistStats.done}/${checklistStats.total} done` : "No checklist items yet.";
    }
  }

  function statusBadge(status) {
    if (status === "in_progress") return { label: "In progress", className: "in_progress" };
    if (status === "done") return { label: "Completed", className: "completed" };
    if (status === "canceled") return { label: "Cancelled", className: "cancelled" };
    return { label: "Scheduled", className: "scheduled" };
  }

  function csvEscape(value) {
    const s = value == null ? "" : String(value);
    if (/[",\n]/.test(s)) return `"${s.replace(/"/g, "\"\"")}"`;
    return s;
  }

  function downloadCsv(filename, headers, rows) {
    const lines = [headers.map(csvEscape).join(",")];
    rows.forEach((row) => {
      lines.push(row.map(csvEscape).join(","));
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function assignedTasksQuery() {
    return CN.sb.rpc("my_cleaning_tasks", {}, { count: "exact" })
      .select("id, day_date, status, duration_minutes, start_at, end_at, notes, property_id, label_id, property:properties(address), label:task_labels(name)");
  }

  function assignedActivitiesQuery() {
    return CN.sb.from("activities")
      .select("id, day_date, status, duration_minutes, start_at, notes, type_name_snapshot, property:properties(address)", { count: "exact" })
      .eq("assigned_user_id", profile.id);
  }

  async function loadTimelineRows(makeQuery, startDay, endDay, signal) {
    const rows = [];
    const pageSize = 500;
    let lastId;
    while (!signal.aborted) {
      let query = makeQuery().gte("day_date", startDay);
      if (endDay) query = query.lte("day_date", endDay);
      if (lastId) query = query.gt("id", lastId);
      const { data, count, error } = await query.order("id").limit(pageSize).abortSignal(signal);
      if (error) throw error;
      if (!data.length) break;
      rows.push(...data);
      // The count covers the remaining IDs, even if the server caps this page.
      if (count != null && data.length >= count) break;
      lastId = data[data.length - 1].id;
    }
    return rows;
  }

  function normalizeItems(tasks, activities) {
    const items = [];
    tasks.forEach((task) => {
      items.push({
        kind: "task",
        id: task.id,
        property_id: task.property_id,
        label_id: task.label_id,
        day_date: task.day_date,
        start_at: task.start_at,
        end_at: task.end_at,
        duration_minutes: task.duration_minutes,
        status: task.status,
        title: task.label ? task.label.name : "Task",
        subtitle: task.property ? task.property.address : "Property",
        notes: task.notes || ""
      });
    });
    activities.forEach((activity) => {
      items.push({
        kind: "activity",
        id: activity.id,
        day_date: activity.day_date,
        start_at: activity.start_at,
        end_at: null,
        duration_minutes: activity.duration_minutes,
        status: activity.status,
        title: activity.type_name_snapshot || "Activity",
        subtitle: activity.property ? activity.property.address : "No property",
        notes: activity.notes || ""
      });
    });
    items.sort((a, b) => {
      if (a.day_date !== b.day_date) return a.day_date.localeCompare(b.day_date);
      const at = a.start_at || "";
      const bt = b.start_at || "";
      return at.localeCompare(bt);
    });
    return items;
  }

  function render(items) {
    if (!listEl) return;
    listEl.innerHTML = "";
    if (!items.length) {
      listEl.innerHTML = '<div class="empty-state"><div class="empty-state__msg">No assigned items in this range.</div></div>';
      return;
    }
    const list = document.createElement("div");
    list.className = "booking-list";

    items.forEach((item) => {
      const card = document.createElement("div");
      card.className = "booking-card";

      const top = document.createElement("div");
      top.className = "booking-top";
      const when = document.createElement("div");
      when.className = "booking-when";
      const dateEl = document.createElement("div");
      dateEl.className = "booking-date";
      dateEl.textContent = item.day_date;
      const timeEl = document.createElement("div");
      timeEl.className = "small-muted";
      timeEl.textContent = fmtTimeRange(item.start_at, item.end_at, item.duration_minutes);
      when.appendChild(dateEl);
      when.appendChild(timeEl);

      const main = document.createElement("div");
      main.className = "booking-main";
      const title = document.createElement("div");
      title.className = "booking-title";
      title.textContent = item.title;
      const sub = document.createElement("div");
      sub.className = "small-muted";
      sub.textContent = item.subtitle;
      main.appendChild(title);
      main.appendChild(sub);

      const status = document.createElement("div");
      status.className = "booking-status";
      const badge = statusBadge(item.status);
      const badgeEl = document.createElement("span");
      badgeEl.className = `badge ${badge.className}`;
      badgeEl.textContent = badge.label;
      status.appendChild(badgeEl);

      top.appendChild(when);
      top.appendChild(main);
      top.appendChild(status);
      card.appendChild(top);

      if (item.notes) {
        const details = document.createElement("div");
        details.className = "booking-details";
        const notes = document.createElement("div");
        notes.className = "booking-notes";
        notes.textContent = item.notes;
        details.appendChild(notes);
        card.appendChild(details);
      }

      const actions = document.createElement("div");
      actions.className = "booking-actions";
      if (item.kind === "task") {
        const detailBtn = document.createElement("button");
        detailBtn.className = "btn";
        detailBtn.type = "button";
        detailBtn.textContent = "Details";
        detailBtn.addEventListener("click", () => {
          openTaskDetail(item).catch((e) => toast(e.message || String(e), "error"));
        });
        actions.appendChild(detailBtn);
      }
      if (item.kind === "task" && item.status !== "done" && item.status !== "canceled") {
        const startBtn = document.createElement("button");
        startBtn.className = "btn";
        startBtn.type = "button";
        startBtn.textContent = "Start";
        startBtn.addEventListener("click", () => startTask(item).catch((e) => toast(e.message || String(e), "error")));
        const doneBtn = document.createElement("button");
        doneBtn.className = "btn";
        doneBtn.type = "button";
        doneBtn.textContent = "Done";
        doneBtn.addEventListener("click", () => completeTask(item).catch((e) => toast(e.message || String(e), "error")));
        actions.appendChild(startBtn);
        actions.appendChild(doneBtn);
      }
      if (actions.children.length) {
        card.appendChild(actions);
      }
      list.appendChild(card);
    });

    listEl.appendChild(list);
  }

  async function refresh() {
    timelineRequest?.abort();
    timelineRequest = new AbortController();
    const { signal } = timelineRequest;
    const startDate = TIME.calendarDate(new Date());
    const startDay = toDateInputValue(startDate);
    const endDay = state.rangeDays === null ? null : toDateInputValue(addDays(startDate, state.rangeDays - 1));
    if (exportBtn) exportBtn.disabled = true;
    listEl.textContent = "Loading timeline…";
    try {
      const [tasks, activities] = await Promise.all([
        loadTimelineRows(assignedTasksQuery, startDay, endDay, signal),
        loadTimelineRows(assignedActivitiesQuery, startDay, endDay, signal)
      ]);
      if (signal.aborted) return;
      state.items = normalizeItems(tasks, activities);
      render(state.items);
      if (exportBtn) exportBtn.disabled = false;
    } catch (e) {
      if (signal.aborted) return;
      listEl.textContent = "Unable to load your timeline.";
      toast(e.message || String(e), "error");
    }
  }

  if (rangeToggle) {
    rangeToggle.querySelectorAll("[data-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const range = btn.dataset.range;
        state.rangeDays = range === "all" ? null : Number(range);
        rangeToggle.querySelectorAll("[data-range]").forEach((el) => {
          el.classList.toggle("is-active", el === btn);
          el.setAttribute("aria-pressed", String(el === btn));
        });
        refresh();
      });
    });
  }

  if (exportBtn) {
    exportBtn.addEventListener("click", () => {
      const rows = state.items.map((item) => ([
        item.day_date,
        fmtTimeRange(item.start_at, item.end_at, item.duration_minutes),
        item.kind,
        item.title,
        item.subtitle,
        item.status
      ]));
      downloadCsv("staff-timeline.csv", ["Date", "Time", "Type", "Title", "Location", "Status"], rows);
    });
  }

  refresh();
})();
