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

  if (profile.role !== "client") {
    toast("Access denied (client only).", "error");
    window.location.href = "login.html";
    return;
  }

  const roleTag = $("roleTag");
  if (roleTag) roleTag.textContent = "CLIENT";
  const userTag = $("userTag");
  if (userTag) userTag.textContent = profile.name || "Client";
  const logoutBtn = $("logoutBtn");
  if (logoutBtn) logoutBtn.addEventListener("click", () => CN.signOut().catch((e) => toast(e.message || String(e), "error")));

  const viewToggle = $("clientViewToggle");
  const upcomingWrap = $("clientUpcomingWrap");
  const historyWrap = $("clientHistoryWrap");
  const upcomingEl = $("clientUpcoming");
  const historyEl = $("clientHistory");
  const taskParam = new URLSearchParams(window.location.search).get("task") || "";
  const targetTaskId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskParam)
    ? taskParam
    : "";
  const loadedViews = new Set();
  let activeView;

  function toDateInputValue(date) {
    return TIME.dateKey(date);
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

  function getDisplayDate(task, options) {
    if (options && options.useCompletedAt && task && task.completed_at) {
      const d = new Date(task.completed_at);
      if (!Number.isNaN(d.getTime())) return toDateInputValue(d);
    }
    return task && task.day_date ? task.day_date : "";
  }

  function formatCompletedStamp(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return TIME.dateTimeKey(d);
  }

  const SETUP_LABEL_PREFIX = "SETUP::";
  function isSetupLabel(label) {
    return String(label || "").startsWith(SETUP_LABEL_PREFIX);
  }

  function stripSetupLabel(label) {
    const raw = String(label || "");
    return isSetupLabel(raw) ? raw.slice(SETUP_LABEL_PREFIX.length) : raw;
  }

  function statusBadge(status) {
    if (status === "in_progress") return { label: "In progress", className: "in_progress" };
    if (status === "done") return { label: "Completed", className: "completed" };
    if (status === "canceled") return { label: "Cancelled", className: "cancelled" };
    return { label: "Scheduled", className: "scheduled" };
  }

  function getMediaBucket() {
    const cfg = window.CN_CONFIG || {};
    const bucket = String(cfg.SUPABASE_MEDIA_BUCKET || "media").trim();
    return bucket || "media";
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

  function renderChecklistList(container, items, options) {
    if (!container) return;
    container.innerHTML = "";
    const list = Array.isArray(items) ? items : [];
    const type = options && options.type === "setup" ? "setup" : "checklist";
    if (!list.length) {
      container.innerHTML = `<div class="small-note">${type === "setup" ? "No setup items yet." : "No checklist items yet."}</div>`;
      return;
    }
    const box = document.createElement("div");
    box.className = "checklist";
    list.forEach((item) => {
      const row = document.createElement("div");
      row.className = "check-item";
      const setupItem = Boolean(options && options.setup);
      if (setupItem) row.classList.add("is-setup");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.disabled = true;
      input.checked = Boolean(item.done);
      const label = document.createElement("label");
      label.textContent = stripSetupLabel(item.label) || (setupItem ? "Setup item" : "Checklist item");
      if (item.done) label.classList.add("done");
      row.appendChild(input);
      row.appendChild(label);
      box.appendChild(row);
    });
    container.appendChild(box);
  }

  function renderChecklistColumns(container, items, note) {
    if (!container) return;
    container.innerHTML = "";
    const list = Array.isArray(items) ? items : [];
    if (list.length) {
      const checklistItems = list.filter((item) => !isSetupLabel(item.label));
      const setupItems = list.filter((item) => isSetupLabel(item.label));

      const grid = document.createElement("div");
      grid.className = "client-checklists";

      const checklistCol = document.createElement("div");
      checklistCol.className = "client-checklist-col";
      const checklistLabel = document.createElement("div");
      checklistLabel.className = "label";
      checklistLabel.textContent = "Checklist";
      checklistCol.appendChild(checklistLabel);
      const checklistBody = document.createElement("div");
      renderChecklistList(checklistBody, checklistItems, { type: "checklist", setup: false });
      checklistCol.appendChild(checklistBody);
      grid.appendChild(checklistCol);

      const setupCol = document.createElement("div");
      setupCol.className = "client-checklist-col";
      const setupLabel = document.createElement("div");
      setupLabel.className = "label";
      setupLabel.textContent = "Setup";
      setupCol.appendChild(setupLabel);
      const setupBody = document.createElement("div");
      renderChecklistList(setupBody, setupItems, { type: "setup", setup: true });
      setupCol.appendChild(setupBody);
      grid.appendChild(setupCol);

      container.appendChild(grid);
    }

    const noteText = String(note || "").trim();
    if (noteText) {
      const noteBox = document.createElement("div");
      noteBox.className = "client-checklist-note";
      const noteLabel = document.createElement("div");
      noteLabel.className = "label";
      noteLabel.textContent = "Checklist note";
      const noteBody = document.createElement("div");
      noteBody.className = "client-checklist-note__text";
      noteBody.textContent = noteText;
      noteBox.appendChild(noteLabel);
      noteBox.appendChild(noteBody);
      container.appendChild(noteBox);
    }
  }

  function renderGallery(container, items) {
    if (!container) return;
    container.innerHTML = "";
    const list = (Array.isArray(items) ? items : [])
      .filter((item) => item && item.tag !== "reference");
    if (!list.length) {
      container.innerHTML = '<div class="small-note">No photos yet.</div>';
      return;
    }
    function buildPhotoCard(item) {
      const shot = document.createElement("div");
      shot.className = "shot";
      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.src = item.signedUrl || "";
      img.alt = "Work photo";
      img.setAttribute("data-action", "open-photo");
      if (item.signedUrl) img.setAttribute("data-src", item.signedUrl);
      img.setAttribute("data-date", fmtPhotoDate(item.media && item.media.created_at) || "");
      img.setAttribute("data-kind", item.tag || "other");
      shot.appendChild(img);

      const date = document.createElement("div");
      date.className = "date";
      const photoDate = fmtPhotoDate(item.media && item.media.created_at) || "";
      const dateParts = [];
      const rawTag = String(item.tag || "").trim();
      if (rawTag && rawTag !== "reference") {
        const normalizedTag = rawTag.replace(/[_-]+/g, " ").trim();
        dateParts.push(normalizedTag);
      }
      if (photoDate) dateParts.push(photoDate);
      date.textContent = dateParts.join(" - ") || "Uploaded";
      shot.appendChild(date);

      return shot;
    }

    const label = document.createElement("div");
    label.className = "label";
    label.textContent = "Work photos";
    container.appendChild(label);

    const gallery = document.createElement("div");
    gallery.className = "gallery";
    list.forEach((item) => {
      gallery.appendChild(buildPhotoCard(item));
    });
    container.appendChild(gallery);
  }

  async function loadTaskWorkPhotos(taskIds) {
    const ids = Array.isArray(taskIds) ? taskIds.filter(Boolean) : [];
    if (!ids.length) return new Map();
    const { data, error } = await CN.sb
      .from("media_links")
      .select("id, task_id, tag, created_at, media:media(id, path, mime_type, created_at)")
      .eq("tenant_id", profile.tenant_id)
      .in("task_id", ids)
      .neq("tag", "reference")
      .order("created_at", { ascending: false });
    if (error) throw error;
    const withUrls = await attachSignedUrls(data || []);
    const map = new Map();
    withUrls.forEach((item) => {
      if (!map.has(item.task_id)) map.set(item.task_id, []);
      map.get(item.task_id).push(item);
    });
    return map;
  }

  async function loadChecklists(taskIds) {
    const map = new Map();
    const ids = Array.isArray(taskIds) ? taskIds.filter(Boolean) : [];
    if (!ids.length) return map;
    const { data, error } = await CN.sb
      .from("task_checklist_items")
      .select("task_id, label, done, sort_order, created_at")
      .eq("tenant_id", profile.tenant_id)
      .in("task_id", ids)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (error) throw error;
    (data || []).forEach((row) => {
      if (!map.has(row.task_id)) map.set(row.task_id, []);
      map.get(row.task_id).push(row);
    });
    return map;
  }

  const taskColumns = "id, property_id, day_date, status, duration_minutes, start_at, end_at, completed_at, notes, checklist_note, property:properties(id, address), label:task_labels(name)";

  function clientTasks() {
    return CN.sb.from("tasks").select(taskColumns).eq("tenant_id", profile.tenant_id);
  }

  async function loadUpcoming() {
    const today = TIME.todayKey();
    const { data, error } = await clientTasks()
      .gte("day_date", today)
      .neq("status", "done")
      .neq("status", "canceled")
      .order("day_date", { ascending: true });
    if (error) throw error;
    return data || [];
  }

  async function loadHistory() {
    const { data, error } = await clientTasks()
      .eq("status", "done")
      .order("completed_at", { ascending: false, nullsFirst: false })
      .order("day_date", { ascending: false })
      .limit(50);
    if (error) throw error;
    return data || [];
  }

  function renderList(container, tasks, emptyMessage, options) {
    if (!container) return;
    container.innerHTML = "";
    if (!tasks.length) {
      container.innerHTML = `<div class="empty-state"><div class="empty-state__msg">${emptyMessage}</div></div>`;
      return;
    }
    const cards = new Map();
    function loadDetails(ids, kind) {
      const photos = kind === "photos";
      const request = photos ? loadTaskWorkPhotos(ids) : loadChecklists(ids);
      request.then((rows) => {
        for (const id of ids) {
          const card = cards.get(id);
          const items = rows.get(id) || [];
          if (photos) {
            card.photos.replaceChildren();
            if (items.length) renderGallery(card.photos, items);
          } else {
            renderChecklistColumns(card.checklist, items, card.note);
          }
        }
      }).catch(() => {
        for (const id of ids) {
          const section = cards.get(id)[kind];
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "btn";
          retry.textContent = photos ? "Retry loading photos" : "Retry loading checklist";
          retry.onclick = () => { retry.remove(); loadDetails([id], kind); };
          section.appendChild(retry);
        }
      });
    }

    function loadCards(ids) {
      for (let offset = 0; offset < ids.length; offset += 6) {
        const batch = ids.slice(offset, offset + 6);
        loadDetails(batch, "checklist");
        loadDetails(batch, "photos");
      }
    }

    const observer = window.IntersectionObserver && new IntersectionObserver((entries) => {
      const visible = entries.filter((entry) => entry.isIntersecting);
      visible.forEach((entry) => observer.unobserve(entry.target));
      loadCards(visible.map((entry) => entry.target.dataset.clientTaskId));
    }, { rootMargin: "160px 0px" });
    const list = document.createElement("div");
    list.className = "booking-list";
    tasks.forEach((task) => {
      const card = document.createElement("div");
      card.className = "booking-card";
      card.dataset.clientTaskId = task.id;
      if (task.id === targetTaskId) {
        card.classList.add("is-target-cleaning");
        card.setAttribute("aria-current", "true");
        card.tabIndex = -1;
      }

      const top = document.createElement("div");
      top.className = "booking-top";
      const when = document.createElement("div");
      when.className = "booking-when";
      const dateEl = document.createElement("div");
      dateEl.className = "booking-date";
      dateEl.textContent = getDisplayDate(task, options);
      const timeEl = document.createElement("div");
      timeEl.className = "small-muted";
      timeEl.textContent = fmtTimeRange(task.start_at, task.end_at, task.duration_minutes);
      when.appendChild(dateEl);
      when.appendChild(timeEl);

      const main = document.createElement("div");
      main.className = "booking-main";
      const title = document.createElement("div");
      title.className = "booking-title";
      title.textContent = task.label ? task.label.name : "Cleaning";
      const sub = document.createElement("div");
      sub.className = "small-muted";
      sub.textContent = task.property ? task.property.address : "Property";
      main.appendChild(title);
      main.appendChild(sub);

      const status = document.createElement("div");
      status.className = "booking-status";
      const badge = statusBadge(task.status);
      const badgeEl = document.createElement("span");
      badgeEl.className = `badge ${badge.className}`;
      badgeEl.textContent = badge.label;
      status.appendChild(badgeEl);
      if (task.status === "done") {
        const stamp = formatCompletedStamp(task.completed_at);
        if (stamp) {
          const stampEl = document.createElement("div");
          stampEl.className = "small-muted";
          stampEl.textContent = stamp;
          status.appendChild(stampEl);
        }
      }

      top.appendChild(when);
      top.appendChild(main);
      top.appendChild(status);
      card.appendChild(top);

      if (task.notes) {
        const details = document.createElement("div");
        details.className = "booking-details";
        const notes = document.createElement("div");
        notes.className = "booking-notes";
        notes.textContent = task.notes;
        details.appendChild(notes);
        card.appendChild(details);
      }

      const checklist = document.createElement("div");
      const photos = document.createElement("div");
      if (task.checklist_note) renderChecklistColumns(checklist, [], task.checklist_note);
      cards.set(task.id, { checklist, photos, note: task.checklist_note });
      card.append(checklist, photos);
      list.appendChild(card);
      if (observer) observer.observe(card);
    });
    container.appendChild(list);
    if (!observer) loadCards([...cards.keys()]);
  }

  async function setClientView(view, linkedTask) {
    const selectedView = view === "history" ? "history" : "upcoming";
    activeView = selectedView;
    if (viewToggle) {
      viewToggle.querySelectorAll("[data-view]").forEach((el) => {
        el.classList.toggle("is-active", el.getAttribute("data-view") === selectedView);
      });
    }
    if (upcomingWrap && historyWrap) {
      upcomingWrap.style.display = selectedView === "upcoming" ? "block" : "none";
      historyWrap.style.display = selectedView === "history" ? "block" : "none";
    }
    if (loadedViews.has(selectedView)) return;
    loadedViews.add(selectedView);
    const past = selectedView === "history";
    const container = past ? historyEl : upcomingEl;
    container.textContent = "Loading cleanings…";
    try {
      const tasks = past ? await loadHistory() : await loadUpcoming();
      if (linkedTask && !tasks.some((task) => task.id === linkedTask.id)) tasks.unshift(linkedTask);
      renderList(container, tasks, past ? "No history yet." : "No upcoming cleanings.", { useCompletedAt: past });
      if (linkedTask && activeView === selectedView) {
        const card = container.querySelector(`[data-client-task-id="${targetTaskId}"]`);
        card.scrollIntoView({ block: "start" });
        card.focus({ preventScroll: true });
      }
    } catch (e) {
      loadedViews.delete(selectedView);
      container.textContent = "Unable to load cleanings. Select the tab to retry.";
      if (activeView === selectedView) toast(e.message || String(e), "error");
    }
  }

  if (viewToggle) {
    viewToggle.querySelectorAll("[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const view = btn.getAttribute("data-view");
        setClientView(view);
      });
    });
  }

  let linkedTask;
  if (targetTaskId) {
    const { data, error } = await clientTasks().eq("id", targetTaskId).maybeSingle();
    if (data && (data.status === "done" || (data.status !== "canceled" && data.day_date >= TIME.todayKey()))) linkedTask = data;
    if (error || !linkedTask) toast("This cleaning could not be opened.", "error");
  }
  if (!activeView) setClientView(linkedTask?.status === "done" ? "history" : "upcoming", linkedTask);
})();
