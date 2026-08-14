# Markdown Viewer

Google ドライブの **マイドライブ直下「マークダウン」フォルダ**にある `.md` ファイルを、
ブラウザで閲覧するための Google Apps Script Web アプリ。

- フォルダ階層をたどってファイルを選択
- [marked](https://marked.js.org/) による GFM レンダリング
- [Mermaid](https://mermaid.js.org/) による図の描画（<code>\`\`\`mermaid</code> フェンス）
- [highlight.js](https://highlightjs.org/) によるコードのシンタックスハイライト
- 同じドライブ内の画像を Base64 data URI として埋め込み表示
- 本文中の相対 `.md` リンクでアプリ内を移動
- ライト / ダークテーマ対応（自動 → ライト → ダークの 3 状態を切替、選択は保存）

## ドキュメント

| ドキュメント | 内容 |
| --- | --- |
| [システム構成図](docs/system-configuration.md) | 実行環境、コンポーネント接続、文書表示のデータフロー、権限境界 |
| [アーキテクチャ](docs/architecture.md) | 全体構成、ファイルの責務、サーバ API、状態管理、GAS の制約と設計判断 |
| [レンダリングの仕組み](docs/rendering-pipeline.md) | Markdown → HTML の変換パイプライン、Mermaid / 画像 / リンクの扱い |
| [パス解決の仕組み](docs/path-resolution.md) | 相対パスを Drive 上のファイルに対応づけるアルゴリズム |

## ファイル構成

```
markdown_viewer/
├── .clasp.json.sample   # clasp 設定のひな形（.clasp.json は Git 管理外）
├── .claspignore
├── docs/                # 解説ドキュメント
└── src/
    ├── appsscript.json  # マニフェスト（Web アプリ設定・OAuth スコープ）
    ├── Code.gs          # doGet とクライアント向け API
    ├── DriveService.gs  # Drive 走査・相対パス解決・画像取得
    ├── Index.html       # 画面骨格
    ├── Stylesheet.html  # CSS
    └── JavaScript.html  # クライアント JS
```

## セットアップ

1. マイドライブ直下に `マークダウン` フォルダを用意する。
2. [clasp](https://github.com/google/clasp) をインストールしてログインする。

   ```bash
   npm install -g @google/clasp
   clasp login
   ```

3. プロジェクトを作成する。

   ```bash
   clasp create-script --title "Markdown Viewer" --type standalone --rootDir src
   ```

   このコマンドは `src/appsscript.json` を既定値で**上書きする**ので、
   実行後に `git checkout src/appsscript.json` などで書き戻すこと。

   既存のスクリプトに紐づける場合は、`.clasp.json.sample` を `.clasp.json` に
   コピーして `scriptId` を埋める。

   ```bash
   cp .clasp.json.sample .clasp.json
   ```

4. コードを送信してデプロイする。

   ```bash
   clasp push -f
   clasp create-deployment --description "v1"
   clasp open-web-app
   ```

   初回アクセス時に認可画面が出るので許可する（ドライブの**読み取り**権限のみ）。

## 更新のしかた

同じ URL のまま反映するには、デプロイ ID を指定して再デプロイする。

```bash
clasp push -f
clasp list-deployments                          # デプロイ ID を確認
clasp create-deployment -i <deploymentId> -d "v2"
```

## Git 管理について

`.clasp.json` は `scriptId` を含むため `.gitignore` で除外している。
Web アプリの URL とデプロイ ID もリポジトリには置かないこと
（`DEPLOYMENT.md` という名前でメモを作れば `.gitignore` 済み）。

## 設定

| 項目 | 場所 | 既定値 |
| --- | --- | --- |
| ルートフォルダ名 | `src/DriveService.gs` の `ROOT_FOLDER_NAME` | `マークダウン` |
| ルートフォルダ ID | スクリプトプロパティ `ROOT_FOLDER_ID` | 名前から自動解決して保存 |
| 画像の上限サイズ | `src/DriveService.gs` の `MAX_ASSET_BYTES` | 3 MB |
| 公開範囲 | `src/appsscript.json` の `webapp.access` | `MYSELF`（自分のみ） |

別のフォルダを見たい場合は、Apps Script エディタの
「プロジェクトの設定 → スクリプト プロパティ」で `ROOT_FOLDER_ID` に
フォルダ ID を設定する（`ROOT_FOLDER_NAME` より優先される）。

## 動作確認

Apps Script エディタで `checkSetup` を実行すると、解決されたルートフォルダと
直下の件数がログに出る。サーバ側のエラーは `clasp tail-logs` で追える。

## 制限

- ルートフォルダの外にあるファイルは、ID を直接指定しても開けない。
- 画像は 3 MB を超えるとプレースホルダ表示になる（`MAX_ASSET_BYTES` で変更可）。
- 相対パスで見つからない画像・リンクは、ルートフォルダ配下をファイル名で
  検索するフォールバックが働く（探索フォルダ数の上限は 200）。
