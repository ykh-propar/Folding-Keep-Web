# Folding Keep 웹 버전

HTML, CSS, JavaScript로 동작하는 독립 웹 버전입니다. Android 앱과 별도로 브라우저의 로컬 저장소에 메모와 설정을 저장합니다.

## 실행

프로젝트 폴더에서 다음 명령을 실행합니다.

```powershell
python -m http.server 8000 --directory web
```

브라우저에서 http://localhost:8000 을 엽니다. 파일을 직접 더블클릭하면 JavaScript 모듈이 제한될 수 있습니다.

정적 웹 호스팅에는 `web` 폴더의 내용 전체를 올리면 됩니다. 공개 주소는 HTTPS를 사용하세요.

## 기능

- 메모 작성, 편집, 검색, 정렬, 접기, 서식
- 탭 추가, 이름 변경, 삭제, 순서 변경
- 보관, 휴지통, 테마
- JSON 로컬 백업 및 복원
- Google Drive 동기화와 백업 복원

Android 홈 화면 위젯은 웹 버전에 포함되지 않습니다.

## Google Drive 연결

1. Google Cloud Console에서 프로젝트의 Google Drive API를 사용 설정합니다.
2. OAuth 동의 화면을 구성합니다. 테스트 상태에서는 사용할 Google 계정을 테스트 사용자에 추가합니다.
3. OAuth 클라이언트 유형을 **웹 애플리케이션**으로 만들고 승인된 JavaScript 원본에 `http://localhost:8000`을 등록합니다. 배포 시 실제 HTTPS 원본도 등록합니다.
4. `web/js/config.js`의 `CLIENT_ID`에 웹 클라이언트 ID를 입력합니다. 클라이언트 보안 비밀번호는 넣지 마세요.
5. 페이지를 새로 열고 Google 로그인 버튼을 누릅니다.

클라이언트 ID가 비어 있어도 로컬 메모와 파일 백업은 사용할 수 있습니다. 로그인 토큰이 만료되면 다시 로그인해야 합니다. 실제 Google 로그인과 Drive 접근은 위 설정 후 확인하세요.

브라우저 데이터를 삭제하면 로컬 메모도 사라질 수 있으므로 중요한 메모는 파일이나 Drive에 백업하세요.

Google 안내 https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid
