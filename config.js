/* ===== 설정: 보통 이 파일만 바꾸면 돼요 ===== */
window.APP_CONFIG = {
  // 카카오 "JavaScript 키" (공개돼도 되는 키. 등록한 도메인에서만 작동)
  KAKAO_JS_KEY: 'e6780ae736877239c9ca8b2b487d616d',

  // Firebase 콘솔 > 프로젝트 설정 > 내 앱 > SDK 설정의 firebaseConfig 를 그대로 붙여넣기
  // (공개돼도 되는 값. 실제 보안은 Firestore 보안 규칙이 담당)
  FIREBASE: {
    apiKey: 'AIzaSyBoeDAzHkF_ZUiz9ruZOTiPuNN1ntW6vIo',
    authDomain: 'food-map-caf30.firebaseapp.com',
    projectId: 'food-map-caf30',
    storageBucket: 'food-map-caf30.firebasestorage.app',
    messagingSenderId: '457696621064',
    appId: '1:457696621064:web:db41af3ec22cfd8673d7bd',
  },

  // 관리자 이름 (안내 문구용). 관리자 이메일은 공개되지 않게 Firebase 보안 규칙에만 적는다
  OWNER_NAME: '재민',

  // 지도
  CENTER: { lat: 35.137569, lng: 129.100545 }, // 처음 보이는 곳: 경성대·부경대역
  START_LEVEL: 4,      // 처음 확대 정도 (1이 가장 확대)
  GRAY_MAX_LEVEL: 4,   // 이 숫자 이하로 확대해야 회색 점(안 가본 곳)이 보임
  LABEL_MAX_LEVEL: 3,  // 이 숫자 이하로 확대해야 핀에 이름·별점 글자가 보임 (그 밖엔 색 점)
  REVIEW_RADIUS: 3000, // 리뷰한 가게를 찾을 반경 (m)
  MAX_SPLIT: 2,        // 가게가 45곳 넘게 몰린 칸을 몇 번까지 4등분해서 다시 찾을지

  // 별점 색: 평균이 LOW_BELOW 미만이면 빨강, HIGH_FROM 이상이면 초록, 그 사이는 노랑
  LOW_BELOW: 2,
  HIGH_FROM: 4.5,

  // 리뷰 하나에 올릴 수 있는 사진 수 (바꾸면 Firestore 보안 규칙의 photoCount <= 숫자 도 같이 바꿔야 함)
  MAX_PHOTOS: 2,

  // 리뷰 쓸 때 체크하는 항목 (바꾸면 바로 반영)
  MEALS: ['아침', '점심', '저녁', '야식'],
  TAGS: ['분위기 좋은', '가성비 좋은', '양 많은', '혼밥하기 좋은', '술 한잔하기 좋은', '데이트하기 좋은', '단체로 가기 좋은', '친절한'],
};
