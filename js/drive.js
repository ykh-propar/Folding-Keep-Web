// Google OAuth 인증과 Google Drive 전체 백업 파일 API
const SCOPES = ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive.file'];
const SCOPE = SCOPES.join(' ');
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';
const FOLDER_NAME = 'Folding Keep Memo Data';
const LEGACY_FOLDER_NAMES = ['Folding Keep Data', 'Simple Keep Data'];
const DATA_FILE_NAME = 'folding-keep-memo-data.json';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,parents,md5Checksum,modifiedTime,createdTime';
const BACKUP_PREFIX = 'folding-keep-memo-backup-';
const DEFAULT_BACKUP_LIMIT = 5;
const BACKUP_LIMIT_KEY = 'ck:backup-limit';
const KEY = 'ck:token';

let token = null; // { value, expires }
try { token = JSON.parse(sessionStorage.getItem(KEY)); } catch { /* 무시 */ }
export const hasToken = () => !!token && Date.now() < token.expires;

export function forgetToken() {
  token = null;
  sessionStorage.removeItem(KEY);
}

let gis;
export function loadGis() {
  gis ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.onload = resolve;
    s.onerror = () => { gis = null; s.remove(); reject(new Error('Google 로그인 스크립트를 불러오지 못했습니다.')); };
    document.head.append(s);
  });
  return gis;
}

export function signIn(clientId) {
  if (!clientId) return Promise.reject(new Error('웹 클라이언트 ID를 먼저 설정해 주세요.'));
  if (!window.google?.accounts?.oauth2) {
    loadGis().catch(() => {});
    return Promise.reject(new Error('로그인을 준비 중입니다. 잠시 후 다시 눌러 주세요.'));
  }
  return new Promise((resolve, reject) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (res) => {
        if (res.error) return reject(new Error(res.error_description || res.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(res, ...SCOPES)) {
          return reject(new Error('Google Drive 저장 권한에 동의해야 합니다.'));
        }
        token = { value: res.access_token, expires: Date.now() + (Number(res.expires_in) - 60) * 1000 };
        sessionStorage.setItem(KEY, JSON.stringify(token));
        resolve();
      },
      error_callback: (err) => reject(new Error(
        err.type === 'popup_closed' ? '로그인 창이 닫혔습니다.' : 'Google 로그인에 실패했습니다.')),
    });
    client.requestAccessToken();
  });
}

export function revoke() {
  if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token.value, () => {});
  forgetToken();
}

const fail = (message, extra) => Object.assign(new Error(message), extra);

async function request(url, options = {}, attempt = 0) {
  if (!hasToken()) throw fail('다시 로그인해 주세요.', { auth: true });
  let res;
  try {
    res = await fetch(url, {
      cache: 'no-store',
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${token.value}` },
    });
  } catch {
    throw fail('네트워크에 연결할 수 없습니다.', { offline: true });
  }
  if (res.ok) return res;
  if (res.status === 401) {
    forgetToken();
    throw fail('다시 로그인해 주세요.', { auth: true });
  }
  const text = await res.text();
  const limited = res.status === 429 || (res.status === 403 && /rateLimit/i.test(text));
  const retryable = limited || (res.status >= 500 && options.method !== 'POST');
  if (retryable && attempt < 4) {
    await new Promise((r) => setTimeout(r, 2 ** attempt * 500 + Math.random() * 300));
    return request(url, options, attempt + 1);
  }
  throw fail(`Google Drive 오류 ${res.status}`, { status: res.status });
}

const json = async (url, options) => (await request(url, options)).json();

export async function whoAmI() {
  const user = await json(USERINFO);
  return { id: user.sub, email: user.email };
}

const queryValue = (value) => `'${String(value).replaceAll("'", "\\'")}'`;

async function findFolderByName(name) {
  const q = [
    `'root' in parents`,
    `name = ${queryValue(name)}`,
    `mimeType = ${queryValue(FOLDER_MIME)}`,
    'trashed = false',
  ].join(' and ');
  const result = await json(`${API}/files?${new URLSearchParams({ q, pageSize: '100', fields: `files(${FIELDS})` })}`);
  return result.files?.sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)))[0] ?? null;
}

export const drive = {
  async findFolder() {
    const current = await findFolderByName(FOLDER_NAME);
    if (current) return current;
    for (const name of LEGACY_FOLDER_NAMES) {
      const legacy = await findFolderByName(name);
      if (legacy) return legacy;
    }
    return null;
  },

  async createFolder() {
    return json(`${API}/files?fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME }),
    });
  },

  async ensureFolder() {
    return (await findFolderByName(FOLDER_NAME)) ?? this.createFolder();
  },

  async findDataFile(folderId = null) {
    const q = [
      folderId ? `${queryValue(folderId)} in parents` : null,
      `(name = ${queryValue(DATA_FILE_NAME)} or name = 'simple-keep-data.json')`,
      'trashed = false',
    ].filter(Boolean).join(' and ');
    const result = await json(`${API}/files?${new URLSearchParams({ q, pageSize: '100', fields: `files(${FIELDS})` })}`);
    return result.files?.sort((a, b) => Number(b.name === DATA_FILE_NAME) - Number(a.name === DATA_FILE_NAME) || String(b.modifiedTime).localeCompare(String(a.modifiedTime)))[0] ?? null;
  },

  download: (id) => json(`${API}/files/${id}?alt=media`),

  async listBackups(folderId) {
    const q = [`${queryValue(folderId)} in parents`, 'trashed = false',
      `(name contains ${queryValue(BACKUP_PREFIX)} or name contains 'folding-keep-backup-' or name contains 'simple-keep-backup-')`].join(' and ');
    const files = [];
    let pageToken;
    do {
      const params = new URLSearchParams({ q, pageSize: '100', fields: `nextPageToken,files(${FIELDS})` });
      if (pageToken) params.set('pageToken', pageToken);
      const page = await json(`${API}/files?${params}`);
      files.push(...(page.files ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files.sort((a, b) => String(b.createdTime ?? b.modifiedTime).localeCompare(String(a.createdTime ?? a.modifiedTime)));
  },

  createDataFile(folderId, snapshot) {
    return this.createJsonFile(folderId, DATA_FILE_NAME, snapshot);
  },

  createBackupFile(folderId, snapshot) {
    const timestamp = new Date().toISOString().replace(/[-:.]/g, '');
    const configuredLimit = Number(localStorage.getItem(BACKUP_LIMIT_KEY));
    const maxBackups = [5, 10, 20, 30, 50, 100].includes(configuredLimit) ? configuredLimit : DEFAULT_BACKUP_LIMIT;
    return this.createJsonFile(folderId, `${BACKUP_PREFIX}${timestamp}.json`, snapshot).then(async (created) => {
      const q = [
        `${queryValue(folderId)} in parents`,
        `name contains ${queryValue(BACKUP_PREFIX)}`,
        'trashed = false',
      ].join(' and ');
      const result = await json(`${API}/files?${new URLSearchParams({ q, pageSize: '100', fields: `files(${FIELDS})` })}`);
      const backups = (result.files ?? []).sort((a, b) =>
        String(b.createdTime ?? '').localeCompare(String(a.createdTime ?? '')) ||
        String(b.name).localeCompare(String(a.name)));
      for (const stale of backups.slice(maxBackups)) {
        await request(`${API}/files/${stale.id}`, { method: 'DELETE' });
      }
      return created;
    });
  },

  createJsonFile(folderId, name, snapshot) {
    const boundary = `ck${crypto.randomUUID()}`;
    const part = (data, type) =>
      `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\n\r\n${JSON.stringify(data)}\r\n`;
    return json(`${UPLOAD}/files?uploadType=multipart&fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: `${part({ name, parents: [folderId], mimeType: 'application/json' }, 'application/json')}${part(snapshot, 'application/json')}--${boundary}--`,
    });
  },

  updateDataFile(id, snapshot) {
    return json(`${UPLOAD}/files/${id}?uploadType=media&fields=${FIELDS}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(snapshot),
    });
  },
};
