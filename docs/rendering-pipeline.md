# レンダリングの仕組み

ドライブ上の Markdown テキストが画面に出るまでの流れ。
処理はすべて `src/JavaScript.html` の `renderMarkdown()` から始まる。

---

## 全体の流れ

```mermaid
flowchart TD
    A["apiGetDocument で<br/>Markdown 本文を取得"] --> B["フロントマターを除去"]
    B --> C["marked.parse()<br/>カスタムレンダラ付き"]
    C --> D["DOMPurify.sanitize()"]
    D --> E["innerHTML で DOM に挿入"]
    E --> F["見出しに id を付与"]
    E --> G["画像を data URI に差し替え"]
    E --> H["リンクを配線"]
    E --> I["Mermaid を描画"]

    G -.->|"apiResolveAssets<br/>（1 往復）"| S1[("サーバ")]
    H -.->|"apiResolveLinks<br/>（1 往復）"| S1
```

F〜I は互いに独立しているので、順序は問わない。
G と H はそれぞれサーバへ 1 往復するが、**並行して**走る。

---

## 1. フロントマターの除去

先頭の YAML ブロックは表示しない。

```js
function stripFrontMatter(text) {
  return String(text || '').replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}
```

先頭の BOM を許容しているのは、Windows で書かれた `.md` に
BOM が付くことがあるため。BOM が残っていると `---` が行頭と
みなされず、フロントマターが本文に出てしまう。

---

## 2. marked のカスタムレンダラ

marked の既定動作を 2 か所だけ差し替えている。

### コードブロック

```mermaid
flowchart LR
    A["コードフェンス<br/>（言語指定あり）"] --> B{"lang は<br/>mermaid?"}
    B -->|Yes| C["&lt;pre class='mermaid'&gt;<br/>ソースをそのまま"]
    B -->|No| D{"hljs が<br/>その言語を知っている?"}
    D -->|Yes| E["hljs.highlight() で<br/>色付け済み HTML"]
    D -->|No| F["エスケープのみ"]
```

`mermaid` の場合だけ `<code>` を経由せず `<pre class="mermaid">` を出す。
Mermaid はこのクラスの要素を探して中身を図に置き換えるため、
ソーステキストが素のまま入っている必要がある。

```js
if (lang.toLowerCase() === 'mermaid') {
  return '<pre class="mermaid">' + escapeHtml(text) + '</pre>';
}
```

### 画像

**ここがこのアプリで一番重要な工夫**。

```js
if (/^(https?:|data:)/i.test(href)) {
  return '<img src="' + escapeHtml(href) + '"' + attrs + '>';
}
return '<img data-drive-src="' + escapeHtml(href) + '"' + attrs + '>';
```

ドライブ上の相対パス（`./img/a.png` など）は `src` ではなく
`data-drive-src` 属性に入れて出力する。理由は次のとおり。

`src="./img/a.png"` のまま DOM に入れると、ブラウザは
`https://xxx.googleusercontent.com/userCodeAppPanel/img/a.png` を
取りに行って 404 になる。あとから `src` を書き換えても、
**一瞬「壊れた画像」アイコンが出てしまう**うえ、無駄なリクエストも飛ぶ。

`src` が存在しなければブラウザは何も読み込まないので、
data URI が揃うまで静かに待てる。

### marked のバージョン差の吸収

marked は v13 前後でレンダラの呼び出し方が変わり、
個別引数（`code, lang, escaped`）からトークンオブジェクト
（`{text, lang, escaped}`）になった。CDN から `@15` を読んでいるが、
将来の差し替えで壊れないよう両方を受けられるようにしてある。

```js
function asToken(first, second, keys) {
  if (first && typeof first === 'object') return first;   // 新しい形式
  var token = {};
  token[keys[0]] = first;
  token[keys[1]] = second;
  return token;
}
```

---

## 3. サニタイズ

marked は HTML をそのまま通すので、Markdown に `<script>` が
書かれていれば出力にも残る。自分のドライブのファイルとはいえ、
外部から受け取った `.md` を開く可能性もあるため
DOMPurify を必ず通す。

```js
var clean = DOMPurify.sanitize(html, {
  ADD_ATTR: ['data-drive-src', 'target'],
  ADD_TAGS: ['details', 'summary']
});
```

`details` / `summary` を明示的に許可しているのは、
折りたたみ記法をドキュメントで使えるようにするため。

---

## 4. 画像の差し替え

```mermaid
sequenceDiagram
    participant C as クライアント
    participant S as apiResolveAssets
    participant D as ドライブ

    C->>C: img[data-drive-src] を集める
    C->>C: パスを重複除去
    C->>S: (fileId, ["./img/a.png", "b.png"])
    loop 各パス
        S->>S: resolveRelativePath_()
        S->>D: getBlob()
        alt 3MB 以下
            S->>S: Base64 エンコード
        else 超過
            S->>S: {ok:false, error:"サイズが大きすぎます"}
        end
    end
    S-->>C: {path: {ok, dataUri}} のマップ
    C->>C: 成功 → src に代入
    C->>C: 失敗 → プレースホルダに置換
```

同じ画像を複数回参照していても、サーバに送るパスは重複除去する。
サーバ側も `resolveAssets_()` の中で同一パスを 1 回しか処理しない。

失敗した画像は消さずに、理由付きのプレースホルダを出す。

```
🖼 ./img/missing.png — ファイルが見つかりません
🖼 ./img/huge.jpg — サイズが大きすぎます (8.2MB / 上限 3MB)
```

黙って消えるより、何が起きたかが分かるほうが直しやすいため。

---

## 5. リンクの配線

`<a>` は 3 種類に振り分ける。

| href | 扱い |
| --- | --- |
| `https:` / `mailto:` / `tel:` | `target="_blank" rel="noopener noreferrer"` を付ける |
| `#anchor` | クリックで該当見出しへスムーススクロール |
| `*.md` / `*.markdown` | サーバで ID を引き、アプリ内遷移 |
| それ以外 | 何もしない（クリックしても遷移しない） |

`.md` リンクは、まずページ内の全リンクを集めてから
`apiResolveLinks` に**一括で**投げる。解決できたものだけ
クリックハンドラを付け、`location.hash` を書き換えて遷移する。

```js
item.anchor.addEventListener('click', function (event) {
  event.preventDefault();
  navigateToDoc(targetId);
});
```

ハッシュを変えるだけなので、遷移後にブラウザの戻るで
元のドキュメントに帰れる。

解決できなかったリンクは `title` 属性に理由を入れるだけで、
見た目は普通のリンクのまま残す（クリックしても何も起きない）。

### 見出しの id

marked v13 以降は見出しに自動で `id` を振らなくなったため、
挿入後に自前で付けている。

```js
function slugify(text) {
  return String(text).trim().toLowerCase()
    .replace(/[\s]+/g, '-')
    .replace(/[^\w぀-ヿ㐀-鿿\-]/g, '');
}
```

ひらがな・カタカナ（U+3040–U+30FF）と CJK 統合漢字（U+3400–U+9FFF）を
残しているので、`## 設計方針` → `id="設計方針"` になり、
日本語の見出しにもアンカーが張れる。同名の見出しには
`-2`, `-3` と連番を付けて衝突を避ける。

---

## 6. Mermaid の描画

Mermaid 11 は ESM でしか配布されていないため、
`<script type="module">` で読み込む必要がある。ところが module script は
**body 末尾の通常スクリプトより後に実行される**ので、
アプリ側のコードから `window.mermaid` を直接参照できない。

そこで読み込み完了をイベントで通知し、Promise で待つ。

```mermaid
sequenceDiagram
    participant H as Index.html
    participant J as JavaScript.html
    participant M as mermaid (ESM)

    Note over H,J: HTML パース完了
    J->>J: mermaidReady = new Promise(...)
    J->>J: 'mermaid-ready' を購読
    Note over M: module script はここで実行
    M->>M: mermaid.initialize()
    M->>H: window.mermaid = mermaid
    M->>J: dispatchEvent('mermaid-ready')
    J->>J: Promise が resolve
```

```js
var mermaidReady = new Promise(function (resolve) {
  if (window.mermaid) { resolve(window.mermaid); return; }
  window.addEventListener('mermaid-ready', function () { resolve(window.mermaid); }, { once: true });
  setTimeout(function () { resolve(window.mermaid || null); }, 15000);
});
```

購読を**同期的に**登録するのが要点。イベントが発火するのは
必ずこの後なので、取りこぼしはない。15 秒のタイムアウトは、
CDN に届かない環境で永久に待たないための保険。

描画は `pre.mermaid` を明示的に渡して行う。

```js
mermaid.run({ nodes: nodes, suppressErrors: true });
```

`startOnLoad: false` にして自動実行を切っているのは、
SPA では「ページ読み込み時」に描画対象が存在しないため。
ドキュメントを開くたびに、そのとき挿入したノードだけを渡す。

`suppressErrors: true` により、1 つの図に文法ミスがあっても
他の図と本文の表示は続く。

### 描画前のちらつき対策

`pre.mermaid` は描画されるまでソースコードが素のまま見えてしまう。
CSS で文字色を透明にし、Mermaid が処理を終えて
`data-processed="true"` を付けた時点で表示に戻す。

```css
.markdown-body pre.mermaid { color: transparent; }
.markdown-body pre.mermaid[data-processed="true"] { color: inherit; }
```

`display: none` を使わないのは、Mermaid が図の幅を測るために
要素がレイアウトされている必要があるため。

---

## エラーの見せ方

| 失敗した箇所 | 画面 |
| --- | --- |
| 本文の取得 | 本文エリアに赤字でメッセージ |
| Markdown の解析 | 同上 |
| 画像 1 枚の解決 | その画像だけプレースホルダ、本文は表示 |
| リンクの解決 | リンクが効かないだけ、本文は表示 |
| Mermaid 1 図の描画 | その図だけエラー枠、本文は表示 |
| Mermaid 本体の読み込み | 全図がエラー枠、本文は表示 |

**部分的な失敗で全体を落とさない**方針で統一している。
ドキュメントの一部が読めないことより、何も読めないことのほうが困るため。
