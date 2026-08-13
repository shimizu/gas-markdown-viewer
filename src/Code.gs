/**
 * Google ドライブ Markdown ビューア — Web アプリのエントリポイントと
 * クライアント (google.script.run) 向け API。
 *
 * API はいずれも例外を投げず {error: string} を返す。クライアント側で
 * そのまま画面に出せるようにするため。
 */

const APP_TITLE = 'Markdown Viewer';


/** Web アプリのエントリポイント */
function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle(APP_TITLE)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}


/** HTML テンプレートから部分ファイルを読み込むヘルパー */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}


/**
 * フォルダの中身を一覧する。
 * @param {?string} folderId null なら ルートフォルダ
 */
function apiListFolder(folderId) {
  return guard_(function () {
    return listFolder_(folderId || null);
  });
}


/**
 * Markdown ファイルの本文を取得する。
 * @param {string} fileId
 */
function apiGetDocument(fileId) {
  return guard_(function () {
    if (!fileId) throw new Error('ファイル ID が指定されていません。');
    return getDocument_(fileId);
  });
}


/**
 * Markdown 内の画像の相対パスを data URI に解決する。
 * @param {string} fileId 基準となる Markdown ファイル
 * @param {!Array<string>} paths
 */
function apiResolveAssets(fileId, paths) {
  return guard_(function () {
    if (!paths || paths.length === 0) return { assets: {} };
    return { assets: resolveAssets_(fileId, paths) };
  });
}


/**
 * Markdown 内の相対 .md リンクをファイル ID に解決する。
 * @param {string} fileId 基準となる Markdown ファイル
 * @param {!Array<string>} paths
 */
function apiResolveLinks(fileId, paths) {
  return guard_(function () {
    if (!paths || paths.length === 0) return { links: {} };
    return { links: resolveLinks_(fileId, paths) };
  });
}


/**
 * 例外を {error} に変換する共通ラッパー。
 * @param {function(): !Object} fn
 * @return {!Object}
 */
function guard_(fn) {
  try {
    return fn();
  } catch (e) {
    console.error(e && e.stack ? e.stack : e);
    return { error: String((e && e.message) || e) };
  }
}


/**
 * 設定確認用。GAS エディタから直接実行して、ルートフォルダが正しく
 * 解決できているかログで確かめる。
 */
function checkSetup() {
  const folder = getRootFolder_();
  console.log('ルートフォルダ: %s (%s)', folder.getName(), folder.getId());
  const listing = listFolder_(null);
  console.log('フォルダ %s 件 / Markdown %s 件',
    listing.folders.length, listing.files.length);
}
