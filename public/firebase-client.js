// Client-side Firebase Auth & Firestore integration (Zero-build ESM CDN 11.4.0)
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js";
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  where,
} from "https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js";

export const OperationType = {
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  LIST: "list",
  GET: "get",
  WRITE: "write",
};

export function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: authInstance?.currentUser?.uid || null,
      email: authInstance?.currentUser?.email || null,
      emailVerified: authInstance?.currentUser?.emailVerified ?? false,
      isAnonymous: authInstance?.currentUser?.isAnonymous ?? false,
      tenantId: authInstance?.currentUser?.tenantId || null,
      providerInfo: (authInstance?.currentUser?.providerData || []).map((p) => ({
        providerId: p.providerId,
        displayName: p.displayName,
        email: p.email,
        photoUrl: p.photoURL,
      })),
    },
    operationType,
    path,
  };
  console.error("Firestore Error:", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let appInstance = null;
let authInstance = null;
let dbInstance = null;
let initPromise = null;
const ensuredUidsInMemory = new Set();
const QUERY_CACHE_TTL_MS = 120_000;
let myReportsCache = null;
let leaderboardCache = null;

function badgeForPoints(points) {
  if (points >= 300) return "City Steward";
  if (points >= 150) return "Corridor Sentinel";
  if (points >= 75) return "Verified Scout";
  return "Civic Reporter";
}

function sanitizeId(raw, fallbackPrefix) {
  const clean = String(raw || `${fallbackPrefix}_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_");
  return clean.slice(0, 128) || `${fallbackPrefix}_1`;
}

async function testConnection(db) {
  try {
    if (sessionStorage.getItem("icos_fb_conn_checked") === "1") return;
    await getDocFromServer(doc(db, "test", "connection"));
    sessionStorage.setItem("icos_fb_conn_checked", "1");
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
  }
}

export async function initFirebase() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const resp = await fetch("/firebase-applet-config.json");
      if (!resp.ok) return { ready: false, reason: "config_missing" };
      const cfg = await resp.json();
      if (!cfg?.apiKey || !cfg?.projectId) {
        return { ready: false, reason: "config_incomplete" };
      }
      appInstance = initializeApp(cfg);
      authInstance = getAuth(appInstance);
      dbInstance = cfg.firestoreDatabaseId
        ? getFirestore(appInstance, cfg.firestoreDatabaseId)
        : getFirestore(appInstance);
      void testConnection(dbInstance);
      return { ready: true, app: appInstance, auth: authInstance, db: dbInstance };
    } catch (err) {
      console.warn("Firebase initialization skipped:", err?.message || err);
      return { ready: false, reason: "init_failed" };
    }
  })();
  return initPromise;
}

export async function ensureUserDocs(user) {
  const ctx = await initFirebase();
  if (!ctx.ready || !user) return null;
  const db = ctx.db;
  const uid = sanitizeId(user.uid, "u");
  if (ensuredUidsInMemory.has(uid) || sessionStorage.getItem(`icos_fb_ensured_${uid}`) === "1") {
    ensuredUidsInMemory.add(uid);
    return uid;
  }
  const displayName = String(user.displayName || user.email?.split("@")[0] || "Civic Citizen").slice(0, 80);
  const pubPath = `users/${uid}/public/profile`;
  const privPath = `users/${uid}/private/info`;
  const lbPath = `leaderboard/${uid}`;

  try {
    const pubRef = doc(db, "users", uid, "public", "profile");
    const pubSnap = await getDoc(pubRef);
    if (!pubSnap.exists()) {
      await setDoc(pubRef, {
        uid,
        displayName,
        role: "citizen",
        civicPoints: 0,
        badge: "Civic Reporter",
        reportsCount: 0,
        verifiedCount: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, pubPath);
  }

  try {
    const privRef = doc(db, "users", uid, "private", "info");
    const privSnap = await getDoc(privRef);
    if (!privSnap.exists()) {
      const lang = window.ICOSI18n?.getLang?.() || "en";
      await setDoc(privRef, {
        uid,
        email: String(user.email || "").slice(0, 160),
        preferredLang: ["en", "hi", "gu"].includes(lang) ? lang : "en",
        notificationsEnabled: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, privPath);
  }

  try {
    const lbRef = doc(db, "leaderboard", uid);
    const lbSnap = await getDoc(lbRef);
    if (!lbSnap.exists()) {
      await setDoc(lbRef, {
        uid,
        displayName,
        points: 0,
        badge: "Civic Reporter",
        verifiedReports: 0,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, lbPath);
  }

  ensuredUidsInMemory.add(uid);
  try {
    sessionStorage.setItem(`icos_fb_ensured_${uid}`, "1");
  } catch {
    // Ignore sessionStorage restrictions
  }
  return uid;
}

export async function signInGoogle() {
  const ctx = await initFirebase();
  if (!ctx.ready) throw new Error("Firebase unavailable");
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const cred = await signInWithPopup(ctx.auth, provider);
  await ensureUserDocs(cred.user);
  return cred.user;
}

export async function signOutUser() {
  const ctx = await initFirebase();
  if (!ctx.ready) return;
  await signOut(ctx.auth);
}

export async function onAuthChange(cb) {
  const ctx = await initFirebase();
  if (!ctx.ready) {
    cb(null, false);
    return () => {};
  }
  return onAuthStateChanged(ctx.auth, async (user) => {
    if (user) {
      try {
        await ensureUserDocs(user);
      } catch {
        // Error already logged cleanly
      }
    }
    cb(user, true);
  });
}

export async function incrementLeaderboardPoints(pointsDelta = 25, reportInc = 0) {
  const ctx = await initFirebase();
  if (!ctx.ready || !ctx.auth.currentUser) return null;
  const user = ctx.auth.currentUser;
  const uid = sanitizeId(user.uid, "u");
  const cappedDelta = Math.max(0, Math.min(50, Math.round(Number(pointsDelta) || 0)));
  const displayName = String(user.displayName || user.email?.split("@")[0] || "Civic Citizen").slice(0, 80);

  const pubRef = doc(ctx.db, "users", uid, "public", "profile");
  const lbRef = doc(ctx.db, "leaderboard", uid);

  try {
    const pubSnap = await getDoc(pubRef);
    if (pubSnap.exists()) {
      const cur = pubSnap.data();
      const nextPts = Number(cur.civicPoints || 0) + cappedDelta;
      const nextReports = Number(cur.reportsCount || 0) + (reportInc ? 1 : 0);
      await setDoc(pubRef, {
        uid: cur.uid,
        displayName,
        role: cur.role || "citizen",
        civicPoints: nextPts,
        badge: badgeForPoints(nextPts),
        reportsCount: nextReports,
        verifiedCount: Number(cur.verifiedCount || 0),
        createdAt: cur.createdAt,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${uid}/public/profile`);
  }

  try {
    const lbSnap = await getDoc(lbRef);
    if (lbSnap.exists()) {
      const curLb = lbSnap.data();
      const nextPts = Number(curLb.points || 0) + cappedDelta;
      await setDoc(lbRef, {
        uid: curLb.uid,
        displayName,
        points: nextPts,
        badge: badgeForPoints(nextPts),
        verifiedReports: Number(curLb.verifiedReports || 0),
        updatedAt: serverTimestamp(),
      });
      return { points: nextPts, badge: badgeForPoints(nextPts) };
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `leaderboard/${uid}`);
  }
  return null;
}

export async function recordReportInFirestore(payload) {
  const ctx = await initFirebase();
  if (!ctx.ready || !ctx.auth.currentUser) {
    return { synced: false, reason: "not_signed_in" };
  }
  const user = ctx.auth.currentUser;
  const ownerId = sanitizeId(user.uid, "u");
  const reportId = sanitizeId(payload.reportId, "rep");
  const path = `reports/${reportId}`;

  const docData = {
    reportId,
    ownerId,
    category: String(payload.category || "pothole").slice(0, 40),
    severity: ["none", "low", "medium", "high", "critical"].includes(payload.severity)
      ? payload.severity
      : "medium",
    department: String(payload.department || "Road Engineering").slice(0, 80),
    isEmergency: Boolean(payload.isEmergency),
    lat: Number(payload.lat),
    lon: Number(payload.lon),
    createdAt: serverTimestamp(),
  };

  if (payload.problemId) {
    docData.problemId = sanitizeId(payload.problemId, "P");
  }
  if (payload.suggestedAction) {
    docData.suggestedAction = String(payload.suggestedAction).slice(0, 260);
  }
  if (payload.aiModel) {
    docData.aiModel = String(payload.aiModel).slice(0, 120);
  }
  if (typeof payload.confidence === "number" && Number.isFinite(payload.confidence)) {
    docData.confidence = Math.max(0, Math.min(1, payload.confidence));
  }
  if (payload.note) {
    docData.note = String(payload.note).slice(0, 500);
  }

  try {
    await setDoc(doc(ctx.db, "reports", reportId), docData);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }

  myReportsCache = null;
  leaderboardCache = null;
  const pts = payload.isEmergency ? 40 : 25;
  const updated = await incrementLeaderboardPoints(pts, 1).catch(() => null);
  return { synced: true, reportId, points: updated?.points ?? pts };
}

export async function fetchMyFirestoreReports() {
  const ctx = await initFirebase();
  if (!ctx.ready || !ctx.auth.currentUser) return [];
  const uid = sanitizeId(ctx.auth.currentUser.uid, "u");
  if (myReportsCache && myReportsCache.uid === uid && Date.now() < myReportsCache.expiresAt) {
    return myReportsCache.rows;
  }
  try {
    const q = query(
      collection(ctx.db, "reports"),
      where("ownerId", "==", uid),
      orderBy("createdAt", "desc"),
      limit(12),
    );
    const snap = await getDocs(q);
    const rows = snap.docs.map((d) => d.data());
    myReportsCache = { uid, expiresAt: Date.now() + QUERY_CACHE_TTL_MS, rows };
    return rows;
  } catch {
    try {
      const qFallback = query(collection(ctx.db, "reports"), where("ownerId", "==", uid), limit(12));
      const snap = await getDocs(qFallback);
      const rows = snap.docs.map((d) => d.data());
      myReportsCache = { uid, expiresAt: Date.now() + QUERY_CACHE_TTL_MS, rows };
      return rows;
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, "reports");
      return [];
    }
  }
}

export async function fetchFirestoreLeaderboard() {
  const ctx = await initFirebase();
  if (!ctx.ready) return [];
  if (leaderboardCache && Date.now() < leaderboardCache.expiresAt) {
    return leaderboardCache.rows;
  }
  try {
    const q = query(collection(ctx.db, "leaderboard"), orderBy("points", "desc"), limit(10));
    const snap = await getDocs(q);
    const rows = snap.docs.map((d) => d.data());
    leaderboardCache = { expiresAt: Date.now() + QUERY_CACHE_TTL_MS, rows };
    return rows;
  } catch {
    return [];
  }
}

window.ICOSFirebase = {
  OperationType,
  initFirebase,
  signInGoogle,
  signOutUser,
  onAuthChange,
  ensureUserDocs,
  recordReportInFirestore,
  incrementLeaderboardPoints,
  fetchMyFirestoreReports,
  fetchFirestoreLeaderboard,
  getCurrentUser: () => authInstance?.currentUser || null,
};
