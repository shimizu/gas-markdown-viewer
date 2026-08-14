# システム構成図

Markdown Viewer の実行環境、コンポーネント、データの保存先を図で俯瞰する。
個々の処理の詳細は [アーキテクチャ](./architecture.md)、
[レンダリングの仕組み](./rendering-pipeline.md)、
[パス解決の仕組み](./path-resolution.md) を参照。

---

## 実行時の全体構成

```mermaid
flowchart LR
    User([利用者])

    subgraph Browser["ブラウザ"]
        Iframe["GAS サンドボックス iframe"]
        Router["ハッシュルーター<br/>フォルダ・文書の画面遷移"]
        Renderer["Markdown レンダラー<br/>サニタイズ・画像・リンク・図"]
        Memory[("画面内メモリ<br/>一覧キャッシュ / renderToken")]

        Iframe --> Router
        Router --> Renderer
        Router <--> Memory
        Renderer <--> Memory
    end

    subgraph Google["Google 側"]
        subgraph GAS["Google Apps Script Web アプリ"]
            Entry["Code.gs<br/>doGet / 公開 API / エラー変換"]
            Service["DriveService.gs<br/>走査 / パス解決 / data URI 化"]
            Props[("Script Properties<br/>ROOT_FOLDER_ID")]
            Cache[("User Cache<br/>パス → ファイル ID<br/>TTL 5 分")]

            Entry --> Service
            Service <--> Props
            Service <--> Cache
        end

        Drive[("Google Drive<br/>マークダウン/ 配下")]
        Service -->|"DriveApp / 読み取り専用"| Drive
    end

    CDN["jsDelivr CDN<br/>marked / DOMPurify<br/>highlight.js / Mermaid"]

    User -->|"Web アプリ URL を開く"| Entry
    Entry -->|"HtmlService で HTML を返す"| Iframe
    Iframe -->|"ライブラリを取得"| CDN
    Router -->|"google.script.run"| Entry
    Renderer -->|"google.script.run"| Entry
```

初回アクセスだけは `doGet()` が `Index.html` に CSS と JavaScript の
部分ファイルを差し込み、完成した HTML を返す。起動後はページ全体を
再読み込みせず、`google.script.run` 経由で 4 本の API を呼び出す。

図中のアプリ側の保存領域は、画面内メモリ、一時キャッシュ、設定値だけである。
このアプリは Drive のファイルを更新せず、OAuth スコープも
`drive.readonly` のみを使う。

---

## コンポーネント間の接続

```mermaid
flowchart TB
    subgraph Client["クライアント: GAS が配信する HTML"]
        Index["Index.html<br/>DOM 骨格 / CDN 宣言"]
        Style["Stylesheet.html<br/>画面・本文スタイル"]
        Script["JavaScript.html<br/>状態 / ルーティング / 描画"]
        Marked["marked<br/>Markdown → HTML"]
        Purify["DOMPurify<br/>HTML サニタイズ"]
        Highlight["highlight.js<br/>コード強調"]
        Mermaid["Mermaid<br/>mermaid フェンス描画"]

        Index -->|"include"| Style
        Index -->|"include"| Script
        Script --> Marked
        Marked --> Purify
        Script --> Highlight
        Script --> Mermaid
    end

    subgraph Server["サーバ: Apps Script V8"]
        Code["Code.gs"]
        Guard["guard_<br/>例外 → error 応答"]
        DriveService["DriveService.gs"]

        Code --> Guard
        Guard --> DriveService
    end

    Script -->|"apiListFolder"| Code
    Script -->|"apiGetDocument"| Code
    Script -->|"apiResolveAssets"| Code
    Script -->|"apiResolveLinks"| Code
```

`Code.gs` はクライアントに公開する境界、`DriveService.gs` は Drive に
依存する処理の実体である。末尾が `_` のサーバ関数は内部関数として扱い、
クライアントからは `api*` の 4 関数だけを呼ぶ。

| クライアントの目的 | 公開 API | サーバ内部の主な処理 | 戻り値の利用先 |
| --- | --- | --- | --- |
| フォルダを表示 | `apiListFolder` | ルート配下チェック、子要素列挙、パンくず生成 | サイドバー、パンくず |
| 文書を開く | `apiGetDocument` | `.md` 判定、UTF-8 本文取得、パンくず生成 | Markdown レンダラー |
| Drive 内画像を表示 | `apiResolveAssets` | 相対パス解決、サイズ検査、Base64 data URI 化 | `<img src>` |
| `.md` リンクで移動 | `apiResolveLinks` | 相対パス解決、ファイル ID 取得 | `#/d/<fileId>` |

---

## 文書を開くときのデータフロー

```mermaid
sequenceDiagram
    actor U as 利用者
    participant R as ハッシュルーター
    participant A as Code.gs API
    participant S as DriveService.gs
    participant D as Google Drive
    participant V as Markdown レンダラー

    U->>R: Markdown ファイルを選択
    R->>R: location.hash = #/d/fileId
    R->>A: apiGetDocument(fileId)
    A->>S: getDocument_(fileId)
    S->>D: メタ情報と Blob を取得
    D-->>S: Markdown 本文
    S-->>A: 文書 + パンくず
    A-->>R: 応答
    R->>V: renderMarkdown(doc, token)
    V->>V: marked → DOMPurify → DOM

    par 画像を解決
        V->>A: apiResolveAssets(fileId, paths)
        A->>S: resolveAssets_()
        S->>D: 画像 Blob を取得
        D-->>S: Blob
        S-->>V: data URI のマップ
    and Markdown リンクを解決
        V->>A: apiResolveLinks(fileId, paths)
        A->>S: resolveLinks_()
        S->>D: リンク先を検索
        D-->>S: ファイル ID
        S-->>V: ID のマップ
    and Mermaid を描画
        V->>V: mermaid.run()
    end

    V-->>U: 完成した文書を表示
```

本文を DOM に入れた後、画像解決、文書リンク解決、Mermaid 描画は独立して
進む。別ページへの遷移が先に起きた場合は、描画開始時にクロージャへ保持した
`renderToken` と現在値を比較し、古い画面向けの更新を破棄する。

---

## 境界と設定値

```mermaid
flowchart LR
    Manifest["appsscript.json<br/>MYSELF / USER_DEPLOYING<br/>drive.readonly"]
    Deployment["GAS Web アプリ<br/>デプロイ"]
    Properties["Script Properties<br/>ROOT_FOLDER_ID"]
    Default["Drive 直下<br/>マークダウン/ を名前検索"]
    Scope["閲覧可能範囲<br/>解決したルートの子孫のみ"]

    Manifest --> Deployment
    Properties -->|"設定あり: ID を優先"| Scope
    Default -->|"設定なし: 初回に ID を保存"| Properties
    Deployment --> Scope
```

| 境界 | 実装 | 意味 |
| --- | --- | --- |
| Web アプリの利用者 | `webapp.access: MYSELF` | デプロイした本人だけが利用できる |
| Drive の権限 | `drive.readonly` | 読み取りだけを認可し、更新・削除しない |
| 表示対象 | `buildBreadcrumb_()` | 解決したルートフォルダの子孫だけを許可する |
| 親階層検査の上限 | `MAX_DEPTH = 20` | パンくず生成とルート配下チェックを無制限にしない |
| 名前検索の上限 | `MAX_SEARCH_FOLDERS = 200` | フォールバック走査を無制限にしない |
| 画像サイズの上限 | `MAX_ASSET_BYTES = 3 MB` | data URI の巨大化を防ぐ |

この図は現在の `src/appsscript.json` と `src/DriveService.gs` の既定値を
示している。ルートフォルダだけは Script Properties で差し替えられる。
