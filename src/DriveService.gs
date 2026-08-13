/**
 * Drive 上のフォルダ走査・パス解決・アセット取得。
 *
 * ルートフォルダ（既定: マイドライブ直下の「マークダウン」）より上には
 * 決して出られないようにガードしている。
 */

/** ルートフォルダ名。別のフォルダを見たい場合はここを変えるか、
 *  スクリプトプロパティ ROOT_FOLDER_ID に直接 ID を入れる。 */
const ROOT_FOLDER_NAME = 'マークダウン';

/** スクリプトプロパティのキー */
const PROP_ROOT_FOLDER_ID = 'ROOT_FOLDER_ID';

/** data URI 化する画像の上限バイト数。これを超えるものは表示しない。 */
const MAX_ASSET_BYTES = 3 * 1024 * 1024;

/** ルート判定・パンくず生成でさかのぼる階層の上限 */
const MAX_DEPTH = 20;

/** 名前検索フォールバックで走査するフォルダ数の上限 */
const MAX_SEARCH_FOLDERS = 200;

/** キャッシュの保持秒数 */
const CACHE_TTL_SEC = 300;


/**
 * ルートフォルダを返す。
 * スクリプトプロパティに ID があればそれを、無ければ名前で解決して保存する。
 * @return {GoogleAppsScript.Drive.Folder}
 */
function getRootFolder_() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty(PROP_ROOT_FOLDER_ID);

  if (savedId) {
    try {
      return DriveApp.getFolderById(savedId);
    } catch (e) {
      // ID が無効になっていたら名前解決にフォールバックする
      props.deleteProperty(PROP_ROOT_FOLDER_ID);
    }
  }

  const it = DriveApp.getRootFolder().getFoldersByName(ROOT_FOLDER_NAME);
  if (!it.hasNext()) {
    throw new Error(
      'マイドライブ直下に「' + ROOT_FOLDER_NAME + '」フォルダが見つかりません。\n' +
      'フォルダを作成するか、スクリプトプロパティ ' + PROP_ROOT_FOLDER_ID +
      ' に対象フォルダの ID を設定してください。');
  }

  const folder = it.next();
  props.setProperty(PROP_ROOT_FOLDER_ID, folder.getId());
  return folder;
}


/**
 * フォルダ／ファイルがルート配下にあることを確認し、パンくずを返す。
 * ルート外だった場合は例外を投げる。
 *
 * @param {GoogleAppsScript.Drive.Folder|GoogleAppsScript.Drive.File} item
 * @param {boolean} includeSelf item 自身をパンくず末尾に含めるか
 * @return {!Array<{id: string, name: string}>} ルートから順に並んだパンくず
 */
function buildBreadcrumb_(item, includeSelf) {
  const rootId = getRootFolder_().getId();
  const trail = [];

  if (item.getId() === rootId) {
    return [{ id: rootId, name: item.getName() }];
  }

  let current = item;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const parents = current.getParents();
    if (!parents.hasNext()) break;

    const parent = parents.next();
    trail.unshift({ id: parent.getId(), name: parent.getName() });

    if (parent.getId() === rootId) {
      if (includeSelf) trail.push({ id: item.getId(), name: item.getName() });
      return trail;
    }
    current = parent;
  }

  throw new Error('「' + ROOT_FOLDER_NAME + '」フォルダの外にあるため表示できません。');
}


/**
 * フォルダの中身を一覧する。
 * @param {?string} folderId null / 空なら ルートフォルダ
 * @return {{id: string, name: string, breadcrumb: !Array, folders: !Array, files: !Array}}
 */
function listFolder_(folderId) {
  const folder = folderId ? DriveApp.getFolderById(folderId) : getRootFolder_();
  const breadcrumb = buildBreadcrumb_(folder, true);

  const folders = [];
  const folderIt = folder.getFolders();
  while (folderIt.hasNext()) {
    const f = folderIt.next();
    folders.push({ id: f.getId(), name: f.getName() });
  }

  const files = [];
  const fileIt = folder.getFiles();
  while (fileIt.hasNext()) {
    const f = fileIt.next();
    if (!isMarkdownName_(f.getName())) continue;
    files.push({
      id: f.getId(),
      name: f.getName(),
      updated: formatDate_(f.getLastUpdated())
    });
  }

  folders.sort(byName_);
  files.sort(byName_);

  return {
    id: folder.getId(),
    name: folder.getName(),
    breadcrumb: breadcrumb,
    folders: folders,
    files: files
  };
}


/**
 * Markdown ファイルの本文とメタ情報を返す。
 * @param {string} fileId
 * @return {{id, name, parentId, updated, breadcrumb, markdown}}
 */
function getDocument_(fileId) {
  const file = DriveApp.getFileById(fileId);
  const breadcrumb = buildBreadcrumb_(file, true);

  if (!isMarkdownName_(file.getName())) {
    throw new Error('Markdown ファイル (.md) ではありません: ' + file.getName());
  }

  const parents = file.getParents();
  const parentId = parents.hasNext() ? parents.next().getId() : null;

  return {
    id: file.getId(),
    name: file.getName(),
    parentId: parentId,
    updated: formatDate_(file.getLastUpdated()),
    breadcrumb: breadcrumb,
    markdown: file.getBlob().getDataAsString('UTF-8')
  };
}


/**
 * Markdown 内の相対パス群を data URI に解決する。
 * @param {string} fileId 基準となる Markdown ファイルの ID
 * @param {!Array<string>} paths
 * @return {!Object<string, {ok: boolean, dataUri: (string|undefined), error: (string|undefined)}>}
 */
function resolveAssets_(fileId, paths) {
  const baseFolder = getParentFolder_(fileId);
  const result = {};

  paths.forEach(function (path) {
    if (result[path]) return; // 同一パスの重複要求は 1 回だけ処理する
    try {
      const file = resolveRelativePath_(baseFolder, path);
      if (!file) {
        result[path] = { ok: false, error: 'ファイルが見つかりません' };
        return;
      }
      result[path] = toDataUri_(file);
    } catch (e) {
      result[path] = { ok: false, error: String(e.message || e) };
    }
  });

  return result;
}


/**
 * Markdown 内の相対 .md リンクをファイル ID に解決する。
 * @param {string} fileId 基準となる Markdown ファイルの ID
 * @param {!Array<string>} paths
 * @return {!Object<string, ?string>} パス -> ファイル ID（未解決なら null）
 */
function resolveLinks_(fileId, paths) {
  const baseFolder = getParentFolder_(fileId);
  const result = {};

  paths.forEach(function (path) {
    if (path in result) return;
    try {
      const file = resolveRelativePath_(baseFolder, path);
      result[path] = file ? file.getId() : null;
    } catch (e) {
      result[path] = null;
    }
  });

  return result;
}


/**
 * ファイルの親フォルダを返す（ルート配下チェック込み）。
 * @param {string} fileId
 * @return {GoogleAppsScript.Drive.Folder}
 */
function getParentFolder_(fileId) {
  const file = DriveApp.getFileById(fileId);
  buildBreadcrumb_(file, false); // ルート配下でなければここで例外
  const parents = file.getParents();
  return parents.hasNext() ? parents.next() : getRootFolder_();
}


/**
 * Markdown からの相対パスを Drive 上のファイルに解決する。
 *
 * `./img/a.png` `../shared/a.png` `/docs/a.png`（ルート基点）に対応。
 * 階層をたどって見つからない場合は、ルート配下をベース名で幅優先検索する。
 *
 * @param {GoogleAppsScript.Drive.Folder} baseFolder
 * @param {string} rawPath
 * @return {?GoogleAppsScript.Drive.File}
 */
function resolveRelativePath_(baseFolder, rawPath) {
  const path = normalizePath_(rawPath);
  if (!path) return null;

  const cache = CacheService.getUserCache();
  const cacheKey = 'p:' + baseFolder.getId() + ':' + path;
  const cachedId = cache.get(cacheKey);
  if (cachedId) {
    try {
      return DriveApp.getFileById(cachedId);
    } catch (e) {
      cache.remove(cacheKey);
    }
  }

  const rootFolder = getRootFolder_();
  const segments = path.split('/').filter(function (s) { return s !== '' && s !== '.'; });
  if (segments.length === 0) return null;

  const fileName = segments.pop();
  let folder = path.charAt(0) === '/' ? rootFolder : baseFolder;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '..') {
      if (folder.getId() === rootFolder.getId()) return null; // ルートより上には出さない
      const parents = folder.getParents();
      if (!parents.hasNext()) return null;
      folder = parents.next();
      continue;
    }
    const sub = folder.getFoldersByName(seg);
    if (!sub.hasNext()) {
      folder = null;
      break;
    }
    folder = sub.next();
  }

  let found = null;
  if (folder) {
    const files = folder.getFilesByName(fileName);
    if (files.hasNext()) found = files.next();
  }

  // 階層どおりに見つからない場合はルート配下をファイル名で探す
  if (!found) found = searchByNameUnderRoot_(rootFolder, fileName);

  if (found) cache.put(cacheKey, found.getId(), CACHE_TTL_SEC);
  return found;
}


/**
 * ルート配下を幅優先でたどり、指定名のファイルを探す。
 * @param {GoogleAppsScript.Drive.Folder} rootFolder
 * @param {string} fileName
 * @return {?GoogleAppsScript.Drive.File}
 */
function searchByNameUnderRoot_(rootFolder, fileName) {
  const queue = [rootFolder];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_SEARCH_FOLDERS) {
    const folder = queue.shift();
    visited++;

    const files = folder.getFilesByName(fileName);
    if (files.hasNext()) return files.next();

    const subs = folder.getFolders();
    while (subs.hasNext()) queue.push(subs.next());
  }

  return null;
}


/**
 * ファイルを data URI 化する。上限を超える場合はエラーを返す。
 * @param {GoogleAppsScript.Drive.File} file
 * @return {{ok: boolean, dataUri: (string|undefined), error: (string|undefined)}}
 */
function toDataUri_(file) {
  const size = file.getSize();
  if (size > MAX_ASSET_BYTES) {
    return {
      ok: false,
      error: 'サイズが大きすぎます (' + Math.round(size / 1024 / 1024 * 10) / 10 + 'MB / 上限 ' +
        Math.round(MAX_ASSET_BYTES / 1024 / 1024) + 'MB)'
    };
  }

  const blob = file.getBlob();
  return {
    ok: true,
    dataUri: 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes())
  };
}


/**
 * URL 形式のパスを Drive 上のパスに正規化する。
 * クエリ・フラグメントを落とし、パーセントエンコードを戻す。
 * @param {string} rawPath
 * @return {string}
 */
function normalizePath_(rawPath) {
  let path = String(rawPath || '').trim();
  path = path.split('#')[0].split('?')[0];
  try {
    path = decodeURIComponent(path);
  } catch (e) {
    // 不正なエンコードはそのまま扱う
  }
  return path.replace(/\\/g, '/');
}


/** @return {boolean} 拡張子が .md / .markdown か */
function isMarkdownName_(name) {
  return /\.(md|markdown)$/i.test(name);
}


/** 名前順ソート（日本語も自然に並ぶよう localeCompare を使う） */
function byName_(a, b) {
  return a.name.localeCompare(b.name, 'ja');
}


/** @return {string} yyyy/MM/dd HH:mm 形式 */
function formatDate_(date) {
  return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy/MM/dd HH:mm');
}
