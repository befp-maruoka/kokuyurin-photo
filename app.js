/* 国有林 現場写真送信（試作 v6）
 * 流れ①（おすすめ）：現場を選ぶ → 足りない項目のボタンを押す → 写真を選ぶ → 送る
 *   … ボタン1つで作業と区分の両方が決まるため、区分が空欄にならない。
 *   v6：項目が多い現場（13項目以上）は「作業 → 区分」の2段階にする。
 *       作業のボタンに「残り○」を出し、直前に送った作業を一番上に開いたままにする。
 * 流れ②（v4までの流れ）：写真をまとめて選ぶ →（任意で作業を付ける）→ 送る
 * どちらも、まず端末内(IndexedDB)に保存 → 1枚ずつ送信 → 成功したら端末から消す。
 * 電波がない・送信失敗のときは端末に残り、通信復帰・画面表示・定期タイマーで自動再送する。
 * 送信ボタンを押した時点で、端末の中だけで過不足を計算し直す（電波なしでも表示が変わる）。
 */
(function () {
  "use strict";
  const CFG = window.APP_CONFIG;
  const LS_KEY = "kokuyurin.key";
  const LS_USER = "kokuyurin.user";
  const LS_SITES = "kokuyurin.sites";
  const LS_SITE = "kokuyurin.lastSite";
  const LS_MODE = "kokuyurin.mode";        // 最後に使っていた画面
  const LS_RESULT = "kokuyurin.result.";   // 事務所が共有した結果
  const LS_REQ = "kokuyurin.req.";         // 現場ごとの必要写真
  const LS_PROG = "kokuyurin.prog.";       // サーバーから最後に受け取った集計
  const LS_DECL = "kokuyurin.decl.";       // まだサーバーの集計に入っていない、自分の申告
  const LS_LASTWORK = "kokuyurin.lastwork."; // 直前に送った作業（一番上に出す）
  const OTHER = "その他（必要写真にない作業）";
  const ONE_STEP_MAX = 12;                 // この項目数までは、区分のボタンを最初から全部並べる
  const SEQ = ["作業前", "作業中", "作業完了"];

  const $ = (id) => document.getElementById(id);
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} },
  };
  const jget = (k, d) => { try { const v = JSON.parse(ls.get(k)); return v == null ? d : v; } catch (e) { return d; } };
  const jset = (k, v) => ls.set(k, JSON.stringify(v));

  // ---------- IndexedDB ----------
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open("kokuyurin-photo", 1);
      req.onupgradeneeded = () => {
        const s = req.result.createObjectStore("queue", { keyPath: "id" });
        s.createIndex("sha256", "sha256", { unique: false });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction("queue", mode);
      const store = t.objectStore("queue");
      let out;
      Promise.resolve(fn(store)).then((v) => { out = v; });
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }
  const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const qAll = () => tx("readonly", (s) => reqP(s.getAll()));
  const qPut = (item) => tx("readwrite", (s) => { s.put(item); });
  const qDel = (id) => tx("readwrite", (s) => { s.delete(id); });
  const qHasSha = (sha) => tx("readonly", (s) => reqP(s.index("sha256").count(sha)));

  // ---------- 小物 ----------
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function batchId() {
    const d = new Date(); const p = (n) => String(n).padStart(2, "0");
    return "B" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  async function sha256(blob) {
    const buf = await blob.arrayBuffer();
    const h = await crypto.subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(",") + 1)); };
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  function mimeOf(file) {
    if (file.type) return file.type;
    const n = file.name.toLowerCase();
    if (n.endsWith(".heic")) return "image/heic";
    if (n.endsWith(".heif")) return "image/heif";
    if (n.endsWith(".png")) return "image/png";
    return "image/jpeg";
  }
  function isImage(file) {
    return /^image\//.test(file.type) || /\.(jpe?g|png|heic|heif)$/i.test(file.name);
  }
  function mb(n) { return (n / 1024 / 1024).toFixed(1) + "MB"; }
  function show(el, cls, text) { el.innerHTML = text ? '<div class="msg ' + cls + '">' + text + "</div>" : ""; }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  const hhmm = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, "0"); return (d.getMonth() + 1) + "/" + d.getDate() + " " + p(d.getHours()) + ":" + p(d.getMinutes()); };

  // ---------- 撮影日時（EXIF）を端末で読む ----------
  // JPEG の中の記録から DateTimeOriginal を優先して読む。無ければ DateTime。
  // どちらも読めないとき（HEICなど）は、ファイルの最終更新日時を使う。
  function exifText(dv, p, n) { let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint8(p + i)); return s; }
  function exifTime(s) {
    const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(s || ""));
    if (!m || m[1] === "0000") return 0;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(); // 現地（日本）時刻として読む
  }
  function readTiff(dv, base, end) {
    if (base + 8 > end) return 0;
    const bo = exifText(dv, base, 2);
    if (bo !== "II" && bo !== "MM") return 0;
    const le = bo === "II";
    const u16 = (p) => dv.getUint16(p, le), u32 = (p) => dv.getUint32(p, le);
    if (u16(base + 2) !== 42) return 0;
    const scan = (ifd, want) => {
      const out = {};
      if (ifd + 2 > end) return out;
      const n = u16(ifd);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > end) break;
        const tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
        if (want.indexOf(tag) < 0) continue;
        if (tag === 0x8769) { out[tag] = base + u32(e + 8); continue; } // Exif情報の位置
        if (type !== 2 || cnt < 1 || cnt > 64) continue;               // 文字（ASCII）だけ読む
        const vp = cnt > 4 ? base + u32(e + 8) : e + 8;
        if (vp + cnt > end) continue;
        out[tag] = exifText(dv, vp, cnt).replace(/\0[\s\S]*$/, "");
      }
      return out;
    };
    const a = scan(base + u32(base + 4), [0x8769, 0x0132]);
    if (a[0x8769]) {
      const t = exifTime(scan(a[0x8769], [0x9003])[0x9003]);
      if (t) return t;
    }
    return exifTime(a[0x0132]);
  }
  function parseExifDate(buf) {
    const dv = new DataView(buf);
    if (dv.byteLength < 4 || dv.getUint16(0) !== 0xffd8) return 0; // JPEGではない
    let off = 2;
    while (off + 4 <= dv.byteLength) {
      if (dv.getUint8(off) !== 0xff) break;
      const marker = dv.getUint8(off + 1);
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { off += 2; continue; }
      if (marker === 0xda) break; // ここから画像データ
      const len = dv.getUint16(off + 2);
      if (len < 2) break;
      if (marker === 0xe1 && off + 10 <= dv.byteLength && exifText(dv, off + 4, 4) === "Exif") {
        return readTiff(dv, off + 10, Math.min(dv.byteLength, off + 2 + len));
      }
      off += 2 + len;
    }
    return 0;
  }
  async function shotAtOf(file) {
    try {
      const head = await file.slice(0, 256 * 1024).arrayBuffer();
      const t = parseExifDate(head);
      if (t) return { at: t, from: "exif" };
    } catch (e) {}
    return { at: file.lastModified || Date.now(), from: "file" };
  }

  // 一覧用の小さい画像を作る。作れない形式（HEICなど）は空にしてファイル名を出す
  async function makeThumb(file) {
    try {
      const bmp = await createImageBitmap(file);
      const w = 240, h = Math.max(1, Math.round(bmp.height * w / bmp.width));
      const c = document.createElement("canvas"); c.width = w; c.height = h;
      c.getContext("2d").drawImage(bmp, 0, 0, w, h);
      if (bmp.close) bmp.close();
      return c.toDataURL("image/jpeg", 0.7);
    } catch (e) { return ""; }
  }

  // 選ばれたファイルを確かめる（枚数・大きさ・種類）。はじいた理由も返す
  function checkFiles(files) {
    const msgs = [];
    let ok = files.filter(isImage);
    if (ok.length < files.length) msgs.push((files.length - ok.length) + "件は写真ではないため除きました");
    const big = ok.filter((f) => f.size > CFG.MAX_BYTES);
    if (big.length) { ok = ok.filter((f) => f.size <= CFG.MAX_BYTES); msgs.push(big.length + "枚は" + mb(CFG.MAX_BYTES) + "を超えるため除きました"); }
    if (ok.length > CFG.MAX_FILES) { msgs.push("最大" + CFG.MAX_FILES + "枚までです。先頭の" + CFG.MAX_FILES + "枚を使います"); ok = ok.slice(0, CFG.MAX_FILES); }
    return { ok: ok, msgs: msgs };
  }

  // ---------- 通信 ----------
  // Apps Script はプリフライト不要な text/plain で送る（CORSで弾かれないため）
  // 電波が弱く応答が返らないときは時間切れで打ち切り、写真は端末に残す
  async function api(payload, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs || 20000);
    try {
      const res = await fetch(CFG.API_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload),
        redirect: "follow",
        cache: "no-store",
        signal: ctl.signal,
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- 送信キー・現場一覧・必要写真 ----------
  async function loadSites() {
    const key = ls.get(LS_KEY);
    if (!key) return;
    try {
      const r = await api({ action: "sites", key });
      if (r.ok) {
        ls.set(LS_USER, r.user || "");
        const sites = (r.sites || []).map((s) => {
          if (s.required) jset(LS_REQ + s.id, s.required); // 必要写真を端末内に保存（電波がなくても使う）
          return { id: s.id, name: s.name, detail: s.detail };
        });
        jset(LS_SITES, sites);
        renderSites();
        renderWorkOptions();
        renderAll();
      } else if (r.error === "unauthorized") {
        needKey("送信キーが無効になっています。事務所に確認してください。");
      }
    } catch (e) {
      // 電波がない：前回保存した現場一覧を使う
      renderSites();
    }
  }
  function renderSites() {
    const sites = jget(LS_SITES, []);
    const sel = $("site-select");
    const last = ls.get(LS_SITE);
    sel.innerHTML = '<option value="">現場を選んでください</option>' +
      sites.map((s) => '<option value="' + s.id + '"' + (s.id === last ? " selected" : "") + ">" +
        escapeHtml(s.name) + (s.detail ? "（" + escapeHtml(s.detail) + "）" : "") + "</option>").join("");
    $("user-pill").textContent = ls.get(LS_USER) ? ls.get(LS_USER) + " さん" : "未設定";
    updateSiteNote();
    updateSendBtn();
  }
  // 選んでいる現場の補足を、ドロップダウンの下に全文で出す（長くても省略しない）
  function updateSiteNote() {
    const sites = jget(LS_SITES, []);
    if (!sites.length) { $("site-note").textContent = "現場一覧を取得できていません。電波のある場所で一度開いてください。"; return; }
    const s = sites.filter((x) => x.id === currentSite())[0];
    $("site-note").textContent = s && s.detail ? s.detail : "";
  }
  function needKey(msg) {
    $("key-card").classList.remove("hidden");
    $("send-card").classList.add("hidden");
    show($("key-msg"), "err", msg || "");
  }
  function currentSite() { return $("site-select").value || ls.get(LS_SITE) || ""; }
  function requiredOf(site) { return jget(LS_REQ + site, []); }
  // その作業の区分の並び（必要写真に書かれている順）
  function kubunList(site, work) {
    const out = [];
    requiredOf(site).forEach((r) => { if (r.work === work && out.indexOf(r.kubun) < 0) out.push(r.kubun); });
    return out;
  }
  function workList(site) {
    const out = [];
    requiredOf(site).forEach((r) => { if (out.indexOf(r.work) < 0) out.push(r.work); });
    return out;
  }

  // ---------- 事務所からの過不足結果（共有されたもの） ----------
  async function loadResult() {
    const key = ls.get(LS_KEY), site = currentSite();
    if (!key || !site) { renderResult(null); return; }
    try {
      const r = await api({ action: "status", key, siteId: site });
      if (r.ok) jset(LS_RESULT + site, r.shared || null);
    } catch (e) { /* 電波なし：前回受け取った結果を表示 */ }
    renderResult(jget(LS_RESULT + site, null));
  }
  function renderResult(shared) {
    const card = $("result-card");
    if (!shared || !shared.summary) { card.classList.add("hidden"); return; }
    card.classList.remove("hidden");
    const s = shared.summary, d = new Date(shared.sharedAt), p2 = (n) => String(n).padStart(2, "0");
    $("result-pills").innerHTML = '<span class="pill ok">完了 ' + s.done + '</span><span class="pill off">要確認 ' + s.check + '</span><span class="pill err">不足 ' + s.short + "</span>";
    $("result-note").textContent = (d.getMonth() + 1) + "/" + d.getDate() + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + " 時点（必要 " + s.total + "項目）" + (navigator.onLine ? "" : "・電波がないため前回の結果です");
    const need = s.items.filter((i) => i.status !== "完了");
    const byWork = [];
    need.forEach((i) => { let w = byWork.find((x) => x.work === i.work); if (!w) { w = { work: i.work, ng: [], ck: [] }; byWork.push(w); } (i.status === "不足" ? w.ng : w.ck).push(i.kubun); });
    $("result-list").innerHTML = need.length
      ? '<ul class="rl">' + byWork.map((w) =>
          "<li><span><b>" + escapeHtml(w.work) + "</b><br>" +
          (w.ng.length ? '<span class="ng">追加撮影：' + w.ng.map(escapeHtml).join("・") + "</span>" : "") +
          (w.ng.length && w.ck.length ? "<br>" : "") +
          (w.ck.length ? '<span class="ck">事務所で確認中：' + w.ck.map(escapeHtml).join("・") + "</span>" : "") + "</span></li>").join("") + "</ul>"
      : '<div class="msg ok">必要な写真はすべてそろっています。</div>';
  }

  // ---------- 自分の申告（まだサーバーの集計に入っていない分） ----------
  function declGet(site) { return jget(LS_DECL + site, []); }
  function declAdd(site, e) {
    const l = declGet(site);
    const i = l.findIndex((x) => x.sha === e.sha);
    if (i >= 0) l[i] = e; else l.push(e);
    jset(LS_DECL + site, l);
  }
  function declSent(site, sha) {
    const l = declGet(site);
    const i = l.findIndex((x) => x.sha === sha);
    if (i >= 0) { l[i].sent = true; jset(LS_DECL + site, l); }
  }
  // サーバーの集計を受け取り直した時点で、送信済みの申告はサーバー側に入っているので消す
  function declPrune(site) { jset(LS_DECL + site, declGet(site).filter((x) => !x.sent)); }

  // ---------- その場の過不足 ----------
  async function refreshProgress() {
    const key = ls.get(LS_KEY), site = currentSite();
    if (!key || !site) { renderAll(); return; }
    try {
      const r = await api({ action: "progress", key, siteId: site });
      if (r.ok) { jset(LS_PROG + site, { at: r.at, items: r.items || [], unclassified: r.unclassified || 0 }); declPrune(site); }
    } catch (e) { /* 電波なし：前回受け取った集計のまま */ }
    renderAll();
  }
  // 「サーバーから最後に受け取った集計」＋「まだ送っていない（または集計に入っていない）自分の申告」
  // 現場の表示は2つだけ：✔撮影済み ／ ✖未撮影。事務所が確認済みにした項目には小さい印を付ける。
  function computeProgress(site) {
    const req = requiredOf(site);
    if (!req.length) return null;
    const base = jget(LS_PROG + site, null);
    const decl = declGet(site);
    const items = req.map((it) => {
      const b = (base && base.items || []).filter((i) => i.work === it.work && i.kubun === it.kubun)[0] || { confirmed: 0, pending: 0 };
      const mine = decl.filter((d) => d.work === it.work && d.kubun === it.kubun).length;
      const confirmed = b.confirmed || 0;
      const waiting = (b.pending || 0) + mine;
      const need = it.need > 0 ? it.need : 1;
      return {
        work: it.work, kubun: it.kubun, need: need, confirmed: confirmed, waiting: waiting,
        taken: confirmed + waiting >= need,            // ✔ 撮影済み（現場申告・候補・事務確認済みをすべて含む）
        remain: Math.max(0, need - (confirmed + waiting)), // あと何枚必要か（必要枚数が2以上のとき使う）
        officeOk: confirmed >= need                    // 事務所が確認済みにした（小さい印）
      };
    });
    // 過不足に数えていない写真（区分が未選択、または作業なしで送ったもの）
    const mineUnc = decl.filter((d) => !d.work || (d.work !== OTHER && !d.kubun)).length;
    const unc = ((base && base.unclassified) || 0) + mineUnc;
    return { at: base ? base.at : null, items: items, unclassified: unc };
  }
  function renderProgress() {
    const site = currentSite();
    const p = site ? computeProgress(site) : null;
    const card = $("progress-card");
    if (!p) { card.classList.add("hidden"); return; }
    card.classList.remove("hidden");
    const done = p.items.filter((i) => i.taken).length;
    const rest = p.items.length - done;
    $("prog-rest").textContent = rest;
    $("prog-done").textContent = done;
    $("prog-total").textContent = p.items.length;
    $("prog-pills").innerHTML = '<span class="pill ok">✔ 撮影済み ' + done + '</span><span class="pill err">✖ 未撮影 ' + rest + "</span>";
    $("prog-pills").classList.remove("hidden");
    const unc = $("prog-unc");
    if (p.unclassified > 0) {
      unc.textContent = "過不足に数えていない写真：" + p.unclassified + "枚（事務所で確認後に反映）";
      unc.classList.remove("hidden");
    } else unc.classList.add("hidden");
    $("prog-note").textContent = p.at
      ? "事務所に届いている分（" + hhmm(new Date(p.at).getTime()) + " 時点）に、この端末からまだ送れていない分を足しています。"
      : "事務所の集計をまだ受け取っていません。この端末で送った分だけ数えています。";
  }

  // ---------- 足りないものから撮る ----------
  let shortTarget = null;   // {work, kubun}
  let shortFiles = [];      // [{file,name,size,shotAt}]
  let openWork = "";        // 2段階のとき、いま開いている作業

  // 項目（区分）のボタン1つ分
  function itemHtml(i, cls) {
    const right = i.taken ? "撮影済み" : (i.need > 1 ? "残り" + i.remain + "枚" : "未撮影");
    return '<button class="ib ' + cls + '" data-w="' + escapeHtml(i.work) + '" data-k="' + escapeHtml(i.kubun) + '">' +
      '<span class="mk">' + (i.taken ? "✔" : "✖") + '</span><span class="nm">' + escapeHtml(i.kubun) +
      (i.officeOk ? '<span class="ofc">事務確認済み</span>' : "") + "</span>" +
      '<span class="st">' + right + "</span></button>";
  }
  // 作業のボタン1つ分（2段階のとき）。押すと、その作業の区分が開く
  function workHtml(w, open) {
    return '<button class="wb' + (w.rest ? "" : " done") + (open ? " open" : "") + '" data-wk="' + escapeHtml(w.work) + '">' +
      '<span class="mk">' + (w.rest ? "✖" : "✔") + '</span><span class="nm">' + escapeHtml(w.work) + "</span>" +
      '<span class="st">' + (w.rest ? "残り " + w.rest : "撮影済み") + "</span>" +
      '<span class="ar">' + (open ? "▲" : "▼") + "</span></button>" +
      (open ? '<div class="kwrap">' + w.items.map((i) => itemHtml(i, i.taken ? "done" : "ng")).join("") + "</div>" : "");
  }
  const ALL_DONE = '<div class="msg ok" style="font-size:18px;font-weight:700">必要な写真はすべて撮影済みです。</div>';

  function renderShort() {
    const site = currentSite();
    const p = site ? computeProgress(site) : null;
    const list = $("short-list"), doneWrap = $("done-wrap");
    if (!p) {
      $("short-note").textContent = "";
      list.innerHTML = '<p class="note" style="margin-top:12px">この現場の必要写真が登録されていません。「まとめて送る」からお送りください。</p>';
      doneWrap.classList.add("hidden");
      $("short-send").innerHTML = "";
      return;
    }
    // 作業ごとにまとめる（台帳に書かれている順のまま）
    const works = [];
    p.items.forEach((i) => { let w = works.find((x) => x.work === i.work); if (!w) { w = { work: i.work, items: [] }; works.push(w); } w.items.push(i); });
    works.forEach((w) => { w.rest = w.items.filter((i) => !i.taken).length; });
    const ng = works.filter((w) => w.rest > 0), ok = works.filter((w) => !w.rest);
    // 直前にこの端末から送った作業を、一番上に出す（続けて同じ作業を撮りやすくするため）
    const li = ng.findIndex((w) => w.work === ls.get(LS_LASTWORK + site));
    if (li > 0) ng.unshift(ng.splice(li, 1)[0]);

    if (p.items.length > ONE_STEP_MAX) {
      // 2段階：作業のボタン → 押すと、その作業の区分のボタンが開く
      $("short-note").textContent = "作業を押すと、その作業の区分が開きます。区分を押して写真を選ぶと、作業と区分が自動で付きます。";
      list.innerHTML = ng.length ? ng.map((w) => workHtml(w, w.work === openWork)).join("") : ALL_DONE;
      if (ok.length) {
        doneWrap.classList.remove("hidden");
        $("done-sum").textContent = "撮影済みの作業 " + ok.length + " 件（追加で撮るときはこちら）";
        $("done-list").innerHTML = ok.map((w) => workHtml(w, w.work === openWork)).join("");
      } else doneWrap.classList.add("hidden");
    } else {
      // 1段：区分のボタンを最初から全部並べる（項目が少ない現場）
      $("short-note").textContent = "撮りたい項目を押してから写真を選ぶと、作業と区分が自動で付きます。";
      const grp = (ws, cls) => ws.map((w) => {
        const items = w.items.filter((i) => (cls === "ng" ? !i.taken : i.taken));
        return items.length ? '<div class="wgrp"><h3>' + escapeHtml(w.work) + "</h3>" + items.map((i) => itemHtml(i, cls)).join("") + "</div>" : "";
      }).join("");
      const ngHtml = grp(ng.concat(ok), "ng");
      list.innerHTML = ngHtml || ALL_DONE;
      const okHtml = grp(works, "done");
      if (okHtml) {
        doneWrap.classList.remove("hidden");
        $("done-sum").textContent = "撮影済みの項目 " + p.items.filter((i) => i.taken).length + " 件（追加で撮るときはこちら）";
        $("done-list").innerHTML = okHtml;
      } else doneWrap.classList.add("hidden");
    }
    $("short-block").querySelectorAll(".wb").forEach((el) => {
      el.onclick = () => { openWork = (openWork === el.dataset.wk ? "" : el.dataset.wk); shortTarget = null; shortFiles = []; renderShort(); };
    });
    $("short-block").querySelectorAll(".ib").forEach((el) => { el.onclick = () => pickFor(el.dataset.w, el.dataset.k); });
    renderShortSend();
  }
  function pickFor(work, kubun) {
    shortTarget = { work: work, kubun: kubun };
    shortFiles = [];
    renderShortSend();
    const inp = $("short-file");
    inp.value = "";
    inp.click();
  }
  function renderShortSend() {
    const box = $("short-send");
    if (!shortTarget || !shortFiles.length) { box.innerHTML = ""; return; }
    const n = shortFiles.length;
    box.innerHTML = '<div class="sendbar"><p>「' + escapeHtml(shortTarget.work) + "／" + escapeHtml(shortTarget.kubun) + "」として " + n + "枚 を送ります</p>" +
      '<button class="btn" id="short-go">この' + n + '枚を送る</button>' +
      '<button class="btn sub" id="short-cancel" style="margin-top:8px">やめる</button><div id="short-msg"></div></div>';
    $("short-go").onclick = sendShort;
    $("short-cancel").onclick = () => { shortTarget = null; shortFiles = []; renderShortSend(); };
  }
  async function onShortPick(e) {
    const files = Array.from(e.target.files || []);
    if (!shortTarget || !files.length) return;
    const c = checkFiles(files);
    const list = [];
    for (const f of c.ok) {
      const s = await shotAtOf(f);
      list.push({ file: f, name: f.name, size: f.size, shotAt: s.at, work: shortTarget.work, kubun: shortTarget.kubun });
    }
    shortFiles = list;
    renderShortSend();
    if (c.msgs.length && $("short-msg")) show($("short-msg"), "warn", c.msgs.join("<br>"));
    const bar = $("short-send");
    if (bar.scrollIntoView) bar.scrollIntoView({ block: "center" });
  }
  async function sendShort() {
    const sel = $("site-select");
    if (!sel.value || !shortFiles.length) return;
    const go = $("short-go");
    if (go) go.disabled = true;
    const r = await enqueue(sel.value, sel.options[sel.selectedIndex].text, shortFiles);
    // 直前に送った作業を覚えておき、次に開いたとき一番上に出す（続けて同じ作業を撮ることが多いため）
    ls.set(LS_LASTWORK + sel.value, shortTarget.work);
    openWork = shortTarget.work;
    shortTarget = null; shortFiles = [];
    $("short-file").value = "";
    renderAll();                 // 電波がなくても、ここでボタンが「撮影済み」に変わる
    show($("send-msg"), "ok", r.added + "枚を端末に保存しました。電波があれば順に送信します。");
    await refreshQueue();
    sync();
  }

  // ---------- 写真選択（まとめて送る） ----------
  let picked = [];     // {file, name, size, shotAt, shotFrom, work, kubun, manual, sel, thumb}
  let lastTapped = -1;
  let pickSeq = 0;     // 選び直したときに、前回の読み取り結果で上書きしないための番号
  function updateSendBtn() {
    const ready = !!($("site-select").value && picked.length);
    $("send-btn").disabled = !ready;
    $("send-plain").classList.toggle("hidden", !picked.length);
    $("plain-note").classList.toggle("hidden", !picked.length);
  }

  async function onPick(e) {
    const my = ++pickSeq;
    const files = Array.from(e.target.files || []);
    const c = checkFiles(files);
    const ok = c.ok;

    const total = ok.reduce((a, f) => a + f.size, 0);
    $("pick-info").textContent = ok.length ? ok.length + "枚選択中（合計 " + mb(total) + "）・撮影日時を読んでいます…" : "まだ選んでいません";
    show($("send-msg"), "warn", c.msgs.join("<br>"));

    // 撮影日時を読んで、撮影順に並べる
    const list = [];
    for (const f of ok) {
      const s = await shotAtOf(f);
      if (my !== pickSeq) return; // 読んでいる間に選び直された
      list.push({ file: f, name: f.name, size: f.size, shotAt: s.at, shotFrom: s.from, work: "", kubun: "", manual: false, sel: false, thumb: "" });
    }
    if (my !== pickSeq) return;
    list.sort((a, b) => a.shotAt - b.shotAt || a.name.localeCompare(b.name));
    picked = list;
    lastTapped = -1;
    clearConfirm();
    const exifN = list.filter((p) => p.shotFrom === "exif").length;
    $("pick-info").textContent = ok.length
      ? ok.length + "枚選択中（合計 " + mb(total) + "）・撮影順に並べました" + (exifN < ok.length ? "（" + (ok.length - exifN) + "枚は撮影日時が無いため、端末の日時を使います）" : "")
      : "まだ選んでいません";
    renderWorkOptions();
    renderWork();
    updateSendBtn();
  }

  function renderWorkOptions() {
    const site = currentSite();
    const works = workList(site);
    $("w-work").innerHTML = '<option value="">（作業を選ぶ）</option>' +
      works.concat([OTHER]).map((w) => '<option value="' + escapeHtml(w) + '">' + escapeHtml(w) + "</option>").join("");
  }

  // 区分の自動付け（事務側と同じ決まり）：同じ作業の写真を撮影順に並べる
  //   区分が1つだけの作業 → その1つ
  //   区分が「作業前・作業中・作業完了」の3つだけの作業に、写真がちょうど3枚 → 撮影順に 作業前・作業中・作業完了
  //   それ以外（アワーメーターを含む作業、樹種が並ぶ作業など）→ 空欄のままにして、現場で候補ボタンから選んでもらう
  //   ※ 間違った区分が静かに付くより、空欄にして大きな警告を出すほうが直しやすいため（2026-12-08 依頼者承認：案A）
  function autoKubun(work) {
    if (!work || work === OTHER) return;
    const list = kubunList(currentSite(), work);
    const g = picked.filter((p) => p.work === work).sort((a, b) => a.shotAt - b.shotAt);
    const n = g.length;
    const isSeq = list.length === SEQ.length && SEQ.every((s) => list.indexOf(s) >= 0);
    g.forEach((p, i) => {
      if (p.manual) return; // 現場の人が自分で直した区分は書き換えない
      let k = "";
      if (list.length === 1) k = list[0];
      else if (isSeq && n === SEQ.length) k = SEQ[i];
      p.kubun = k || "";
    });
  }

  // 過不足に数えられない写真（作業なし、または区分が空欄）
  function unsetList() { return picked.filter((p) => !p.work || (p.work !== OTHER && !p.kubun)); }
  function needKubunList() { return picked.filter((p) => p.work && p.work !== OTHER && !p.kubun); }

  function renderWork() {
    const block = $("work-block");
    const site = currentSite();
    if (!picked.length || !requiredOf(site).length) {
      block.classList.add("hidden");
      $("send-head").textContent = "3. 送る";
      $("w-grid").innerHTML = "";
      $("kubun-warn").classList.add("hidden");
      return;
    }
    block.classList.remove("hidden");
    $("send-head").textContent = "4. 送る";
    const selN = picked.filter((p) => p.sel).length;
    $("w-count").textContent = selN + "枚選択中";
    $("w-set").disabled = !selN;

    const need = needKubunList().length;
    const warn = $("kubun-warn");
    if (need) {
      warn.innerHTML = "区分を選んでください<span>" + need + "枚の写真が区分なしです。下のオレンジ色の枠から、ワンタップで選べます。</span>";
      warn.classList.remove("hidden");
    } else warn.classList.add("hidden");

    $("w-grid").innerHTML = picked.map((p, i) => {
      const ks = p.work && p.work !== OTHER ? kubunList(site, p.work) : [];
      const needK = !!(p.work && p.work !== OTHER && !p.kubun);
      return '<div class="ti' + (p.sel ? " on" : "") + (needK ? " need" : "") + '" data-i="' + i + '" data-name="' + escapeHtml(p.name) + '" title="' + escapeHtml(p.name) + '">' +
        '<div class="ph" data-i="' + i + '" style="' + (p.thumb ? "background-image:url('" + p.thumb + "')" : "") + '">' +
        (p.thumb ? "" : '<span class="no">' + escapeHtml(p.name) + "</span>") +
        '<span class="num">' + (i + 1) + "</span>" + (p.sel ? '<span class="tick">✓</span>' : "") + "</div>" +
        '<div class="lb">' + (p.work ? '<div class="wk" title="' + escapeHtml(p.work) + '">' + escapeHtml(p.work) + "</div>" : '<div class="none">作業なし</div>') +
        (needK
          ? '<div class="kb">' + ks.map((k) => '<button type="button" data-i="' + i + '" data-k="' + escapeHtml(k) + '">' + escapeHtml(k) + "</button>").join("") + "</div>"
          : (ks.length ? '<select data-i="' + i + '">' + '<option value="">（区分なし）</option>' +
            ks.map((k) => '<option value="' + escapeHtml(k) + '"' + (k === p.kubun ? " selected" : "") + ">" + escapeHtml(k) + "</option>").join("") + "</select>" : "")) +
        "</div></div>";
    }).join("");
    $("w-grid").querySelectorAll(".ph").forEach((el) => el.onclick = () => {
      const i = Number(el.dataset.i);
      picked[i].sel = !picked[i].sel;
      lastTapped = i;
      renderWork();
    });
    $("w-grid").querySelectorAll(".kb button").forEach((el) => el.onclick = (ev) => {
      ev.stopPropagation();
      const i = Number(el.dataset.i);
      picked[i].kubun = el.dataset.k;
      picked[i].manual = true;
      clearConfirm();
      renderWork();
    });
    $("w-grid").querySelectorAll("select").forEach((el) => {
      el.onclick = (ev) => ev.stopPropagation();
      el.onchange = () => {
        const i = Number(el.dataset.i);
        picked[i].kubun = el.value;
        picked[i].manual = true; // 自分で直した区分は、以降の自動付けで書き換えない
        clearConfirm();
        renderWork();
      };
    });
  }

  // 小さい画像を順番に作って、できたものから表示する
  async function buildThumbs() {
    const my = pickSeq;
    const all = picked.slice();
    let n = 0;
    for (const p of all) {
      if (my !== pickSeq) return;
      if (p.thumb || p.thumbTried) continue;
      p.thumbTried = true;
      p.thumb = await makeThumb(p.file);
      // 枚数が多いときに画面の作り直しが重くならないよう、数枚ごとにまとめて表示する
      if (my === pickSeq && (++n % 4 === 0)) renderWork();
    }
    if (my === pickSeq) renderWork();
  }

  // ---------- 送信 ----------
  // 端末内に保存して、自分の申告として記録する（送信前でも過不足に反映するため）
  async function enqueue(siteId, siteName, list) {
    ls.set(LS_SITE, siteId);
    const bid = batchId();
    let added = 0, dup = 0, declared = 0, unc = 0;
    for (const p of list) {
      const hash = await sha256(p.file);
      if (await qHasSha(hash)) { dup++; continue; } // 同じ写真が未送信で残っている
      // File をそのまま入れると iOS で読めなくなることがあるため Blob に複製して保存
      const blob = new Blob([await p.file.arrayBuffer()], { type: mimeOf(p.file) });
      await qPut({
        id: uid(), batchId: bid, siteId, siteName, fileName: p.name, mimeType: mimeOf(p.file), size: p.size,
        lastModified: p.file.lastModified || null, shotAt: p.shotAt, work: p.work || "", kubun: p.kubun || "",
        sha256: hash, blob, status: "pending", attempts: 0, lastError: "", createdAt: Date.now()
      });
      declAdd(siteId, { sha: hash, work: p.work || "", kubun: p.kubun || "", at: Date.now(), sent: false });
      if (p.work && (p.work === OTHER || p.kubun)) declared++; else unc++;
      added++;
    }
    return { added: added, dup: dup, declared: declared, unc: unc };
  }

  async function queuePicked(withWork) {
    const sel = $("site-select");
    const siteId = sel.value;
    if (!siteId || !picked.length) return;
    $("send-btn").disabled = true;
    $("send-plain").classList.add("hidden");
    clearConfirm();
    show($("send-msg"), "ok", "端末に保存しています…");
    const list = picked.map((p) => ({
      file: p.file, name: p.name, size: p.size, shotAt: p.shotAt,
      work: withWork ? p.work : "", kubun: withWork ? (p.work && p.work !== OTHER ? p.kubun : "") : ""
    }));
    const r = await enqueue(siteId, sel.options[sel.selectedIndex].text, list);
    picked = [];
    lastTapped = -1;
    $("file-input").value = "";
    $("pick-info").textContent = "まだ選んでいません";
    renderWork();
    show($("send-msg"), "ok", r.added + "枚を端末に保存しました" + (r.dup ? "（" + r.dup + "枚は未送信の写真と同じため省きました）" : "") +
      (r.declared ? "。うち" + r.declared + "枚に作業と区分が付いています" : "") +
      (r.unc ? "。" + r.unc + "枚は過不足に数えていません（事務所で確認後に反映）" : "") + "。電波があれば順に送信します。");
    renderAll();               // 電波がなくても、ここで過不足の表示が変わる
    await refreshQueue();
    sync();
  }

  // 区分が未選択のまま送ろうとしたときの確認（送信は止めない）
  function clearConfirm() { $("send-confirm").innerHTML = ""; }
  function askConfirm(n) {
    $("send-confirm").innerHTML = '<div class="warnbox">区分が未選択の写真 ' + n + "枚は、過不足に数えられません" +
      "<span>このまま送っても保存されます。事務所の確認後に反映されます。</span></div>" +
      '<button class="btn" id="cf-pick" style="margin-bottom:8px">区分を選ぶ</button>' +
      '<button class="btn sub" id="cf-go" style="margin-bottom:10px">このまま送る</button>';
    $("cf-pick").onclick = () => {
      clearConfirm();
      const first = $("w-grid").querySelector(".ti.need") || $("kubun-warn");
      if (first && first.scrollIntoView) first.scrollIntoView({ block: "center" });
    };
    $("cf-go").onclick = () => { clearConfirm(); queuePicked(true); };
  }
  function onSendClick() {
    const n = unsetList().length;
    if (n > 0 && !$("send-confirm").innerHTML) { askConfirm(n); return; }
    queuePicked(true);
  }

  let syncing = false;
  let lastResult = null; // {saved, duplicate, failed, offline}
  async function sync() {
    if (syncing) return;
    const key = ls.get(LS_KEY);
    if (!key) return;
    const items = (await qAll()).filter((i) => i.status !== "done").sort((a, b) => a.createdAt - b.createdAt);
    if (!items.length) { await refreshQueue(); return; }
    syncing = true;
    const r = { saved: 0, duplicate: 0, failed: 0, offline: false };
    show($("sync-msg"), "ok", "送信中…");
    for (const item of items) {
      try {
        const data = await toBase64(item.blob);
        const res = await api({
          action: "upload", key, batchId: item.batchId, siteId: item.siteId, fileName: item.fileName,
          mimeType: item.mimeType, size: item.size, lastModified: item.lastModified,
          shotAt: item.shotAt || null, work: item.work || "", kubun: item.kubun || "",
          sha256: item.sha256, data
        }, 180000);
        if (res.ok) {
          res.status === "duplicate" ? r.duplicate++ : r.saved++;
          declSent(item.siteId, item.sha256);
          await qDel(item.id);
        } else if (res.error === "unauthorized") {
          needKey("送信キーが無効です。写真は端末に残っています。");
          break;
        } else {
          item.attempts++; item.lastError = res.error || "サーバーエラー"; item.status = "error";
          await qPut(item); r.failed++;
        }
      } catch (e) {
        // 通信できない：ここで打ち切り、写真は端末に残す
        r.offline = true;
        break;
      }
      await refreshQueue();
    }
    syncing = false;
    lastResult = r;
    await refreshQueue();
    if (r.saved || r.duplicate) await refreshProgress(); // 送れたら、事務所の集計も取り直す
  }

  async function refreshQueue() {
    const items = (await qAll()).sort((a, b) => a.createdAt - b.createdAt);
    $("pending-count").textContent = items.length + " 枚";
    $("queue-list").innerHTML = items.slice(0, 50).map((i) =>
      "<li><span>" + escapeHtml(i.fileName) + (i.work ? "（" + escapeHtml(i.work) + (i.kubun ? "・" + escapeHtml(i.kubun) : "") + "）" : "") +
      "</span><span>" + (i.status === "error" ? '<span style="color:var(--err)">再送待ち</span>' : "未送信") + "</span></li>").join("");
    const r = lastResult;
    if (syncing) return;
    if (!items.length && r && (r.saved || r.duplicate)) {
      show($("sync-msg"), "ok", "すべて送信しました（新規 " + r.saved + "枚" + (r.duplicate ? "・送信済みと同じ " + r.duplicate + "枚" : "") + "）");
    } else if (items.length && (r && r.offline || !navigator.onLine)) {
      show($("sync-msg"), "warn", "電波がないため端末に保存中です。つながると自動で送ります。");
    } else if (items.length && r && r.failed) {
      show($("sync-msg"), "err", r.failed + "枚の送信に失敗しました。自動で再送します。");
    } else if (!items.length) {
      show($("sync-msg"), "", "");
    }
  }

  function renderAll() { renderProgress(); renderShort(); }

  function setMode(m) {
    ls.set(LS_MODE, m);
    const short = m !== "bulk";
    $("tab-short").classList.toggle("on", short);
    $("tab-bulk").classList.toggle("on", !short);
    $("short-block").classList.toggle("hidden", !short);
    $("bulk-block").classList.toggle("hidden", short);
    if (short) renderShort();
  }

  function updateNet() {
    const p = $("net-pill");
    if (navigator.onLine) { p.textContent = "通信あり"; p.className = "pill"; }
    else { p.textContent = "電波なし（端末に保存）"; p.className = "pill off"; }
  }

  // ---------- 起動 ----------
  async function start() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    updateNet();
    window.addEventListener("online", () => { updateNet(); loadSites(); sync(); loadResult(); refreshProgress(); });
    window.addEventListener("offline", () => { updateNet(); refreshQueue(); });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { sync(); loadResult(); } });
    setInterval(sync, CFG.RETRY_INTERVAL_MS);

    $("tab-short").addEventListener("click", () => setMode("short"));
    $("tab-bulk").addEventListener("click", () => setMode("bulk"));
    $("short-file").addEventListener("change", (e) => { onShortPick(e); });

    $("file-input").addEventListener("change", (e) => { onPick(e).then(buildThumbs); });
    $("site-select").addEventListener("change", () => {
      updateSendBtn(); ls.set(LS_SITE, $("site-select").value);
      shortTarget = null; shortFiles = []; openWork = ""; updateSiteNote();
      renderWorkOptions(); renderWork(); renderAll(); loadResult(); refreshProgress();
    });
    $("send-btn").addEventListener("click", onSendClick);
    $("send-plain").addEventListener("click", () => queuePicked(false));
    $("retry-btn").addEventListener("click", sync);

    $("w-all").addEventListener("click", () => { picked.forEach((p) => { p.sel = true; }); renderWork(); });
    $("w-none").addEventListener("click", () => { picked.forEach((p) => { p.sel = false; }); lastTapped = -1; renderWork(); });
    // 2枚タップしたあとに押すと、その間の写真もまとめて選べる
    $("w-range").addEventListener("click", () => {
      const idx = picked.map((p, i) => (p.sel ? i : -1)).filter((i) => i >= 0);
      if (idx.length < 2) { show($("send-msg"), "warn", "写真を2枚タップしてから「間を選ぶ」を押してください。"); return; }
      for (let i = idx[0]; i <= idx[idx.length - 1]; i++) picked[i].sel = true;
      show($("send-msg"), "", "");
      renderWork();
    });
    $("w-set").addEventListener("click", () => {
      const w = $("w-work").value;
      if (!w) { show($("send-msg"), "warn", "先に作業を選んでください。"); return; }
      const touched = {};
      picked.forEach((p) => {
        if (!p.sel) return;
        if (p.work) touched[p.work] = true;
        p.work = w; p.kubun = ""; p.manual = false; p.sel = false;
      });
      touched[w] = true;
      Object.keys(touched).forEach(autoKubun);
      lastTapped = -1;
      clearConfirm();
      show($("send-msg"), "", "");
      renderWork();
    });

    $("key-btn").addEventListener("click", async () => {
      const k = $("key-input").value.trim();
      if (!k) return;
      show($("key-msg"), "ok", "確認しています…");
      try {
        const r = await api({ action: "sites", key: k });
        if (!r.ok) { show($("key-msg"), "err", "送信キーが違います"); return; }
        ls.set(LS_KEY, k); ls.set(LS_USER, r.user || "");
        jset(LS_SITES, (r.sites || []).map((s) => { if (s.required) jset(LS_REQ + s.id, s.required); return { id: s.id, name: s.name, detail: s.detail }; }));
        $("key-input").value = "";
        $("key-card").classList.add("hidden"); $("send-card").classList.remove("hidden");
        renderSites(); renderWorkOptions(); renderAll(); refreshProgress(); sync();
      } catch (e) { show($("key-msg"), "err", "通信できません。電波のある場所で設定してください。"); }
    });
    $("reset-key").addEventListener("click", (e) => {
      e.preventDefault();
      ls.del(LS_KEY); ls.del(LS_USER);
      needKey(""); renderSites();
    });

    setMode(ls.get(LS_MODE) === "bulk" ? "bulk" : "short");
    if (ls.get(LS_KEY)) {
      $("send-card").classList.remove("hidden");
      renderSites(); renderWorkOptions(); renderAll();
      loadSites(); loadResult(); refreshProgress();
    } else needKey("");
    await refreshQueue();
    sync();
  }
  start();
})();
