# パス解決の仕組み

Markdown に書かれた `![](./img/a.png)` や `[別紙](../docs/other.md)` を、
Google ドライブ上の実ファイルに対応づける処理。
`src/DriveService.gs` の `resolveRelativePath_()` が担当する。

---

## なぜ難しいか

ファイルシステムなら「パスを辿る」で終わる話が、Drive では次の理由で厄介になる。

| ファイルシステム | Google ドライブ |
| --- | --- |
| パスがファイルの識別子 | **ID** が識別子。パスという概念がない |
| ディレクトリは 1 つ | ファイルは**複数の親**を持てる |
| 同名ファイルは作れない | 同じフォルダに**同名ファイルを複数**置ける |
| パス解決は O(1) に近い | 1 階層辿るたびに API 呼び出し |

つまり `./img/a.png` を解くには、
「現在のフォルダの子から `img` という名前のフォルダを探す →
その子から `a.png` を探す」という**検索を階層の数だけ繰り返す**しかない。

---

## 解決の流れ

```mermaid
flowchart TD
    START["resolveRelativePath_(baseFolder, rawPath)"] --> N["normalizePath_()<br/>クエリ・#・%エンコードを処理"]
    N --> CACHE{"キャッシュに<br/>ヒット?"}
    CACHE -->|Yes| HIT(["ファイルを返す"])
    CACHE -->|No| SPLIT["'/' で分割<br/>最後の要素 = ファイル名"]

    SPLIT --> BASE{"先頭が '/' ?"}
    BASE -->|Yes| R["ルートフォルダから開始"]
    BASE -->|No| P["Markdown の親フォルダから開始"]

    R --> WALK
    P --> WALK

    WALK["各セグメントを処理"] --> SEG{"セグメント"}
    SEG -->|"'.'"| WALK
    SEG -->|"'..'"| UP{"すでに<br/>ルート?"}
    UP -->|Yes| FAIL(["null を返す"])
    UP -->|No| PARENT["getParents()"] --> WALK
    SEG -->|"名前"| SUB{"同名の<br/>子フォルダあり?"}
    SUB -->|Yes| WALK
    SUB -->|No| FB

    WALK --> FIND{"最終フォルダに<br/>ファイル名が存在?"}
    FIND -->|Yes| SAVE["キャッシュに保存"] --> HIT
    FIND -->|No| FB["フォールバック:<br/>ルート配下を<br/>ファイル名で幅優先検索"]
    FB -->|見つかった| SAVE
    FB -->|見つからない| FAIL
```

---

## 各ステップ

### 1. 正規化

```js
function normalizePath_(rawPath) {
  let path = String(rawPath || '').trim();
  path = path.split('#')[0].split('?')[0];
  try {
    path = decodeURIComponent(path);
  } catch (e) { /* 不正なエンコードはそのまま扱う */ }
  return path.replace(/\\/g, '/');
}
```

- `?` `#` 以降を捨てる — `image.png?raw=1` のような書き方に対応
- `decodeURIComponent` — エディタが `画像 1.png` を
  `%E7%94%BB%E5%83%8F%201.png` と書き出すことがあるため。
  Drive 上の実際のファイル名はデコード後の文字列
- `\` → `/` — Windows 由来のパス区切りを吸収

`decodeURIComponent` を `try/catch` で囲んでいるのは、
`%` を含む生のファイル名（`50%off.png` など）でこの関数が
例外を投げるため。その場合は元の文字列をそのまま使う。

### 2. 基点の決定

| パスの形 | 基点 |
| --- | --- |
| `img/a.png`, `./img/a.png` | その Markdown ファイルの**親フォルダ** |
| `../shared/a.png` | 同上（`..` で 1 つ上がる） |
| `/common/a.png` | **ルートフォルダ**（`マークダウン`） |

`/` 始まりを「ルートフォルダ基点」と解釈するのは独自ルール。
Web では「サイトルート」を意味するが、このアプリでは
`マークダウン` フォルダが世界の全部なので、そこを起点にしている。

### 3. 階層を辿る

```js
for (let i = 0; i < segments.length; i++) {
  const seg = segments[i];
  if (seg === '..') {
    if (folder.getId() === rootFolder.getId()) return null;  // ルートより上には出さない
    const parents = folder.getParents();
    if (!parents.hasNext()) return null;
    folder = parents.next();
    continue;
  }
  const sub = folder.getFoldersByName(seg);
  if (!sub.hasNext()) { folder = null; break; }
  folder = sub.next();
}
```

`..` がルートに達したらそこで打ち切る。
`../../../他人のフォルダ/秘密.png` のような指定で
外へ出られないようにするため。

同名フォルダが複数ある場合は最初の 1 つを採用する
（`getFoldersByName()` はイテレータを返す）。
Drive では同名フォルダを作れてしまうが、実用上は
先頭を取れば十分と割り切っている。

### 4. フォールバック検索

階層どおりに見つからなかった場合、ルート配下を
**ファイル名だけ**で幅優先検索する。

```js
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
```

これがあるのは、**書かれたパスと実際の配置がずれることが多い**ため。

- ローカルや Colab で書いた `.md` をドライブへコピーしたが、
  画像フォルダの階層が変わっている
- Obsidian など、リンクをファイル名だけで書くツールがある
- `.md` だけ別フォルダに整理し直した

深さ優先ではなく**幅優先**にしているのは、
浅い階層にある本命を先に見つけたいから。
`MAX_SEARCH_FOLDERS = 200` で打ち切るのは、
GAS の実行時間上限（6 分）に当たらないようにする保険。

この探索は「見つからなかったとき」にしか走らないので、
パスが正しく書かれている限りコストはゼロ。

---

## キャッシュ

Drive の走査は 1 階層ごとに API 呼び出しが入るため、
解決結果を `CacheService` に 5 分間保存する。

```js
const cacheKey = 'p:' + baseFolder.getId() + ':' + path;
```

キーに**基点フォルダの ID を含める**のが要点。
`./a.png` はドキュメントごとに違うファイルを指すので、
パスだけをキーにすると別のドキュメントの画像が出てしまう。

保存するのは**ファイル ID の文字列だけ**。
`CacheService` は 1 エントリ 100KB が上限なので、
Base64 化した画像データは入らない。
逆に言えば、重い部分（階層の走査）はキャッシュでき、
残るコスト（Base64 エンコード）は毎回発生する。

キャッシュした ID が無効になっていた場合
（ファイルが削除・移動された）は、エントリを捨てて
通常の解決に戻る。

```js
const cachedId = cache.get(cacheKey);
if (cachedId) {
  try {
    return DriveApp.getFileById(cachedId);
  } catch (e) {
    cache.remove(cacheKey);
  }
}
```

---

## 画像とリンクで共通

同じ関数を画像（`resolveAssets_`）とドキュメントリンク
（`resolveLinks_`）の両方で使っている。違うのは後処理だけ。

```mermaid
flowchart LR
    A["resolveRelativePath_()"] --> B{"用途"}
    B -->|画像| C["toDataUri_()<br/>Base64 化して返す"]
    B -->|.md リンク| D["getId()<br/>ファイル ID を返す"]
```

`![](./a.png)` と `[a](./a.md)` で解決規則が食い違わないので、
「画像は出るのにリンクは切れる」といった挙動の差が生まれない。

---

## 対応しているパスの例

`マークダウン/docs/設計.md` を開いているとき:

| 記法 | 解決先 |
| --- | --- |
| `![](a.png)` | `マークダウン/docs/a.png` |
| `![](./img/a.png)` | `マークダウン/docs/img/a.png` |
| `![](../assets/a.png)` | `マークダウン/assets/a.png` |
| `![](/common/a.png)` | `マークダウン/common/a.png` |
| `![](%E7%94%BB%E5%83%8F.png)` | `マークダウン/docs/画像.png` |
| `![](img/a.png?v=2)` | `マークダウン/docs/img/a.png` |
| `![](whatever/a.png)`（存在しない階層） | ルート配下の `a.png` を検索 |
| `![](../../外/a.png)` | **解決しない**（ルートの外） |
| `![](https://example.com/a.png)` | サーバを通さず直接読み込み |
