import { getVersion } from "@tauri-apps/api/app";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { stat } from "@tauri-apps/plugin-fs";

type OutputFormat = "mp4" | "mkv" | "mov" | "webm" | "gif";

interface CompressionOptions {
  outputFormat: OutputFormat;
  codec: "libx264" | "libx264-fast" | "libx265" | "libx265-fast";
  frameRate: number | null;
  method: "target_size" | "target_quality";
  targetSizeMb: number | null;
  crf: number | null;
  legacyCompatible: boolean;
}

interface ProgressPayload {
  jobId: number;
  percent: number;
  stage: string;
}

interface CompressionResult {
  outputPath: string;
  sizeBytes: number | null;
}

interface QueueEntry {
  path: string;
  name: string;
  outputStem: string;
  outputFilename?: string;
  outputSizeBytes?: number | null;
  trim: { startSeconds: number; endSeconds: number | null };
  clipFraction: number;
  sizeMb?: number | null;
  metadata?: VideoMetadata | null;
  thumbnailUrl?: string;
  details?: Promise<void>;
  status: "Ready" | "Running" | "Complete" | "Failed" | "Cancelled";
  progress?: Pick<ProgressPayload, "percent" | "stage">;
  message: string;
}

interface VideoMetadata {
  streams?: {
    height?: number;
    avg_frame_rate?: string;
  }[];
  format?: { duration?: string };
}

const DEFAULT_OPTIONS: CompressionOptions = {
  outputFormat: "mp4",
  codec: "libx264",
  frameRate: null,
  method: "target_size",
  targetSizeMb: null,
  crf: 23,
  legacyCompatible: false,
};

let currentOptions: CompressionOptions = { ...DEFAULT_OPTIONS };
let selectedFilePath: string | null = null;
let selectedFileSizeMb: number | null = null;
let selectedDurationSeconds: number | null = null;
let selectedFrameRate: number | null = null;
let fileSelectionVersion = 0;
let trimOpenRequest = 0;
let isReadingFile = false;
let isCompressing = false;
let hasCompletedJob = false;
const videoQueue: QueueEntry[] = [];
const queueRows = new Map<QueueEntry, HTMLLIElement>();
let cancelQueueDrag: (() => void) | undefined;
let queueOrderLocked = false;
let loadingQueueDetails = false;
let activeJob: QueueEntry | null = null;
let jobId = 0;
let cancelRequested = false;
let cancelRequest: Promise<void> | null = null;
let trimStartSeconds = 0;
let trimEndSeconds: number | null = null;
let previewUrl: string | null = null;
let previewTimer: ReturnType<typeof setTimeout> | undefined;
let previewRequest = 0;
let previewBusy = false;
let playbackRequest = 0;
let playbackFrame = 0;
let playingTrim = false;

const dropzone = document.getElementById("dropzone")!;
const selectedFileCard = document.getElementById("selected-file-card")!;
const queuePanel = document.getElementById("video-queue")!;
const queueList = document.getElementById("video-queue-list")!;
const queueCardTemplate = document.getElementById("video-queue-card") as HTMLTemplateElement;
const selectedQueueGrip = document.getElementById("selected-queue-grip") as HTMLButtonElement;
const outputFilenameInput = document.getElementById("selected-file-label") as HTMLInputElement;
const videoMetadataLabel = document.getElementById("video-metadata")!;
const sourceSizeLabel = document.getElementById("source-size")!;
const videoDurationLabel = document.getElementById("video-duration")!;
const videoThumbnail = document.getElementById("video-thumbnail") as HTMLImageElement;
const estimatedSizeLabel = document.getElementById("estimated-output-size")!;
const trimControls = document.getElementById("trim-controls") as HTMLFieldSetElement;
const trimToggle = document.getElementById("trim-toggle") as HTMLButtonElement;
const trimToggleLabel = document.getElementById("trim-toggle-label")!;
const trimPreview = document.getElementById("trim-preview") as HTMLImageElement;
const trimPlayer = document.getElementById("trim-player") as HTMLVideoElement;
const trimPlayButton = document.getElementById("trim-play") as HTMLButtonElement;
const trimPlaybackStatus = document.getElementById("trim-playback-status")!;
const trimPreviewTime = document.getElementById("trim-preview-time")!;
const trimTimeline = document.getElementById("trim-timeline")!;
const trimFilmstrip = document.getElementById("trim-filmstrip")!;
const trimStartHandle = document.getElementById("trim-start-handle") as HTMLInputElement;
const trimEndHandle = document.getElementById("trim-end-handle") as HTMLInputElement;
const removeFileBtn = document.getElementById("remove-file-btn") as HTMLButtonElement;
const pickBtn = document.getElementById("pick-btn") as HTMLButtonElement;
const compressBtn = document.getElementById("compress-btn") as HTMLButtonElement;
const compressionActions = document.getElementById("compression-actions")!;
const cancelBtn = document.getElementById("cancel-btn") as HTMLButtonElement;
const progressBar = document.getElementById("progress-bar") as HTMLProgressElement;
const progressRow = document.getElementById("progress-row")!;
const progressLabel = document.getElementById("progress-label")!;
const progressPct = document.getElementById("progress-pct")!;
const statusMsg = document.getElementById("status-msg")!;
const ffmpegStatus = document.getElementById("ffmpeg-status")!;

const settings = document.getElementById("output-settings") as HTMLFieldSetElement;
const outputFormatSelect = document.getElementById("output-format") as HTMLSelectElement;
const outputFormatNote = document.getElementById("output-format-note")!;
const frameRateControl = document.getElementById("frame-rate-control")!;
const compressionControls = document.getElementById("compression-controls")!;
const videoCodecControl = document.getElementById("video-codec-control")!;
const legacyControl = document.getElementById("legacy-control")!;
const codecSelect = document.getElementById("opt-codec") as HTMLSelectElement;
const frameRateSelect = document.getElementById("opt-frame-rate") as HTMLSelectElement;
const methodSelect = document.getElementById("opt-method") as HTMLSelectElement;
const targetSizeInput = document.getElementById("opt-target-size") as HTMLInputElement;
const targetSizeSlider = document.getElementById("target-size-slider") as HTMLInputElement;
const minimumTargetMb = Number(targetSizeInput.min);
const maximumTargetMb = Number(targetSizeInput.max);
const lastTargetSizeStep = Number(targetSizeSlider.max);
const logTargetSizeRange = Math.log(maximumTargetMb / minimumTargetMb);
const sizePresetButtons = document.querySelectorAll<HTMLButtonElement>("[data-target-size]");
const crfInput = document.getElementById("opt-crf") as HTMLInputElement;
const crfReadout = document.getElementById("crf-readout")!;
const crfQuality = document.getElementById("crf-quality")!;
const legacyCheckbox = document.getElementById("opt-legacy") as HTMLInputElement;
const rowTargetSize = document.getElementById("row-target-size")!;
const rowTargetQuality = document.getElementById("row-target-quality")!;

function setStatus(text: string, type: "" | "ok" | "err" = "", element = statusMsg) {
  if (element.textContent !== text) element.textContent = text;
  element.classList.toggle("ok", type === "ok");
  element.classList.toggle("err", type === "err");
}

function readTrim() {
  const end = trimEndSeconds ?? selectedDurationSeconds;
  const duration = end === null ? null : end - trimStartSeconds;
  const fraction = duration !== null && selectedDurationSeconds !== null
    ? duration / selectedDurationSeconds
    : 1;
  return { startSeconds: trimStartSeconds, endSeconds: trimEndSeconds, duration, fraction };
}

function formatTrimTime(seconds: number) {
  const centiseconds = Math.floor(Math.max(0, seconds) * 100);
  const minutes = Math.floor(centiseconds / 6000);
  const remainder = ((centiseconds % 6000) / 100).toFixed(2).padStart(5, "0");
  return `${minutes}:${remainder}`;
}

function clearTrimPreview() {
  stopTrimPlayback();
  trimPlayer.removeAttribute("src");
  trimPlayer.load();
  previewRequest++;
  clearTimeout(previewTimer);
  trimControls.hidden = true;
  trimToggle.setAttribute("aria-expanded", "false");
  trimStartSeconds = 0;
  trimEndSeconds = null;
  trimToggleLabel.textContent = "Trim";
  trimPreview.removeAttribute("src");
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  for (const image of trimFilmstrip.querySelectorAll<HTMLImageElement>("img[src]")) {
    URL.revokeObjectURL(image.src);
  }
  trimFilmstrip.replaceChildren();
}

async function videoFrameUrl(inputPath: string, atSeconds: number, preview = false) {
  const image = await invoke<ArrayBuffer>("video_thumbnail", { inputPath, atSeconds, preview });
  return URL.createObjectURL(new Blob([image], { type: "image/jpeg" }));
}

function previewTrimFrame(seconds: number) {
  if (!selectedFilePath || selectedDurationSeconds === null) return;
  stopTrimPlayback();
  const inputPath = selectedFilePath;
  const duration = selectedDurationSeconds;
  const request = ++previewRequest;
  showTrimPlayhead(seconds, duration);
  const atSeconds = Math.min(seconds, Math.max(0, duration - 1 / (selectedFrameRate ?? 24)));
  clearTimeout(previewTimer);
  async function load() {
    if (request !== previewRequest) return;
    if (previewBusy) {
      previewTimer = setTimeout(load, 80);
      return;
    }
    previewBusy = true;
    try {
      const url = await videoFrameUrl(inputPath, atSeconds, true);
      if (request !== previewRequest) {
        URL.revokeObjectURL(url);
        return;
      }
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = url;
      trimPreview.src = url;
    } catch {
      if (request === previewRequest) {
        trimPreview.removeAttribute("src");
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = null;
        if (!trimPlaybackStatus.textContent) {
          trimPlaybackStatus.textContent = `Frame unavailable at ${formatTrimTime(seconds)}.`;
        }
      }
    } finally {
      previewBusy = false;
    }
  }
  previewTimer = setTimeout(load, 80);
}

function showTrimPlayhead(seconds: number, duration: number) {
  trimPreviewTime.textContent = formatTrimTime(seconds);
  trimTimeline.style.setProperty("--playhead", `${seconds / duration * 100}%`);
}

function stopTrimPlayback() {
  playbackRequest++;
  playingTrim = false;
  cancelAnimationFrame(playbackFrame);
  trimPlayer.pause();
  trimPlayer.hidden = true;
  trimPreview.hidden = false;
  trimPlayButton.classList.remove("is-playing");
  trimPlayButton.setAttribute("aria-label", "Play clip");
  trimPlaybackStatus.textContent = "";
}

function showTrimPlaybackError() {
  previewTrimFrame(trimStartSeconds);
  trimPlaybackStatus.textContent = "Playback is unavailable for this video. You can still preview frames.";
}

trimPlayer.addEventListener("error", () => {
  if (playingTrim) showTrimPlaybackError();
});

trimPlayButton.addEventListener("click", async () => {
  const duration = selectedDurationSeconds;
  if (!selectedFilePath || duration === null || trimControls.hidden || trimControls.disabled) return;

  if (playingTrim) {
    previewTrimFrame(trimPlayer.currentTime);
    return;
  }

  const { startSeconds, endSeconds } = readTrim();
  const end = endSeconds ?? duration;
  const request = ++playbackRequest;
  previewRequest++;
  clearTimeout(previewTimer);
  playingTrim = true;
  trimPlaybackStatus.textContent = "";
  trimPlayButton.classList.add("is-playing");
  trimPlayButton.setAttribute("aria-label", "Pause clip");
  trimPreview.hidden = true;
  trimPlayer.hidden = false;
  showTrimPlayhead(startSeconds, duration);

  try {
    if (!trimPlayer.hasAttribute("src")) {
      trimPlayer.src = convertFileSrc(selectedFilePath);
    }
    trimPlayer.currentTime = startSeconds;
    await trimPlayer.play();
    if (request !== playbackRequest) return;

    const updatePlayback = () => {
      if (request !== playbackRequest) return;
      const time = trimPlayer.currentTime;
      if (time >= end || trimPlayer.ended) {
        previewTrimFrame(Math.min(time, end));
        return;
      }
      showTrimPlayhead(time, duration);
      playbackFrame = requestAnimationFrame(updatePlayback);
    };
    playbackFrame = requestAnimationFrame(updatePlayback);
  } catch {
    if (request !== playbackRequest) return;
    showTrimPlaybackError();
  }
});

function syncTrimTimeline() {
  const duration = selectedDurationSeconds;
  if (duration === null) return;
  const start = trimStartSeconds;
  const end = trimEndSeconds ?? duration;
  trimStartHandle.value = String(start);
  trimEndHandle.value = String(end);
  trimStartHandle.setAttribute("aria-valuetext", formatTrimTime(start));
  trimEndHandle.setAttribute("aria-valuetext", formatTrimTime(end));
  trimTimeline.style.setProperty("--start", `${start / duration * 100}%`);
  trimTimeline.style.setProperty("--end", `${end / duration * 100}%`);
  trimToggleLabel.textContent = start > 0 || trimEndSeconds !== null ? "Edit trim" : "Trim";
}

async function loadTrimFilmstrip(inputPath: string, duration: number, selectionVersion: number) {
  const frameCount = 7;
  const frames = Array.from({ length: frameCount }, (_, index) => {
    const atSeconds = duration * (index + 0.5) / frameCount;
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", `Preview at ${formatTrimTime(atSeconds)}`);
    button.title = formatTrimTime(atSeconds);
    const image = new Image();
    image.alt = "";
    button.append(image);
    button.addEventListener("click", (event) => {
      const { left, width } = trimFilmstrip.getBoundingClientRect();
      const seconds = event.detail && width
        ? Math.min(duration, Math.max(0, (event.clientX - left) / width * duration))
        : atSeconds;
      previewTrimFrame(seconds);
    });
    trimFilmstrip.append(button);
    return { image, atSeconds };
  });

  for (const { image, atSeconds } of frames) {
    if (selectionVersion !== fileSelectionVersion) return;
    try {
      const url = await videoFrameUrl(inputPath, atSeconds);
      if (selectionVersion !== fileSelectionVersion) {
        URL.revokeObjectURL(url);
        return;
      }
      image.src = url;
    } catch {
      // Other positions can still be previewed if this frame is unavailable.
    }
  }
}

function toggleTrimEditor() {
  const duration = selectedDurationSeconds;
  if (duration === null || !selectedFilePath || trimToggle.disabled) return;
  trimControls.hidden = !trimControls.hidden;
  trimToggle.setAttribute("aria-expanded", String(!trimControls.hidden));
  if (trimControls.hidden) {
    stopTrimPlayback();
    return;
  }
  if (trimFilmstrip.childElementCount) return;

  trimStartHandle.max = String(duration);
  trimEndHandle.max = String(duration);
  syncTrimTimeline();
  previewTrimFrame(trimStartSeconds);
  void loadTrimFilmstrip(selectedFilePath, duration, fileSelectionVersion);
}

trimToggle.addEventListener("click", toggleTrimEditor);
document.addEventListener("click", (event) => {
  const insideVideo = event.composedPath().some((node) =>
    node instanceof Element && node.classList.contains("file-strip")
  );
  if (insideVideo) return;
  trimOpenRequest++;
  if (!trimControls.hidden) toggleTrimEditor();
}, true);

function targetSizeMb(clipFraction: number, sizeMb = selectedFileSizeMb) {
  return currentOptions.targetSizeMb ??
    (sizeMb ? Number(Math.max(0.5, sizeMb * clipFraction * 0.5).toFixed(2)) : 10);
}

function outputFilenameStem(filename: string) {
  return filename.replace(/\.(?:mp4|mkv|mov|webm|gif)$/i, "");
}

function pathKey(path: string) {
  return path.replace(/\\/g, "/").toLowerCase();
}

function videoFolder(path: string) {
  return path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

function saveSelectedVideo() {
  const entry = videoQueue.find(({ path }) => path === selectedFilePath);
  if (!entry || entry.status === "Complete") return;
  const { startSeconds, endSeconds, fraction } = readTrim();
  entry.outputStem = outputFilenameStem(outputFilenameInput.value.trim());
  entry.trim = { startSeconds, endSeconds };
  entry.clipFraction = fraction;
  if (!isReadingFile) entry.sizeMb = selectedFileSizeMb;
}

function moveQueuedVideo(entry: QueueEntry, position: number) {
  const from = videoQueue.indexOf(entry);
  if (isCompressing || queueOrderLocked || from < 0 || position < 0 || position >= videoQueue.length || from === position) return;
  videoQueue.splice(from, 1);
  videoQueue.splice(position, 0, entry);
  if (playingTrim) stopTrimPlayback();
  renderQueue();
}

function queueDropTarget(entry: QueueEntry, y: number, midpoints: number[]) {
  const from = videoQueue.indexOf(entry);
  const before = midpoints.findIndex((midpoint) => y + window.scrollY < midpoint);
  const insertion = before === -1 ? videoQueue.length : before;
  const position = insertion - Number(from < insertion);
  const target = videoQueue[before === -1 ? videoQueue.length - 1 : before];
  return {
    position,
    row: from === position ? undefined : queueRows.get(target),
    side: before === -1 ? "after" : "before",
  };
}

function bindQueueGrip(grip: HTMLButtonElement, getEntry: () => QueueEntry | undefined) {
  let drag: {
    entry: QueueEntry;
    pointerId: number;
    startX: number;
    startY: number;
    y: number;
    bounds: DOMRect;
    midpoints: number[];
  } | null = null;
  let marker: HTMLLIElement | undefined;
  let ghost: HTMLElement | null = null;
  let scrollFrame = 0;

  function updateMarker() {
    if (!drag) return;
    const target = queueDropTarget(drag.entry, drag.y, drag.midpoints);
    if (marker !== target.row) marker?.removeAttribute("data-drop");
    marker = target.row;
    if (marker) marker.dataset.drop = target.side;
  }

  function scrollWhileDragging() {
    scrollFrame = 0;
    if (!drag) return;
    const edge = 48;
    const speed = Math.min(18, Math.max(-18, (drag.y - (window.innerHeight - edge)) / 3));
    const scroll = drag.y < edge ? Math.max(-18, (drag.y - edge) / 3)
      : drag.y > window.innerHeight - edge ? speed : 0;
    if (!scroll) return;
    window.scrollBy(0, scroll);
    updateMarker();
    scrollFrame = requestAnimationFrame(scrollWhileDragging);
  }

  function stopDrag(pointerId: number) {
    if (drag?.pointerId !== pointerId) return;
    drag = null;
    cancelQueueDrag = undefined;
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
    marker?.removeAttribute("data-drop");
    marker = undefined;
    ghost?.remove();
    ghost = null;
    grip.classList.remove("is-held", "is-dragging");
    if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
  }

  grip.addEventListener("pointerdown", (event) => {
    const entry = getEntry();
    const card = grip.closest(".file-strip");
    if (isCompressing || queueOrderLocked || !entry || !card || !event.isPrimary || event.button !== 0 || videoQueue.length < 2) return;
    event.preventDefault();
    grip.focus({ preventScroll: true });
    grip.setPointerCapture(event.pointerId);
    grip.classList.add("is-held");
    drag = {
      entry, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, y: event.clientY,
      bounds: card.getBoundingClientRect(),
      midpoints: videoQueue.map((item) => {
        const bounds = queueRows.get(item)!.getBoundingClientRect();
        return bounds.top + bounds.height / 2 + window.scrollY;
      }),
    };
    cancelQueueDrag = () => stopDrag(event.pointerId);
  });

  grip.addEventListener("pointermove", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    drag.y = event.clientY;
    if (!grip.classList.contains("is-dragging") && Math.abs(drag.y - drag.startY) < 4) return;
    grip.classList.add("is-dragging");
    if (!ghost) {
      const summary = grip.closest(".file-strip")!.querySelector(".video-summary")!;
      const copy = summary.cloneNode(true) as HTMLElement;
      for (const node of copy.querySelectorAll("[id]")) node.removeAttribute("id");
      const input = copy.querySelector("input");
      const currentName = summary.querySelector("input");
      if (input && currentName) input.value = currentName.value;
      ghost = document.createElement("div");
      ghost.className = "file-strip queue-drag-preview";
      ghost.inert = true;
      ghost.setAttribute("aria-hidden", "true");
      ghost.style.width = `${drag.bounds.width}px`;
      ghost.append(copy);
      document.body.append(ghost);
    }
    const xOffset = Math.max(-12, Math.min(20, event.clientX - drag.startX));
    ghost.style.left = `${drag.bounds.left + 8 + xOffset}px`;
    ghost.style.top = `${drag.y - ghost.offsetHeight / 2}px`;
    updateMarker();
    if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollWhileDragging);
  });

  grip.addEventListener("pointerup", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    const entry = drag.entry;
    const target = ghost ? queueDropTarget(entry, event.clientY, drag.midpoints) : null;
    stopDrag(event.pointerId);
    if (target) moveQueuedVideo(entry, target.position);
    grip.focus({ preventScroll: true });
  });

  grip.addEventListener("pointercancel", (event) => stopDrag(event.pointerId));
  grip.addEventListener("lostpointercapture", (event) => stopDrag(event.pointerId));

  grip.addEventListener("keydown", (event) => {
    const entry = getEntry();
    if (!entry || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    moveQueuedVideo(entry, videoQueue.indexOf(entry) + (event.key === "ArrowUp" ? -1 : 1));
    grip.focus();
  });
}

bindQueueGrip(selectedQueueGrip, () => videoQueue.find((entry) => entry.path === selectedFilePath));

function createQueueCard(entry: QueueEntry) {
  const card = queueCardTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
  bindQueueGrip(card.querySelector<HTMLButtonElement>(".queue-grip")!, () => entry);
  card.querySelector(".queue-name")!.addEventListener("click", () =>
    void selectVideo(entry, "name", !trimControls.hidden)
  );
  card.querySelector(".video-tile")!.addEventListener("click", () => void selectVideo(entry, "trim"));
  card.addEventListener("click", (event) => {
    if (trimControls.hidden || !(event.target instanceof Element) || event.target.closest("button")) return;
    void selectVideo(entry, "trim");
  });
  const remove = card.querySelector(".queue-remove")!;
  remove.setAttribute("aria-label", `Remove ${entry.name} from queue`);
  remove.addEventListener("click", () => removeVideo(entry));
  return card;
}

function updateQueueCard(entry: QueueEntry) {
  const card = queueRows.get(entry)?.querySelector<HTMLElement>(".queue-card");
  if (!card) return;
  const name = card.querySelector<HTMLButtonElement>(".queue-name")!;
  const displayName = entry.outputFilename ?? `${entry.outputStem}.${currentOptions.outputFormat}`;
  name.textContent = displayName;
  name.title = `Original: ${entry.name}`;
  name.disabled = isCompressing;
  const grip = card.querySelector<HTMLButtonElement>(".queue-grip")!;
  grip.disabled = isCompressing || queueOrderLocked;
  grip.setAttribute("aria-label", `Reorder ${entry.name}. Use the up and down arrow keys.`);
  const thumbButton = card.querySelector<HTMLButtonElement>(".video-tile")!;
  const trimLabel = entry.trim.startSeconds > 0 || entry.trim.endSeconds !== null ? "Edit trim" : "Trim";
  thumbButton.querySelector(".trim-toggle-text")!.textContent = trimLabel;
  thumbButton.setAttribute("aria-label", `${trimLabel} for ${entry.name}`);
  const { metadata, duration } = getVideoDetails(entry.metadata);
  thumbButton.disabled = isCompressing || entry.status === "Complete" || duration === null;
  const thumbnail = thumbButton.querySelector("img")!;
  if (entry.thumbnailUrl) thumbnail.src = entry.thumbnailUrl;
  thumbnail.hidden = !entry.thumbnailUrl;
  card.querySelector(".queue-metadata")!.textContent = metadata;
  card.querySelector(".video-duration")!.textContent = duration === null ? "" : formatVideoDuration(duration);
  card.querySelector(".queue-source-size")!.textContent = entry.sizeMb == null ? "" : `${entry.sizeMb.toFixed(2)} MB`;
  updateQueueEstimate(entry);
  const remove = card.querySelector<HTMLButtonElement>(".queue-remove")!;
  remove.hidden = isCompressing;
  showQueueStatus(entry);
}

function renderQueue() {
  const batch = videoQueue.length > 1;
  queuePanel.hidden = !batch;
  const active = videoQueue.find((entry) => entry.path === selectedFilePath);
  for (const entry of videoQueue) {
    if (!batch || queueRows.has(entry)) continue;
    const row = document.createElement("li");
    queueRows.set(entry, row);
    queueList.append(row);
  }

  if (batch) {
    let nextRow = queueList.firstElementChild;
    for (const entry of videoQueue) {
      const row = queueRows.get(entry)!;
      if (row !== nextRow) queueList.insertBefore(row, nextRow);
      nextRow = row.nextElementSibling;
    }
  }

  const selectedRow = batch && active ? queueRows.get(active) : undefined;
  if (selectedRow) {
    if (selectedFileCard.parentElement !== selectedRow) selectedRow.replaceChildren(selectedFileCard);
  } else if (selectedFileCard.previousElementSibling !== queuePanel) {
    queuePanel.after(selectedFileCard);
  }

  for (const [entry, row] of queueRows) {
    if (!batch || !videoQueue.includes(entry)) {
      row.remove();
      queueRows.delete(entry);
    } else if (row !== selectedRow) {
      if (!row.firstElementChild) row.append(createQueueCard(entry));
      updateQueueCard(entry);
    }
  }
  if (batch) void loadQueueDetails();
}

function showQueueStatus(entry: QueueEntry) {
  const row = queueRows.get(entry);
  const label = row?.querySelector<HTMLElement>(".queue-status");
  if (!label) return;
  const running = entry.status === "Running";
  label.textContent = running ? entry.progress?.stage ?? "Starting..." : entry.status;
  label.classList.toggle("is-complete", entry.status === "Complete");
  label.dataset.status = entry.status;
  label.title = entry.message;
  const progress = row?.querySelector<HTMLElement>(".progress-row");
  if (progress) {
    progress.hidden = !running;
    const percent = entry.progress?.percent ?? 0;
    progress.querySelector("progress")!.value = percent;
    progress.querySelector(".progress-value")!.textContent = `${percent.toFixed(1)}%`;
  }
  const message = row?.querySelector<HTMLElement>(".status-msg");
  if (message) setStatus(entry.message, entry.status === "Complete" ? "ok" : entry.message ? "err" : "", message);
}

function estimateOutputSize(sizeMb: number | null, duration: number | null, fraction: number, frameRate: number | null) {
  if (currentOptions.outputFormat === "gif") return "";

  if (currentOptions.method === "target_quality") {
    if (sizeMb === null) return "Size estimate unavailable";
    const qualityFactor = 2 ** ((23 - (currentOptions.crf ?? 23)) / 6);
    const codecFactor = currentOptions.outputFormat === "webm" || currentOptions.codec.startsWith("libx265") ? 0.45 : 0.65;
    const frameRateFactor = currentOptions.frameRate && frameRate
      ? Math.min(1, currentOptions.frameRate / frameRate)
      : 1;
    const estimatedMb = sizeMb * fraction * qualityFactor * codecFactor * frameRateFactor;
    return `→ ${Number(estimatedMb.toPrecision(2)).toLocaleString()} MB`;
  }

  const targetMb = targetSizeMb(fraction, sizeMb);
  if (targetMb > 10240) return "Target exceeds 10,240 MB";
  // Two-pass encoding budgets 95% of the target at a minimum of 100 kbps video + 128 kbps audio.
  const minimumMb = (duration ?? 0) * 228 / 8000;
  const estimatedMb = Math.max(targetMb * 0.95, minimumMb);
  return `→ ${Number(estimatedMb.toPrecision(3)).toLocaleString()} MB`;
}

function updateQueueEstimate(entry: QueueEntry) {
  const label = queueRows.get(entry)?.querySelector<HTMLElement>(".queue-estimate");
  if (!label) return;
  if (showActualOutputSize(label, entry)) return;
  const { duration, frameRate } = getVideoDetails(entry.metadata);
  const end = entry.trim.endSeconds ?? duration;
  const clipDuration = end === null ? null : end - entry.trim.startSeconds;
  label.textContent = entry.sizeMb === undefined && currentOptions.targetSizeMb === null
    ? ""
    : estimateOutputSize(entry.sizeMb ?? null, clipDuration, entry.clipFraction, frameRate);
}

function showActualOutputSize(label: HTMLElement, entry?: QueueEntry) {
  if (entry?.status !== "Complete") {
    label.title = "Approximate output size. Actual encoded size can vary.";
    return false;
  }

  label.title = "Actual saved file size";
  if (entry.outputSizeBytes == null) {
    label.textContent = "Output size unavailable";
    return true;
  }

  const sizeMb = entry.outputSizeBytes / (1024 * 1024);
  label.textContent = sizeMb < 0.01
    ? `→ ${(entry.outputSizeBytes / 1024).toFixed(2)} KB`
    : `→ ${sizeMb.toFixed(2)} MB`;
  return true;
}

function updateEstimatedSize() {
  const trim = readTrim();
  const entry = videoQueue.find(({ path }) => path === selectedFilePath);
  if (!showActualOutputSize(estimatedSizeLabel, entry)) {
    estimatedSizeLabel.textContent = entry && !isReadingFile
      ? estimateOutputSize(selectedFileSizeMb, trim.duration, trim.fraction, selectedFrameRate)
      : "";
  }
  for (const entry of queueRows.keys()) updateQueueEstimate(entry);
}

function clearThumbnail() {
  videoThumbnail.hidden = true;
  videoThumbnail.removeAttribute("src");
}

videoThumbnail.addEventListener("error", clearThumbnail);

function getVideoDetails(info?: VideoMetadata | null) {
  const stream = info?.streams?.[0];
  const [frames, seconds] = (stream?.avg_frame_rate ?? "").split("/").map(Number);
  const fps = frames / seconds;
  const frameRate = Number.isFinite(fps) && fps > 0 ? fps : null;
  const metadata = [
    stream?.height ? `${stream.height}p` : "",
    frameRate ? `${Number(frameRate.toFixed(2))} fps` : "",
  ].filter(Boolean).join(" · ");
  const duration = Number(info?.format?.duration);
  return {
    metadata, frameRate,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
  };
}

function formatVideoDuration(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function showVideoMetadata(info?: VideoMetadata | null) {
  const { metadata, frameRate, duration } = getVideoDetails(info);
  selectedFrameRate = frameRate;
  selectedDurationSeconds = duration;
  videoMetadataLabel.textContent = metadata;
  videoDurationLabel.textContent = duration === null ? "" : formatVideoDuration(duration);
  syncActionButtons();
  updateEstimatedSize();
}

function loadVideoDetails(entry: QueueEntry) {
  return entry.details ??= (async () => {
    const [sizeMb, metadata, thumbnailUrl] = await Promise.all([
      entry.sizeMb === undefined
        ? stat(entry.path).then(({ size }) => size / (1024 * 1024)).catch(() => null)
        : entry.sizeMb,
      invoke<VideoMetadata>("probe_video_metadata", { inputPath: entry.path }).catch(() => null),
      videoFrameUrl(entry.path, 0).catch(() => undefined),
    ]);
    if (!videoQueue.includes(entry)) {
      if (thumbnailUrl) URL.revokeObjectURL(thumbnailUrl);
      return;
    }
    Object.assign(entry, { sizeMb, metadata, thumbnailUrl });
  })();
}

async function loadQueueDetails() {
  if (loadingQueueDetails) return;
  loadingQueueDetails = true;
  try {
    while (!isCompressing && videoQueue.length > 1) {
      const entry = videoQueue.find((item) => !item.details && item.path !== selectedFilePath);
      if (!entry) break;
      await loadVideoDetails(entry);
      updateQueueCard(entry);
    }
  } finally {
    loadingQueueDetails = false;
  }
}

function syncActionButtons() {
  if (isCompressing) cancelQueueDrag?.();
  queuePanel.classList.toggle("is-order-locked", isCompressing || queueOrderLocked);
  const hasFile = Boolean(selectedFilePath);
  const pending = videoQueue.filter((entry) => entry.status !== "Complete").length;
  const batch = videoQueue.length > 1;
  selectedFileCard.hidden = !hasFile;
  compressBtn.hidden = !hasFile || isReadingFile || isCompressing;
  compressBtn.disabled = pending === 0;
  const isGif = currentOptions.outputFormat === "gif";
  compressBtn.textContent = batch
    ? (isGif ? `Convert ${pending || videoQueue.length} to GIF` : `Compress ${pending || videoQueue.length} videos`)
    : (isGif ? "Convert to GIF" : "Compress Video");
  cancelBtn.hidden = !isCompressing;
  cancelBtn.disabled = cancelRequested;
  cancelBtn.textContent = batch ? "Cancel batch" : "Cancel";
  progressRow.hidden = !isCompressing || activeJob?.path !== selectedFilePath;
  compressionActions.hidden = compressBtn.hidden && cancelBtn.hidden;
  removeFileBtn.hidden = !hasFile || isCompressing;
  pickBtn.disabled = isCompressing;
  settings.disabled = isCompressing;
  const trimLocked = isCompressing || hasCompletedJob;
  trimControls.disabled = trimLocked;
  trimToggle.disabled = trimLocked || selectedDurationSeconds === null;
  if (trimLocked) {
    if (playingTrim) stopTrimPlayback();
    trimControls.hidden = true;
    trimToggle.setAttribute("aria-expanded", "false");
  }
  outputFilenameInput.disabled = isCompressing || hasCompletedJob;
  selectedQueueGrip.disabled = isCompressing || queueOrderLocked;
}

function resetProgress(label: string) {
  progressBar.value = 0;
  progressPct.textContent = "0.0%";
  progressLabel.textContent = label;
  progressLabel.classList.remove("is-complete");
  setStatus("");
}

await listen<ProgressPayload>("compression-progress", (event) => {
  if (!activeJob || event.payload.jobId !== jobId) return;
  const { percent, stage } = event.payload;
  const clamped = Math.max(0, Math.min(100, percent));
  activeJob.progress = { percent: clamped, stage };
  showQueueStatus(activeJob);
  if (activeJob.path !== selectedFilePath) return;

  progressBar.value = clamped;
  progressPct.textContent = `${clamped.toFixed(1)}%`;
  progressLabel.textContent = stage;
});

async function selectVideo(entry: QueueEntry, focus?: "name" | "trim", openTrim = focus === "trim") {
  if (isCompressing) return;
  saveSelectedVideo();
  hasCompletedJob = entry.status === "Complete";
  const selectionVersion = ++fileSelectionVersion;
  const trimRequest = ++trimOpenRequest;
  clearThumbnail();
  clearTrimPreview();
  trimStartSeconds = entry.trim.startSeconds;
  trimEndSeconds = entry.trim.endSeconds;
  selectedFilePath = entry.path;
  selectedFileSizeMb = null;
  isReadingFile = true;
  outputFilenameInput.value = entry.outputFilename ?? `${entry.outputStem}.${currentOptions.outputFormat}`;
  outputFilenameInput.title = `Original: ${entry.name}`;
  selectedQueueGrip.setAttribute("aria-label", `Reorder ${entry.name}. Use the up and down arrow keys.`);
  sourceSizeLabel.textContent = "";
  showVideoMetadata();
  resetProgress("Reading file...");
  renderQueue();

  if (focus === "name") {
    if (hasCompletedJob) selectedFileCard.focus();
    else outputFilenameInput.focus();
  }

  await loadVideoDetails(entry);
  if (selectionVersion !== fileSelectionVersion) return;
  if (entry.thumbnailUrl) {
    videoThumbnail.src = entry.thumbnailUrl;
    videoThumbnail.hidden = false;
  }
  selectedFileSizeMb = entry.sizeMb ?? null;
  sourceSizeLabel.textContent = selectedFileSizeMb === null ? "" : `${selectedFileSizeMb.toFixed(2)} MB`;
  isReadingFile = false;
  showSelectedJob(entry);
  showVideoMetadata(entry.metadata);
  if (openTrim && trimRequest === trimOpenRequest && !trimToggle.disabled) {
    toggleTrimEditor();
    if (focus === "trim") trimToggle.focus();
  }
}

function showSelectedJob(entry: QueueEntry) {
  hasCompletedJob = entry.status === "Complete";
  resetProgress(entry.status);
  progressLabel.classList.toggle("is-complete", hasCompletedJob);
  setStatus(entry.message, hasCompletedJob ? "ok" : entry.message ? "err" : "");
  updateEstimatedSize();
}

function removeCompletedVideos() {
  for (let index = videoQueue.length - 1; index >= 0; index--) {
    const entry = videoQueue[index];
    if (entry.status !== "Complete") continue;
    videoQueue.splice(index, 1);
    if (entry.thumbnailUrl) URL.revokeObjectURL(entry.thumbnailUrl);
  }
}

async function addVideos(paths: string[]) {
  if (isCompressing || !paths.length) return;
  try {
    await invoke<void>("check_ffmpeg");
  } catch (error) {
    ffmpegStatus.hidden = false;
    setStatus(String(error), "err", ffmpegStatus);
    return;
  }
  ffmpegStatus.hidden = true;
  if (isCompressing) return;
  const knownPaths = new Set(videoQueue.map(({ path }) => pathKey(path)));
  const newPaths: string[] = [];
  for (const path of paths) {
    const key = pathKey(path);
    if (knownPaths.has(key)) continue;
    knownPaths.add(key);
    newPaths.push(path);
  }
  if (!newPaths.length) return;

  cancelQueueDrag?.();
  saveSelectedVideo();
  removeCompletedVideos();

  queueOrderLocked = false;
  const usedStems = new Set(videoQueue.map((entry) => pathKey(videoFolder(entry.path) + entry.outputStem)));
  for (const path of newPaths) {
    const name = path.split(/[/\\]/).pop() ?? path;
    const defaultStem = `${name.replace(/(?<=.)\.[^.]+$/, "")}_compressed`;
    const folder = videoFolder(path);
    let outputStem = defaultStem;
    for (let suffix = 2; usedStems.has(pathKey(folder + outputStem)); suffix++) {
      outputStem = `${defaultStem}_${suffix}`;
    }
    usedStems.add(pathKey(folder + outputStem));
    videoQueue.push({
      path, name,
      outputStem,
      trim: { startSeconds: 0, endSeconds: null },
      clipFraction: 1,
      status: "Ready",
      message: "",
    });
  }
  if (!videoQueue.some(({ path }) => path === selectedFilePath)) void selectVideo(videoQueue[0]);
  else {
    syncActionButtons();
    renderQueue();
  }
}

function removeVideo(entry: QueueEntry) {
  if (isCompressing) return;
  const index = videoQueue.indexOf(entry);
  if (index === -1) return;
  videoQueue.splice(index, 1);
  if (entry.thumbnailUrl) URL.revokeObjectURL(entry.thumbnailUrl);
  if (entry.path !== selectedFilePath) {
    syncActionButtons();
    renderQueue();
    return;
  }
  if (videoQueue.length) {
    void selectVideo(videoQueue[Math.min(index, videoQueue.length - 1)]);
    return;
  }
  fileSelectionVersion++;
  clearThumbnail();
  clearTrimPreview();
  selectedFilePath = null;
  selectedFileSizeMb = null;
  selectedDurationSeconds = null;
  selectedFrameRate = null;
  isReadingFile = false;
  hasCompletedJob = false;
  outputFilenameInput.value = "";
  outputFilenameInput.removeAttribute("title");
  updateEstimatedSize();
  resetProgress("Idle");
  syncActionButtons();
  renderQueue();
  pickBtn.focus();
}

removeFileBtn.addEventListener("click", () => {
  const entry = videoQueue.find(({ path }) => path === selectedFilePath);
  if (entry) removeVideo(entry);
});

await getCurrentWebview().onDragDropEvent((event) => {
  if (isCompressing) return;
  if (event.payload.type === "enter" || event.payload.type === "over") {
    dropzone.classList.add("is-dragover");
  } else if (event.payload.type === "leave") {
    dropzone.classList.remove("is-dragover");
  } else if (event.payload.type === "drop" && event.payload.paths[0]) {
    dropzone.classList.remove("is-dragover");
    void addVideos(event.payload.paths);
  }
});

pickBtn.addEventListener("click", async () => {
  const selected = await open({
    multiple: true,
    filters: [{ name: "Video", extensions: ["mp4", "mov", "mkv", "avi", "webm"] }],
  });
  if (selected) await addVideos(Array.isArray(selected) ? selected : [selected]);
});

function updateSettings(event?: Event) {
  const outputFormat = outputFormatSelect.value as OutputFormat;
  const formatChanged = outputFormat !== currentOptions.outputFormat;
  const isGif = outputFormat === "gif";
  const isWebm = outputFormat === "webm";
  frameRateControl.hidden = isGif;
  compressionControls.hidden = isGif;
  videoCodecControl.hidden = isWebm;
  legacyControl.hidden = isWebm;
  outputFormatNote.textContent = isGif
    ? "Animated GIF · 12 fps · up to 480 px wide · no audio"
    : isWebm ? "WebM uses VP9 video and Opus audio." : "";
  if (!hasCompletedJob && formatChanged && outputFilenameInput.value.trim()) {
    const stem = outputFilenameStem(outputFilenameInput.value.trim());
    outputFilenameInput.value = `${stem}.${outputFormat}`;
  }

  const isSize = methodSelect.value === "target_size";
  rowTargetSize.hidden = !isSize;
  rowTargetQuality.hidden = isSize;
  crfReadout.textContent = crfInput.value;
  const crf = crfInput.valueAsNumber;
  const quality = crf <= 20 ? "lossless" : crf >= 28 ? "compact" : "balanced";
  crfQuality.dataset.quality = quality;
  crfQuality.textContent = {
    lossless: "Visually Lossless",
    balanced: "Balanced High",
    compact: "Compact Web",
  }[quality];
  if (!isWebm && legacyCheckbox.checked && !codecSelect.value.startsWith("libx264")) {
    codecSelect.value = "libx264";
  }
  codecSelect.disabled = legacyCheckbox.checked || isWebm;
  legacyCheckbox.disabled = isWebm;

  if (event?.target === targetSizeSlider) {
    const step = targetSizeSlider.valueAsNumber;
    const sizeMb = minimumTargetMb * Math.exp(logTargetSizeRange * (step - 1) / (lastTargetSizeStep - 1));
    targetSizeInput.value = step === 0 ? "" : String(Number(sizeMb.toFixed(1)));
  }

  const parsedMb = targetSizeInput.valueAsNumber;
  if (event?.target !== targetSizeSlider) {
    const sliderStep = parsedMb > 0
      ? Math.max(1, Math.round(1 + (lastTargetSizeStep - 1) * Math.log(parsedMb / minimumTargetMb) / logTargetSizeRange))
      : 0;
    targetSizeSlider.value = String(sliderStep);
  }
  targetSizeSlider.setAttribute("aria-valuetext", parsedMb > 0 ? `${parsedMb} MB` : "Auto");
  for (const button of sizePresetButtons) {
    button.setAttribute("aria-pressed", String(parsedMb === Number(button.dataset.targetSize)));
  }
  currentOptions = {
    outputFormat,
    codec: codecSelect.value as CompressionOptions["codec"],
    frameRate: Number(frameRateSelect.value) || null,
    method: isSize ? "target_size" : "target_quality",
    targetSizeMb: parsedMb > 0 ? parsedMb : null,
    crf,
    legacyCompatible: legacyCheckbox.checked,
  };
  updateEstimatedSize();
  syncActionButtons();
  if (formatChanged) renderQueue();
}

settings.addEventListener("input", updateSettings);
trimControls.addEventListener("input", (event) => {
  const duration = selectedDurationSeconds;
  if (duration === null) return;

  const gap = Math.min(0.01, duration);
  if (event.target === trimStartHandle) {
    trimStartSeconds = Math.max(0, Math.min(trimStartHandle.valueAsNumber, (trimEndSeconds ?? duration) - gap));
    previewTrimFrame(trimStartSeconds);
  } else if (event.target === trimEndHandle) {
    const end = Math.min(duration, Math.max(trimEndHandle.valueAsNumber, trimStartSeconds + gap));
    trimEndSeconds = duration - end < 0.000001 ? null : end;
    previewTrimFrame(end);
  }
  syncTrimTimeline();
  updateEstimatedSize();
});

for (const button of sizePresetButtons) {
  button.addEventListener("click", () => {
    targetSizeInput.value = button.dataset.targetSize!;
    updateSettings();
  });
}

document.getElementById("reset-options-btn")?.addEventListener("click", () => {
  outputFormatSelect.value = DEFAULT_OPTIONS.outputFormat;
  codecSelect.value = DEFAULT_OPTIONS.codec;
  frameRateSelect.value = "";
  methodSelect.value = DEFAULT_OPTIONS.method;
  targetSizeInput.value = "";
  crfInput.value = String(DEFAULT_OPTIONS.crf);
  legacyCheckbox.checked = false;
  updateSettings();
});

function getOutputPath(entry: QueueEntry) {
  const stem = entry.outputStem;
  if (
    !stem ||
    /[<>:"/\\|?*]|[. ]$/.test(stem) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(stem) ||
    [...stem].some((character) => character.charCodeAt(0) < 32)
  ) throw new Error("Enter a valid output filename.");

  return videoFolder(entry.path) + stem + "." + currentOptions.outputFormat;
}

compressBtn.addEventListener("click", async () => {
  if (!selectedFilePath || isReadingFile || isCompressing) return;
  if (videoQueue.every((entry) => entry.status === "Complete")) return;

  cancelQueueDrag?.();
  saveSelectedVideo();
  const sourcePaths = new Set(videoQueue.map(({ path }) => pathKey(path)));
  removeCompletedVideos();
  if (!videoQueue.some(({ path }) => path === selectedFilePath)) {
    await selectVideo(videoQueue[0]);
  }
  if (!selectedFilePath || isReadingFile || isCompressing) return;
  const pending = videoQueue.filter((entry) => entry.status !== "Complete");
  if (!pending.length) return;
  for (const entry of pending) sourcePaths.add(pathKey(entry.path));
  const outputPaths = new Set<string>();
  isCompressing = true;
  cancelRequested = false;
  syncActionButtons();
  renderQueue();

  try {
    for (const entry of pending) {
      if (cancelRequested) break;
      let jobStarted = false;
      try {
        const retry = entry.status === "Failed" || entry.status === "Cancelled";
        const outputPath = getOutputPath(entry);
        const outputKey = pathKey(outputPath);
        if (sourcePaths.has(outputKey)) throw new Error("Choose an output name that differs from the source files.");
        if (outputPaths.has(outputKey)) throw new Error("Another video in the batch uses this output filename.");
        outputPaths.add(outputKey);

        activeJob = entry;
        jobStarted = true;
        jobId++;
        entry.status = "Running";
        entry.progress = undefined;
        entry.message = "";
        showQueueStatus(entry);
        if (entry.path === selectedFilePath) {
          outputFilenameInput.value = outputPath.split(/[/\\]/).pop() ?? outputPath;
          resetProgress("Starting...");
        }
        syncActionButtons();

        const usesTargetSize = currentOptions.outputFormat !== "gif" && currentOptions.method === "target_size";
        if (usesTargetSize && currentOptions.targetSizeMb === null && entry.sizeMb === undefined) {
          try {
            entry.sizeMb = (await stat(entry.path)).size / (1024 * 1024);
          } catch {
            entry.sizeMb = null;
          }
        }
        if (cancelRequested) throw new Error("Compression cancelled.");
        queueOrderLocked = true;
        const result = await invoke<CompressionResult>("compress_video", {
          inputPath: entry.path,
          outputPath,
          options: {
            ...currentOptions,
            jobId,
            retry,
            trim: entry.trim,
            targetSizeMb: usesTargetSize
              ? targetSizeMb(entry.clipFraction, entry.sizeMb ?? null)
              : currentOptions.targetSizeMb,
          },
        });
        entry.outputSizeBytes = result.sizeBytes;
        entry.outputFilename = result.outputPath.split(/[/\\]/).pop();
        if (entry.path === selectedFilePath && entry.outputFilename) {
          outputFilenameInput.value = entry.outputFilename;
        }
        entry.status = "Complete";
        entry.message = `Saved: ${result.outputPath}`;
      } catch (err) {
        entry.status = cancelRequested && jobStarted ? "Cancelled" : "Failed";
        entry.message = entry.status === "Cancelled"
          ? "Compression cancelled."
          : err instanceof Error ? err.message : String(err);
      } finally {
        activeJob = null;
        showQueueStatus(entry);
        updateQueueEstimate(entry);
        if (entry.path === selectedFilePath) showSelectedJob(entry);
        syncActionButtons();
      }
    }
  } finally {
    if (cancelRequest) await cancelRequest;
    cancelRequested = false;
    cancelRequest = null;
    isCompressing = false;
    syncActionButtons();
    renderQueue();
  }
});

cancelBtn.addEventListener("click", () => {
  if (!isCompressing || cancelRequested) return;
  cancelRequested = true;
  syncActionButtons();
  cancelRequest = invoke<void>("cancel_compression").catch((error) => {
    setStatus(String(error), "err");
  });
});

updateSettings();
syncActionButtons();

const appVersionLabel = document.getElementById("app-version")!;
void getVersion().then((version) => {
  appVersionLabel.textContent = `v${version}`;
  appVersionLabel.hidden = false;
}).catch(() => {
  // The Tauri app version is unavailable in a standalone browser preview.
});
