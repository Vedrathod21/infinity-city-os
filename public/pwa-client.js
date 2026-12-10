(function () {
  const DB_NAME = "icos-offline-db";
  const STORE_NAME = "queued-reports";
  const WATCH_KEY = "icos_watched_problems";

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id", autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function enqueueReport(item) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).add(item);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function listQueuedReports() {
    try {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return [];
    }
  }

  async function removeQueuedReport(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function flushQueuedReports(getTokenFn) {
    if (!navigator.onLine) return { synced: 0, remaining: (await listQueuedReports()).length };
    const items = await listQueuedReports();
    let synced = 0;
    for (const item of items) {
      let token = getTokenFn ? getTokenFn() : "";
      if (!token) {
        const tResp = await fetch("/api/v1/auth/dev-token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user: "citizen_pwa", role: "citizen" }),
        }).catch(() => null);
        if (tResp && tResp.ok) {
          const td = await tResp.json();
          token = td.token || "";
        }
      }
      if (!token) continue;

      const fd = new FormData();
      fd.append("image", item.imageBlob, item.fileName || "offline_report.jpg");
      fd.append("lat", String(item.lat));
      fd.append("lon", String(item.lon));
      fd.append("accuracy_m", String(item.accuracy_m || 15));
      fd.append("captured_at", String(Date.now() / 1000));
      fd.append("device_id", "pwa-offline-sync");
      if (item.note) fd.append("note", item.note);

      const resp = await fetch("/api/v1/reports", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      }).catch(() => null);
      if (resp && resp.ok) {
        await removeQueuedReport(item.id);
        synced += 1;
      }
    }
    return { synced, remaining: (await listQueuedReports()).length };
  }

  function getWatched() {
    try {
      return JSON.parse(localStorage.getItem(WATCH_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function saveWatched(map) {
    localStorage.setItem(WATCH_KEY, JSON.stringify(map));
  }

  async function watchProblem(problem) {
    const watched = getWatched();
    watched[problem.id] = problem.status;
    saveWatched(watched);
    if ("Notification" in window && Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        // Ignore notification permission dismissal
      }
    }
    return watched;
  }

  function checkWatchedUpdates(problems) {
    const watched = getWatched();
    const updates = [];
    let changed = false;
    for (const p of problems || []) {
      const prev = watched[p.id];
      if (prev && prev !== p.status) {
        updates.push({ id: p.id, from: prev, to: p.status, road: p.road });
        watched[p.id] = p.status;
        changed = true;
        if ("Notification" in window && Notification.permission === "granted") {
          try {
            new Notification(`Infinity City OS · ${p.id}`, {
              body: `Status updated on ${p.road}: ${prev} -> ${p.status}`,
              icon: "/pwa-192x192.png",
            });
          } catch {
            // Notification API optional
          }
        }
      }
    }
    if (changed) saveWatched(watched);
    return updates;
  }

  function initPwaUi(installBtnId, bannerId) {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }

    const banner = bannerId ? document.getElementById(bannerId) : null;
    const syncNetworkUi = () => {
      if (!banner) return;
      if (!navigator.onLine) {
        banner.style.display = "block";
        banner.textContent = "Offline mode active — cached map & offline report queue enabled.";
      } else {
        banner.style.display = "none";
      }
    };
    window.addEventListener("online", syncNetworkUi);
    window.addEventListener("offline", syncNetworkUi);
    syncNetworkUi();

    const installBtn = installBtnId ? document.getElementById(installBtnId) : null;
    if (!installBtn) return;

    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches || Boolean(navigator.standalone);
    if (isStandalone) {
      installBtn.style.display = "none";
      return;
    }

    let deferredPrompt = null;
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (isIos) {
      installBtn.style.display = "inline-flex";
      installBtn.addEventListener("click", () => {
        const note = document.getElementById("probeOut") || banner;
        if (note) {
          note.style.display = "block";
          note.textContent = "iOS Safari: tap Share -> Add to Home Screen to install InfinityOS.";
        }
      });
    } else {
      installBtn.style.display = "none";
    }

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredPrompt = e;
      installBtn.style.display = "inline-flex";
    });

    installBtn.addEventListener("click", async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice.catch(() => null);
      deferredPrompt = null;
      installBtn.style.display = "none";
    });

    window.addEventListener("appinstalled", () => {
      deferredPrompt = null;
      installBtn.style.display = "none";
    });
  }

  window.ICOSOfflineQueue = { enqueueReport, listQueuedReports, flushQueuedReports };
  window.ICOSAlerts = { getWatched, watchProblem, checkWatchedUpdates };
  window.ICOSPwa = { initPwaUi };
})();
