# アーキテクチャ

Markdown Viewer は Google Apps Script (GAS) の Web アプリとして動く、
サーバ 2 ファイル・クライアント 3 ファイルの小さなアプリケーション。
ビルドツールもフレームワークも使わず、GAS が提供する `HtmlService` と
`google.script.run` だけで完結している。

- [レンダリングの仕組み](./rendering-pipeline.md) — Markdown を画面に出すまで
- [パス解決の仕組み](./path-resolution.md) — 相対パスを Drive 上のファイルに対応づける
- [システム構成図](./system-configuration.md) — 実行環境、コンポーネント、データフローと権限境界

---

## 全体像

ここでは主要な 3 層だけを示す。Script Properties、User Cache、CDN を含む
詳細な配置と接続は [システム構成図](./system-configuration.md) を参照。

```mermaid
flowchart LR
    subgraph Browser["ブラウザ (サンドボックス iframe)"]
        UI["Index.html<br/>Stylesheet.html<br/>JavaScript.html"]
        LIB["marked / DOMPurify<br/>highlight.js / Mermaid"]
        UI -.->|CDN から読み込み| LIB
    end

    subgraph GAS["Apps Script (V8 ランタイム)"]
        CODE["Code.gs<br/>doGet + API"]
        DRIVE["DriveService.gs<br/>Drive 走査・パス解決"]
        CODE --> DRIVE
    end

    DriveAPI[("Google ドライブ<br/>マークダウン/")]

    UI -->|"google.script.run"| CODE
    DRIVE -->|"DriveApp (読み取りのみ)"| DriveAPI
```

やり取りは 2 種類だけ。

1. **初回の HTML 配信** — ユーザーが Web アプリ URL を開くと `doGet()` が
   `Index.html` を組み立てて返す。ここで画面の器と CDN のライブラリが揃う。
2. **以降のデータ取得** — 画面遷移のたびに `google.script.run` で
   サーバ関数を呼び、JSON 相当のオブジェクトを受け取る。ページ全体の
   リロードは発生しない（シングルページアプリ）。

Markdown → HTML の変換は**すべてクライアント側**で行う。サーバは
「ドライブから素材を取り出す」ことだけに専念しており、marked も Mermaid も
GAS 側には存在しない。

---

## ファイルの責務

| ファイル | 層 | 責務 |
| --- | --- | --- |
| `src/appsscript.json` | 設定 | OAuth スコープ、Web アプリの公開範囲、タイムゾーン |
| `src/Code.gs` | サーバ / 入口 | `doGet()`、クライアント向け API 4 本、例外の一元処理 |
| `src/DriveService.gs` | サーバ / ドメイン | Drive の走査、相対パス解決、画像の data URI 化、アクセス制限 |
| `src/Index.html` | クライアント / 骨格 | DOM の器、CDN 読み込み、部分ファイルの差し込み |
| `src/Stylesheet.html` | クライアント / 見た目 | レイアウトと Markdown 本文のスタイル |
| `src/JavaScript.html` | クライアント / 動作 | ルーティング、サーバ呼び出し、描画パイプライン |

`Code.gs` と `DriveService.gs` を分けているのは、
**「クライアントに公開する境界」と「ドメインロジック」を分離する**ため。
`DriveService.gs` の関数はすべて末尾にアンダースコアを付けている
（`listFolder_` など）。GAS の慣習で、これらは
`google.script.run` から呼び出せない＝外部から叩けない印になる。

`Index.html` から `Stylesheet.html` / `JavaScript.html` を差し込んでいるのは、
GAS の HTML ファイルには「HTML/CSS/JS を 1 ファイルに書く」制約があるため。
`include()` ヘルパーで擬似的に分割している。

```js
// Code.gs
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}
```

```html
<!-- Index.html -->
<?!= include('Stylesheet'); ?>
```

---

## サーバ API

クライアントに公開しているのは次の 4 本だけ。

| 関数 | 引数 | 戻り値 |
| --- | --- | --- |
| `apiListFolder` | `folderId`（`null` ならルート） | フォルダとファイルの一覧＋パンくず |
| `apiGetDocument` | `fileId` | Markdown 本文＋メタ情報＋パンくず |
| `apiResolveAssets` | `fileId`, `paths[]` | 相対パス → data URI のマップ |
| `apiResolveLinks` | `fileId`, `paths[]` | 相対パス → ファイル ID のマップ |

`apiResolveAssets` と `apiResolveLinks` が**配列を受け取る**のが要点。
1 ドキュメントに画像が 10 枚あっても、サーバ往復は 1 回で済む。
GAS の `google.script.run` は 1 呼び出しあたりのオーバーヘッドが
大きい（数百 ms）ため、まとめて投げる設計にしている。

### エラーの扱い

API は例外を投げず、必ず `{ error: "メッセージ" }` を返す。

```js
// Code.gs
function guard_(fn) {
  try {
    return fn();
  } catch (e) {
    console.error(e && e.stack ? e.stack : e);
    return { error: String((e && e.message) || e) };
  }
}
```

`google.script.run` の `withFailureHandler` に渡ってくる例外は
文言が加工されて読みにくいため、意図したメッセージは正常系の戻り値に
載せて返している。クライアント側の `call()` が `{error}` を検出して
Promise を reject するので、呼び出し側から見ると通常の例外と同じに扱える。

```js
// JavaScript.html
.withSuccessHandler(function (res) {
  if (res && res.error) reject(new Error(res.error));
  else resolve(res);
})
```

---

## ルートフォルダの解決

対象は「マイドライブ直下の `マークダウン` フォルダ」だが、
フォルダ ID をハードコードしていない。

```mermaid
flowchart TD
    A["getRootFolder_()"] --> B{"スクリプトプロパティ<br/>ROOT_FOLDER_ID あり?"}
    B -->|あり| C["getFolderById()"]
    C -->|成功| OK(["ルートフォルダ"])
    C -->|失敗<br/>ID が無効| D
    B -->|なし| D["マイドライブ直下を<br/>ROOT_FOLDER_NAME で検索"]
    D -->|見つかった| E["ID をプロパティに保存"] --> OK
    D -->|見つからない| ERR(["セットアップ手順を<br/>案内する例外"])
```

初回は名前で探し、見つかった ID をスクリプトプロパティに保存する。
2 回目以降は ID 直引きになるので、フォルダ名を変えても壊れない。
逆に別のフォルダを見たい場合は、プロパティに ID を入れれば
`ROOT_FOLDER_NAME` より優先される。

---

## アクセス制限

Web アプリの公開範囲は `MYSELF`（自分のみ）だが、それとは別に
**サーバ側でもルートフォルダの外を見せない**ガードを入れている。

```js
// DriveService.gs
function buildBreadcrumb_(item, includeSelf) {
  const rootId = getRootFolder_().getId();
  // ... getParents() を最大 MAX_DEPTH 階層さかのぼる
  //     ルートに到達すればパンくずを返す
  //     到達しなければ例外
}
```

`apiGetDocument` / `apiListFolder` / `apiResolveAssets` はいずれも
入口でこの関数を通る。ID を推測して直接渡しても、
`マークダウン` フォルダの子孫でなければ弾かれる。

パンくずの生成と権限チェックを同じ関数で行っているのは、
**チェックを忘れようがない構造にする**ため。パンくずは画面に必ず出すので、
「チェックだけ書き忘れる」経路が生まれない。

OAuth スコープも `drive.readonly` に絞ってあり、
書き込み・削除の権限は最初から要求していない。

---

## クライアントの状態管理

フレームワークを使わない代わりに、状態は 5 つの変数に集約している。

```js
var rootFolderId = null;   // ルートフォルダの ID（起動時に確定）
var listingCache = {};     // folderId -> apiListFolder の結果
var currentFolderId = null;
var currentFileId = null;
var renderToken = 0;       // 描画の世代番号
```

### ルーティング

URL のハッシュだけで現在地を表す。

| ハッシュ | 表示 |
| --- | --- |
| なし | ルートフォルダ |
| `#/f/<folderId>` | そのフォルダの一覧 |
| `#/d/<fileId>` | そのドキュメント |

遷移は `location.hash` を書き換えるだけで、実際の描画は
`hashchange` イベントから始まる。こうすると
**ブラウザの戻る／進むが自動的に効く**。GAS の Web アプリは
サンドボックス iframe の中で動くが、iframe 内の履歴も
ブラウザの戻るで辿れる。

```mermaid
sequenceDiagram
    participant U as ユーザー
    participant R as ルーター
    participant S as サーバ API
    participant D as ドライブ

    U->>R: フォルダをクリック
    R->>R: location.hash = "#/f/xxx"
    Note over R: hashchange が発火
    R->>S: apiListFolder(folderId)
    S->>D: getFolders() / getFiles()
    D-->>S: 子要素
    S-->>R: {folders, files, breadcrumb}
    R->>U: サイドバーとパンくずを更新
```

### 描画の世代管理（renderToken）

サーバ呼び出しは非同期なので、応答を待つ間にユーザーが
別のファイルへ移ることがある。そのまま書き込むと
**古いドキュメントの内容が新しい画面に混ざる**。

これを防ぐため、描画を始めるたびにカウンタを進め、
コールバックの先頭で自分の世代が最新か確かめる。

```js
function showDocument(fileId) {
  var token = ++renderToken;
  call('apiGetDocument', fileId).then(function (doc) {
    if (token !== renderToken) return;   // 追い越されたので破棄
    // ...
  });
}
```

画像解決・リンク解決・Mermaid 描画といった後続の非同期処理にも
同じ `token` を引き回している。1 つのドキュメント表示で
最大 4 回の非同期境界（本文・一覧・画像・リンク）があるため、
すべてに同じガードが必要になる。

### キャッシュ

| 対象 | 場所 | 期間 | 理由 |
| --- | --- | --- | --- |
| フォルダ一覧 | クライアントの `listingCache` | ページを開いている間 | 行き来のたびに往復しない |
| パス → ファイル ID | サーバの `CacheService`（ユーザー単位） | 5 分 | Drive の走査は遅い |
| data URI 本体 | **キャッシュしない** | — | `CacheService` の 1 エントリ上限 100KB を超える |

画像そのものをキャッシュできないため、同じドキュメントを開き直すと
Base64 化はやり直しになる。ただしパス解決（フォルダを何段も辿る部分）は
キャッシュが効くので、2 回目以降は目に見えて速くなる。

---

## 制約と、そこから来た設計判断

| GAS / Drive の制約 | 設計上の対応 |
| --- | --- |
| `google.script.run` の往復が遅い | 画像・リンクを配列で一括解決する |
| `CacheService` は 1 エントリ 100KB | data URI ではなくファイル ID だけをキャッシュ |
| HTML ファイルに JS/CSS を同居させる必要がある | `include()` でファイルを分割 |
| サンドボックス iframe で動く | ハッシュルーティングで履歴を成立させる |
| 実行時間の上限（6 分） | フォールバック検索を 200 フォルダで打ち切る |
| 相対パスの画像は素直に読めない | サーバで data URI 化して埋め込む |
| Drive の非公開ファイルは URL 直リンクできない | 同上 |

最後の 2 つが、このアプリで一番手間のかかっている部分。
詳細は [レンダリングの仕組み](./rendering-pipeline.md) と
[パス解決の仕組み](./path-resolution.md) を参照。
