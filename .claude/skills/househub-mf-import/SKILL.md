---
name: househub-mf-import
description: マネーフォワード ME から指定月の入出金明細 CSV を Claude in Chrome で取得し、本番の HouseHub（お金 → 共用口座の入出金）に取り込んで、件数・重複・mf_imported_at を確認する手順。「11月分のMFを取り込んで」「マネーフォワードの明細を連携して」「MFのCSVを取ってきて」など、MF の明細の取得・取り込みを頼まれたときに使う。
---

# マネーフォワードの明細を取得して HouseHub に取り込む

対象月を `YYYY-MM` とする（例: 2026-11）。頼まれた月がはっきりしないときは、前月とみなして進め、報告でそう伝える。

## 守ること
- **ログインは利用者がする。** パスワードの入力、ログインボタンを押すこと、Google/Apple でのサインインはしない。ログイン画面が出たら「開いたタブでログインしてください」と頼んで待つ。
- 本番の HouseHub に保存する「取り込む」は、利用者が取り込みまで頼んでいるときだけ押す。CSV の取得だけを頼まれたときは、プレビューを見せて確認を取る。
- CSV は個人データ。リポジトリに置かない・コミットしない。作業用コピーは scratchpad に置き、終わったら消す。
- ブラウザは Claude in Chrome（`mcp__claude-in-chrome__*`）を使う。利用者の MF のログインはこちらに残っている。使い始める前に `anthropic-skills:chrome-browser` スキルを読み、ツールは ToolSearch でまとめて読み込む（`file_upload`・`form_input`・`find`・`get_page_text` も一緒に）。

## 1. 取り込み前の状態を本番DBで見る（読むだけ）
Supabase プロジェクト `fhlskaiixzwfjuuoetuf` で:
```sql
select count(*) n, count(distinct mf_id) uniq from transactions
 where date >= 'YYYY-MM-01' and date < '翌月-01';
select value from settings where key = 'mf_imported_at';
```
すでに入っていても、取り込み直しは `mf_id` をキーにした上書きなので重複しない。

## 2. CSV を取得する
1. 新しいタブで `https://moneyforward.com/cf` を開く。`id.moneyforward.com` のログイン画面に移ったら、利用者にログインを頼んで止まる。
2. ログイン後、そのタブで次の URL を開くと、すぐにダウンロードされる（ページは開かない）。
   `https://moneyforward.com/cf/csv?from=YYYY%2FMM%2F01&month=M&year=YYYY`
   （`month` は先頭の0なし。例: 2026年11月 → `from=2026%2F11%2F01&month=11&year=2026`）
   URL の形が変わっていたら、家計簿ページの「CSVファイル」リンクの `href` を `find`/`read_page` で確かめる。
3. 保存先は `%USERPROFILE%\Downloads`。ファイル名は本来 `収入・支出詳細_YYYY-MM-01_YYYY-MM-末日.csv` だが、**先頭が文字化けして `_` の並びになる**。末尾 `_YYYY-MM-01_YYYY-MM-*.csv` で探す。

## 3. 中身を確かめる
- 文字コードは cp932。見出しは `計算対象,日付,内容,金額（円）,保有金融機関,大項目,中項目,メモ,振替,ID`。
- `python -I` で件数、日付の範囲、`ID` の重複がないことを見る（スクリプトは scratchpad に置き、CSV のパスは引数で渡す）。
- アップロード用に、scratchpad の新しいフォルダへ正しい名前でコピーする（例: `scratchpad\mfcsv\収入・支出詳細_YYYY-MM-01_YYYY-MM-末日.csv`）。Downloads の化けた名前のままだと扱いにくいため。

## 4. HouseHub に取り込む
1. そのタブで `https://househub-70o.pages.dev/#/flow/ext/YYYY-MM` を開く（共通アカウントでログイン済みのはず。ログイン画面なら利用者に頼む）。
2. `find` で file-input「マネーフォワードの CSV ファイル」を探し、`file_upload` でコピーした CSV を渡す。ボタンはクリックしない（ファイル選択ダイアログが開いて操作できなくなる）。
3. 2秒ほど待ってから `get_page_text` でプレビューを読む:
   `YYYY-MM-DD〜YYYY-MM-DD：追加 N件（うち契約に自動でひも付け N件）、更新 N件、対象外 N件`
   ほかに「入金として記録: N件」や「対象外の金融機関」が出ることがある。対象外の金融機関があれば報告に書く。
4. プレビューの下の button「取り込む」（file-input の近くのもの。上部の「取り込む」リンクとは別）を押す。

## 5. 結果を本番DBで確かめて報告する
```sql
select
 (select count(*) from transactions where date >= 'YYYY-MM-01' and date < '翌月-01') n,
 (select count(distinct mf_id) from transactions where date >= 'YYYY-MM-01' and date < '翌月-01') uniq,
 (select count(*) from (select mf_id from transactions group by mf_id having count(*) > 1) d) dup_all,
 (select value from settings where key = 'mf_imported_at') mf_at;
```
報告すること: 件数（CSV の件数、追加件数との一致）、重複 0、`mf_imported_at` の前後、契約へのひも付け件数・入金の記録件数、画面の月の集計（入金・出金）。

## 6. 後片付け
- scratchpad の作業用コピーを消す。作ったタブは `tabs_close_mcp` で閉じる。
- 次のことを利用者に伝える。
  - MF にはログインしたままになっていること。
  - Downloads に CSV が残っていること（化けた名前）。
- リポジトリで `git status` を見て、何も増えていないことを確かめる。

銀行の残高も取り込むときは `househub-bank-import` スキル。
