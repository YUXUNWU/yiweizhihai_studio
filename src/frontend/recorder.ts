/**
 * 录制工作站（纯浏览器、零 CF 消耗）：
 * getDisplayMedia 捕获「此标签页」→ 麦克风轨直录（无麦克风时回退标签页音频）→ MediaRecorder(MP4/H.264，不支持时回退 WebM)
 * → showDirectoryPicker 记住素材库目录 → start(timeslice) 边录边写本地磁盘。
 * 摄像头浮层是网页 DOM 元素，会随「此标签页」一起被录进画面。
 */
export interface Mark { at: number; chapterId: string; title: string }

const $ = (sel: string) => document.querySelector(sel) as HTMLElement | null;

export class StudioRecorder {
  private camStream: MediaStream | null = null;
  private micStream: MediaStream | null = null;
  private displayStream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private writable: FileSystemWritableFileStream | null = null;
  private fileHandle: FileSystemFileHandle | null = null;
  private dirHandle: FileSystemDirectoryHandle | null = null;
  private chunks: Blob[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private marks: Mark[] = [];
  private t0 = 0;
  private timer: number | null = null;
  private recording = false;
  private mime = "";
  private root: HTMLElement;
  private slug: string;

  constructor(root: HTMLElement, slug: string) { this.root = root; this.slug = slug; }
  private get ext() { return this.mime.includes("mp4") ? "mp4" : "webm"; }

  async init() {
    const bubble = document.createElement("div");
    bubble.className = "cam-bubble";
    bubble.innerHTML = `<video muted playsinline autoplay></video><span class="cam-tag">实时镜头</span>
      <div class="cam-tools"><button type="button" data-cam-mirror>镜像</button><button type="button" data-cam-hide>隐藏</button></div>`;
    this.root.appendChild(bubble);
    const bar = document.createElement("div");
    bar.className = "rec-bar";
    bar.innerHTML = `<span class="dot" hidden></span><span class="timer">00:00</span>
      <button type="button" data-cam-on>开启摄像头</button>
      <button type="button" data-cam-toggle>隐藏镜头</button>
      <button type="button" data-pick-dir>选择保存目录</button>
      <button type="button" data-rec-start class="hot">开始录制</button>
      <button type="button" data-rec-stop hidden>停止录制</button>
      <span data-save-state>未选择目录</span>`;
    this.root.appendChild(bar);
    const tip = document.createElement("div");
    tip.className = "rec-tip";
    tip.textContent = "录制提示：先在「选择保存目录」里指定本地素材库（建议 Chrome / Edge）；点「开始录制」后在浏览器原生选择器中选『此标签页』，右下角摄像头浮层与全部操作会一起录进去。";
    this.root.appendChild(tip);

    const camToggle = bar.querySelector("[data-cam-toggle]") as HTMLElement;
    const showBubble = (v: boolean) => {
      bubble.hidden = !v;
      camToggle.textContent = v ? "隐藏镜头" : "显示镜头";
    };
    (bubble.querySelector("[data-cam-mirror]") as HTMLElement).onclick = () => bubble.classList.toggle("mirror-off");
    (bubble.querySelector("[data-cam-hide]") as HTMLElement).onclick = () => showBubble(false);
    camToggle.onclick = () => showBubble(bubble.hidden);
    (bar.querySelector("[data-cam-on]") as HTMLElement).onclick = () => { showBubble(true); void this.enableCam(bubble); };
    (bar.querySelector("[data-pick-dir]") as HTMLElement).onclick = () => this.pickDirectory();
    (bar.querySelector("[data-rec-start]") as HTMLElement).onclick = () => this.start();
    (bar.querySelector("[data-rec-stop]") as HTMLElement).onclick = () => this.stop();

    // 章节打点由主题页的「打点」按钮派发
    document.addEventListener("studio:mark", (e) => {
      const d = (e as CustomEvent<Mark>).detail;
      if (this.recording) this.marks.push({ ...d, at: performance.now() - this.t0 });
    });
    await this.restoreDir();
  }

  private setState(text: string) { const el = this.root.querySelector("[data-save-state]"); if (el) el.textContent = text; }
  private btn(sel: string) { return this.root.querySelector(sel) as HTMLButtonElement | null; }

  /** 摄像头权限必须由浏览器授权，不能静默开启；仅 HTTPS / localhost 可用 */
  private async enableCam(bubble: HTMLElement) {
    if (this.camStream?.getVideoTracks().some(t => t.readyState === "live")) {
      this.setState("摄像头已开启");
      return;
    }
    try {
      this.camStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
      (bubble.querySelector("video") as HTMLVideoElement).srcObject = this.camStream;
      this.setState("摄像头已开启");
    } catch (e) { this.setState(`摄像头未授权：${String(e).slice(0, 60)}`); }
  }

  // ---- 目录句柄持久化（IndexedDB）----
  private db(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open("knowledge-studio", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("handles");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  private async saveHandle(h: FileSystemDirectoryHandle) {
    const db = await this.db();
    await new Promise<void>((res, rej) => {
      const tx = db.transaction("handles", "readwrite");
      tx.objectStore("handles").put(h, "dir");
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
  }
  private async restoreDir() {
    try {
      const db = await this.db();
      const h = await new Promise<FileSystemDirectoryHandle | undefined>((res) => {
        const q = db.transaction("handles").objectStore("handles").get("dir");
        q.onsuccess = () => res(q.result); q.onerror = () => res(undefined);
      });
      if (!h) return;
      const state = h.queryPermission ? await h.queryPermission({ mode: "readwrite" }) : "prompt";
      if (state === "granted") { this.dirHandle = h; this.setState(`已恢复目录：${h.name}`); }
      else this.setState("素材库目录需重新授权（点「选择保存目录」）");
    } catch { /* 忽略：目录句柄为可选增强 */ }
  }

  private async pickDirectory() {
    if (!window.showDirectoryPicker) {
      // Firefox / Safari 降级：录制结束时走 <a download>
      this.setState("当前浏览器不支持自选目录，成片将走默认下载");
      return;
    }
    try {
      const h = await window.showDirectoryPicker({ mode: "readwrite" });
      this.dirHandle = h; await this.saveHandle(h);
      this.setState(`已选择目录：${h.name}`);
    } catch (e) {
      if ((e as Error).name !== "AbortError") this.setState(`目录选择失败：${String(e).slice(0, 60)}`);
    }
  }

  private async openWritable(): Promise<boolean> {
    const name = `${this.slug}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${this.ext}`;
    if (this.dirHandle) {
      // 从 IndexedDB 取回的句柄权限可能回到 prompt，需在本次点击里重新申请
      const state = this.dirHandle.queryPermission ? await this.dirHandle.queryPermission({ mode: "readwrite" }) : "prompt";
      if (state !== "granted" && this.dirHandle.requestPermission) {
        const ok = await this.dirHandle.requestPermission({ mode: "readwrite" });
        if (ok !== "granted") { this.setState("目录权限被拒绝"); return false; }
      }
      this.fileHandle = await this.dirHandle.getFileHandle(name, { create: true });
    } else if (window.showSaveFilePicker) {
      this.fileHandle = await window.showSaveFilePicker({
        suggestedName: name,
        types: this.ext === "mp4"
          ? [{ description: "MP4 视频", accept: { "video/mp4": [".mp4"] } }]
          : [{ description: "WebM 视频", accept: { "video/webm": [".webm"] } }]
      });
    } else return true; // 降级：内存 Blob + <a download>
    try {
      this.writable = await this.fileHandle.createWritable();
      return true;
    } catch (e) { this.setState(`创建写入流失败：${String(e).slice(0, 60)}`); return false; }
  }

  private static pickMime(): string {
    for (const m of [
      "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
      "video/mp4;codecs=avc1.42E01E",
      "video/mp4;codecs=avc1",
      "video/mp4"
    ]) {
      if (MediaRecorder.isTypeSupported(m)) return m;
    }
    // 浏览器不支持 MP4 录制时保留可用降级，避免整个录制功能失效
    for (const m of ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]) {
      if (MediaRecorder.isTypeSupported(m)) return m;
    }
    return "";
  }

  async start() {
    if (this.recording) return;
    try {
      this.mime = StudioRecorder.pickMime();
      if (!(await this.openWritable())) return;
      // 必须来自瞬时用户激活，且每次都会弹浏览器原生选择器由用户选『此标签页』
      this.displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "browser" }, audio: true,
        preferCurrentTab: true, selfBrowserSurface: "include", systemAudio: "include"
      } as DisplayMediaStreamOptions);
      this.micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });

      // 麦克风轨直录，不再经过 Web Audio：
      // MediaStreamAudioDestinationNode 在没有实际音频帧时会让 MP4 封装时间轴崩坏
      // （成片时长骤减、画面大量延迟/花屏），直接给真实音轨最稳。
      const micTracks = this.micStream.getAudioTracks();
      const audioTracks = micTracks.length ? micTracks : this.displayStream.getAudioTracks();
      const combined = new MediaStream([...this.displayStream.getVideoTracks(), ...audioTracks]);

      this.recorder = new MediaRecorder(combined, this.mime ? { mimeType: this.mime } : undefined);
      this.chunks = []; this.marks = []; this.t0 = performance.now();
      this.recording = true;
      document.body.dataset.recording = "1";
      (this.root.querySelector(".dot") as HTMLElement).hidden = false;
      this.btn("[data-rec-start]")!.hidden = true;
      this.btn("[data-rec-stop]")!.hidden = false;
      this.setState(this.writable ? "边录边落盘中…" : "录制中（内存，停止后下载）");

      this.recorder.ondataavailable = (e) => {
        if (!e.data || e.data.size === 0) return;
        if (this.writable) {
          // 顺序写：Promise 链保证录制分片按时间顺序追加
          const w = this.writable;
          this.writeChain = this.writeChain.then(() => w.write(e.data));
        } else this.chunks.push(e.data);
      };
      this.recorder.onerror = () => this.setState("编码出错，已保留已写入部分");
      this.recorder.onstop = () => void this.flush();
      this.recorder.start(1000);

      // 浏览器原生「停止共享」也要同步收尾
      this.displayStream.getVideoTracks()[0].addEventListener("ended", () => this.stop());
      this.timer = window.setInterval(() => {
        const s = Math.floor((performance.now() - this.t0) / 1000);
        const el = this.root.querySelector(".timer");
        if (el) el.textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
      }, 500);
    } catch (e) {
      this.setState(`录制启动失败：${String(e).slice(0, 90)}`);
      await this.cleanup();
    }
  }

  stop() {
    if (!this.recording) return;
    this.recording = false;
    try { this.recorder?.stop(); } catch { /* ignore */ }
  }

  private async flush() {
    if (this.timer) window.clearInterval(this.timer);
    await this.writeChain.catch(() => undefined);
    try { if (this.writable) await this.writable.close(); } catch { /* ignore */ }
    if (!this.writable && this.chunks.length) {
      const url = URL.createObjectURL(new Blob(this.chunks, { type: this.mime || "video/mp4" }));
      const a = document.createElement("a");
      a.href = url; a.download = `${this.slug}-${Date.now()}.${this.ext}`;
      a.click(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
    await this.exportMarks();
    document.body.dataset.recording = "0";
    (this.root.querySelector(".dot") as HTMLElement).hidden = true;
    this.btn("[data-rec-start]")!.hidden = false;
    this.btn("[data-rec-stop]")!.hidden = true;
    this.setState(`已保存到本地（${this.marks.length} 个章节打点）`);
    await this.cleanup();
  }

  private async exportMarks() {
    if (!this.marks.length) return;
    const srt = this.marks.map((m, i) => {
      const fmt = (ms: number) => {
        const h = Math.floor(ms / 3.6e6), mi = Math.floor(ms / 6e4) % 60, s = Math.floor(ms / 1000) % 60, x = Math.floor(ms % 1000);
        return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(x).padStart(3, "0")}`;
      };
      const next = this.marks[i + 1]?.at ?? m.at + 5000;
      return `${i + 1}\n${fmt(m.at)} --> ${fmt(next)}\n${m.title}\n`;
    }).join("\n");
    const base = this.fileHandle?.name.replace(/\.(mp4|webm)$/, "") ?? `${this.slug}-${Date.now()}`;
    const writeText = async (name: string, text: string) => {
      if (!this.dirHandle) return;
      try { const h = await this.dirHandle.getFileHandle(name, { create: true }); const w = await h.createWritable(); await w.write(text); await w.close(); } catch { /* ignore */ }
    };
    await writeText(`${base}-章节.json`, JSON.stringify({ slug: this.slug, marks: this.marks }, null, 2));
    await writeText(`${base}-章节.srt`, srt);
  }

  private async cleanup() {
    for (const s of [this.displayStream, this.micStream]) s?.getTracks().forEach(t => t.stop());
    this.displayStream = this.micStream = null;
    this.recorder = null; this.writable = null; this.fileHandle = null;
    this.writeChain = Promise.resolve();
    document.body.dataset.recording = "0";
  }

  get isRecording() { return this.recording; }
  get markCount() { return this.marks.length; }
}

export function initRecorder(slug: string): StudioRecorder {
  const root = document.getElementById("rec-root") ?? (() => { const d = document.createElement("div"); d.id = "rec-root"; document.body.appendChild(d); return d; })();
  const r = new StudioRecorder(root, slug);
  void r.init();
  const toggle = document.getElementById("rec-toggle");
  if (toggle) toggle.onclick = () => (r.isRecording ? r.stop() : r.start());
  return r;
}
