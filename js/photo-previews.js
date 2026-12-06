(() => {
  "use strict";

  function makePreview(canvas) {
    const scale = Math.min(1, 480 / Math.max(canvas.width, canvas.height));
    const small = document.createElement("canvas");
    small.width = Math.max(1, Math.round(canvas.width * scale));
    small.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = small.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, small.width, small.height);
    return small.toDataURL("image/jpeg", 0.78).split(",")[1];
  }

  async function upload({ file, path, propertyId, taskId, tag, preview }) {
    const bucket = String(window.CN_CONFIG?.SUPABASE_MEDIA_BUCKET || "media").trim() || "media";
    const mimeType = file.type || "application/octet-stream";
    const { error } = await window.CN.sb.storage.from(bucket).upload(path, file, { contentType: mimeType });
    if (error) throw error;
    const result = await window.CN.sb.rpc("register_cleaning_photo", {
      p_path: path, p_mime_type: mimeType, p_property_id: propertyId || null,
      p_task_id: taskId || null, p_tag: tag || "other", p_preview: preview || null
    });
    if (result.error) throw result.error;
  }

  function image(item) {
    const img = document.createElement("img");
    img.decoding = "async";
    img.alt = item.tag === "reference" ? "Reference photo" : "Work photo";
    if (item.media?.path) {
      img.dataset.action = "open-photo";
      img.dataset.mediaId = item.media.id;
      img.dataset.mediaPath = item.media.path;
      img.tabIndex = 0;
      img.setAttribute("role", "button");
      img.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          img.click();
        }
      });
    }
    return img;
  }

  async function loadPreviews(images) {
    const ids = [...new Set(images.map((img) => img.dataset.mediaId))];
    try {
      const { data, error } = await window.CN.sb.from("media_photo_previews")
        .select("media_id,jpeg_base64").in("media_id", ids);
      if (error) throw error;
      const previews = new Map(data.map((row) => [row.media_id, row.jpeg_base64]));
      for (const img of images) {
        const jpeg = previews.get(img.dataset.mediaId);
        if (jpeg && img.isConnected) img.src = "data:image/jpeg;base64," + jpeg;
      }
    } finally {
      for (const img of images) {
        if (img.isConnected && !img.hasAttribute("src")) img.alt = "Open full photo";
      }
    }
  }

  function requestPreviews(images) {
    for (let offset = 0; offset < images.length; offset += 24) {
      loadPreviews(images.slice(offset, offset + 24)).catch((error) => {
        console.warn("Photo previews unavailable", error.message);
      });
    }
  }

  const observer = window.IntersectionObserver && new IntersectionObserver((entries) => {
    const images = [];
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      observer.unobserve(target);
      const img = target.querySelector("img[data-media-id]");
      if (img && target.isConnected) images.push(img);
    }
    requestPreviews(images);
  }, { rootMargin: "160px 0px" });

  customElements.define("cn-photo-card", class extends HTMLElement {
    connectedCallback() {
      const img = this.querySelector("img[data-media-id]");
      if (!img || img.hasAttribute("src")) return;
      if (observer) observer.observe(this);
      else requestPreviews([img]);
    }
    disconnectedCallback() { observer?.unobserve(this); }
  });

  window.CNPhotos = { makePreview, upload, image };
})();
