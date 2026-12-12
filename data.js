/* 리뷰 저장소 (Firebase) — 로그인 + 리뷰·사진·친구 명단 읽고 쓰기
 *
 * Firestore 구조
 *   reviews/{장소ID}_{사용자ID}  한 사람이 한 가게에 리뷰 하나
 *   photos/{장소ID}_{사용자ID}_{0|1}  사진 (줄여서 글자로 저장, 리뷰당 최대 2장)
 *   members/{이메일}  리뷰를 쓸 수 있는 친구 명단 (관리자만 수정)
 * 누가 무엇을 할 수 있는지는 firestore.rules 가 정한다. 이 파일은 그냥 요청만 보낸다.
 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import {
  getFirestore, collection, doc, getDocs, getDoc, setDoc, deleteDoc, writeBatch, serverTimestamp, query, limit,
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const C = window.APP_CONFIG || {};
const api = { enabled: false };

if (C.FIREBASE && C.FIREBASE.apiKey) {
  const app = initializeApp(C.FIREBASE);
  const auth = getAuth(app);
  const db = getFirestore(app);
  let current;            // undefined = 아직 확인 중, null = 로그아웃
  const listeners = [];

  onAuthStateChanged(auth, async (u) => {
    if (!u) {
      current = null;
    } else {
      const email = String(u.email || '').toLowerCase();
      // 관리자인지는 보안 규칙에게 물어본다: 친구 명단 목록은 관리자만 읽을 수 있음
      // (관리자 이메일을 공개 코드에 적지 않기 위해)
      let isOwner = false;
      try { await getDocs(query(collection(db, 'members'), limit(1))); isOwner = true; } catch (e) { isOwner = false; }
      let isMember = isOwner;
      if (!isMember && email) {
        try { isMember = (await getDoc(doc(db, 'members', email))).exists(); } catch (e) { isMember = false; }
      }
      current = { uid: u.uid, name: u.displayName || email.split('@')[0], email, isOwner, isMember };
    }
    listeners.forEach((f) => f(current));
  });

  const ms = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : 0);
  const reviewId = (placeId, uid) => String(placeId) + '_' + uid;
  const photoId = (rid, i) => rid + '_' + i;

  Object.assign(api, {
    enabled: true,
    onUser(f) { listeners.push(f); if (current !== undefined) f(current); },
    signIn() { return signInWithPopup(auth, new GoogleAuthProvider()); },
    signOut() { return signOut(auth); },

    async loadReviews() {
      const snap = await getDocs(collection(db, 'reviews'));
      return snap.docs.map((d) => {
        const x = d.data();
        return {
          id: d.id,
          placeId: String(x.placeId || ''),
          placeName: String(x.placeName || ''),
          uid: String(x.uid || ''),
          author: String(x.author || ''),
          rating: Number(x.rating) || 0,
          text: String(x.text || ''),
          menu: String(x.menu || ''),
          tags: Array.isArray(x.tags) ? x.tags.map(String) : [],
          meals: Array.isArray(x.meals) ? x.meals.map(String) : [],
          photoCount: Number(x.photoCount) || 0,
          createdAt: ms(x.createdAt),
          updatedAt: ms(x.updatedAt),
        };
      });
    },

    // input: { placeId, placeName, author, rating, text, menu, tags, meals, photos[], photosChanged, prevPhotoCount, existing }
    async saveReview(input) {
      if (!current) throw new Error('로그인이 필요해요');
      const rid = reviewId(input.placeId, current.uid);
      const batch = writeBatch(db);
      const photos = input.photosChanged ? input.photos.slice(0, C.MAX_PHOTOS || 2) : null;
      const data = {
        placeId: String(input.placeId),
        placeName: String(input.placeName).slice(0, 80),
        uid: current.uid,
        author: String(input.author || current.name).slice(0, 40),
        rating: Number(input.rating),
        text: String(input.text || '').slice(0, 1000),
        menu: String(input.menu || '').slice(0, 60),
        tags: input.tags.slice(0, 12),
        meals: input.meals.slice(0, 4),
        photoCount: photos ? photos.length : Number(input.prevPhotoCount) || 0,
        updatedAt: serverTimestamp(),
      };
      if (input.existing) {
        batch.set(doc(db, 'reviews', rid), data, { merge: true }); // createdAt 은 그대로 둠
      } else {
        batch.set(doc(db, 'reviews', rid), { ...data, createdAt: serverTimestamp() });
      }
      if (photos) {
        photos.forEach((p, i) => batch.set(doc(db, 'photos', photoId(rid, i)), { reviewId: rid, uid: current.uid, data: p }));
        for (let i = photos.length; i < (Number(input.prevPhotoCount) || 0); i += 1) {
          batch.delete(doc(db, 'photos', photoId(rid, i))); // 지운 사진
        }
      }
      await batch.commit();
    },

    async deleteReview(r) {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'reviews', r.id));
      for (let i = 0; i < r.photoCount; i += 1) batch.delete(doc(db, 'photos', photoId(r.id, i)));
      await batch.commit();
    },

    async loadPhotos(r) {
      const out = [];
      for (let i = 0; i < r.photoCount; i += 1) {
        const s = await getDoc(doc(db, 'photos', photoId(r.id, i)));
        const d = s.exists() ? String(s.data().data || '') : '';
        if (/^data:image\/jpeg;base64,/.test(d)) out.push(d);
      }
      return out;
    },

    // ----- 친구 명단 (관리자만 가능: 규칙이 막아줌) -----
    async listMembers() {
      const snap = await getDocs(collection(db, 'members'));
      return snap.docs.map((d) => d.id).sort();
    },
    addMember(email) {
      return setDoc(doc(db, 'members', String(email).trim().toLowerCase()), { addedAt: serverTimestamp() });
    },
    removeMember(email) {
      return deleteDoc(doc(db, 'members', String(email).trim().toLowerCase()));
    },

    // ----- 백업: 리뷰·사진·친구 명단을 한 덩어리로 (관리자 화면의 "백업 다운로드") -----
    // 리뷰·사진은 누구나 읽을 수 있고, 친구 명단은 관리자만 읽을 수 있다 (막히면 빈 목록)
    async exportAll() {
      const plain = (v) => (v && typeof v.toMillis === 'function' ? new Date(v.toMillis()).toISOString() : v);
      const dump = async (name) => (await getDocs(collection(db, name))).docs.map((d) => {
        const x = d.data();
        const o = { id: d.id };
        Object.keys(x).forEach((k) => { o[k] = plain(x[k]); });
        return o;
      });
      const reviews = await dump('reviews');
      const photos = await dump('photos');
      let members = [];
      try { members = (await dump('members')).map((m) => m.id).sort(); } catch (e) { members = []; }
      return { app: '야르동아리', project: C.FIREBASE.projectId, exportedAt: new Date().toISOString(), reviews, photos, members };
    },
  });
}

window.Data = api;
window.dispatchEvent(new Event('data-ready'));
