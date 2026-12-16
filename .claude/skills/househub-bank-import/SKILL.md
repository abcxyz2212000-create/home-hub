---
name: househub-bank-import
description: 楽天銀行（共用口座）から指定月の入出金明細 CSV を Claude in Chrome で取得し、本番の HouseHub（お金 → 残高）に日ごとの残高として取り込んで、日数・重複・bank_imported_at を確認する手順。「銀行の残高を取り込んで」「楽天銀行の明細を取ってきて」など、銀行残高の取得・取り込みを頼まれたときに使う。
---

# 楽天銀行の残高を取得して HouseHub に取り込む

対象月を `YYYY-MM` とする（例: 2026-11）。頼まれた月がはっきりしないときは前月とみなして進め、報告でそう伝える。HouseHub が保存するのは**日ごとの終わりの残高だけ**（明細そのものは MF のものを使う）。

## 守ること
- **ログインは利用者がする。** ログイン画面ではブラウザがユーザーIDとパスワードを自動入力していることがあるが、ログインボタンは押さない。追加認証も含めて利用者に頼み、「ログインした」と言われるまで待つ。
- 本番の HouseHub に保存する「取り込む」は、利用者が取り込みまで頼んでいるときだけ押す。CSV の取得だけを頼まれたときは、プレビューを見せて確認を取る。
- 振込・設定変更など、明細の照会とダウンロード以外の操作を楽天銀行でしない。
- CSV は個人データ。リポジトリに置かない・コミットしない。作業用コピーは scratchpad に置き、終わったら消す。
- ブラウザは Claude in Chrome（`mcp__claude-in-chrome__*`）を使う。使い始める前に `anthropic-skills:chrome-browser` スキルを読み、ツールは ToolSearch でまとめて読み込む（`file_upload`・`form_input`・`find`・`get_page_text`・`browser_batch` も一緒に）。

## 1. 取り込み前の状態を本番DBで見る（読むだけ）
Supabase プロジェクト `fhlskaiixzwfjuuoetuf` で:
```sql
select date::text, balance from account_balances where date >= 'YYYY-MM-01' and date < '翌月-01' order by date;
select value from settings where key = 'bank_imported_at';
```
すでに入っていても、口座と日付をキーにした上書きなので重複しない。

## 2. CSV を取得する
1. 新しいタブで `https://fes.rakuten-bank.co.jp/MS/main/RbS?CurrentPageID=START&&COMMAND=LOGIN` を開き、利用者にログインを頼んで止まる。
2. ログイン後、`find` でリンク「入出金明細」を探して押す。
3. 照会期間の textbox が2つある（placeholder が「例 YYYY/MM/DD」。1つ目が開始日、2つ目が終了日）。
   - **キー入力（type）では値が入らない**（カレンダーが開くだけ）。`Escape` でカレンダーを閉じてから、`form_input` で `YYYY/MM/01` と `YYYY/MM/末日` を入れる。
   - `zoom` で2つの欄に日付が入ったことを確かめる。
4. リンク「CSV形式でダウンロード」を押す。照会期間が24か月以内なら、その場でダウンロードされる（それより前の期間は「ダウンロード依頼」になり、準備ができてから取得する方式）。
5. 保存先は `%USERPROFILE%\Downloads`、ファイル名は `RB-torihikimeisai.csv`（同じ名前があると `RB-torihikimeisai (1).csv` など）。更新日時が一番新しいものを使う。

## 3. 中身を確かめる
- 文字コードは cp932。見出しは `取引日,入出金(円),取引後残高(円),入出金内容`、取引日は `YYYYMMDD`。
- `python -I` で、行数・日付が対象月の中にあることを見る（スクリプトは scratchpad に置き、CSV のパスは引数で渡す）。取り込まれるのは、取引のあった日ごとの最後の行の残高。
- アップロード用に、scratchpad の新しいフォルダへコピーする（例: `scratchpad\bankcsv\RB-torihikimeisai_YYYY-MM.csv`）。
- 報告や会話に、入出金内容の個人名・口座番号を書き写さない。

## 4. HouseHub に取り込む
1. そのタブで `https://househub-70o.pages.dev/#/flow/ext/YYYY-MM` を開く（共通アカウントでログイン済みのはず。ログイン画面なら利用者に頼む）。
2. `find` で file-input「銀行の取引明細の CSV ファイル」を探し、`file_upload` でコピーした CSV を渡す。ボタンはクリックしない（ファイル選択ダイアログが開いて操作できなくなる）。
3. 2秒ほど待ってからプレビューを読む:
   `YYYY/MM/DD〜YYYY/MM/DD：N日分の残高（最新 N円）`
4. そのすぐ下の button「取り込む」を押す（上部の「取り込む」リンクとは別。MF のプレビューが出ていない状態なら、見つかる「取り込む」ボタンはこれ1つ）。
5. **取り込み後の残高が基準（設定 → その他。初期値 100,000円）を下回ると、アプリが「共用口座の残高不足」のお知らせを全員向けに作る**（キー `lowbal:日付`、1日1件）。これはアプリの通常の動作。報告で必ず伝える。

## 5. 結果を本番DBで確かめて報告する
```sql
select
 (select json_agg(json_build_object('d', date::text, 'b', balance) order by date)
    from account_balances where date >= 'YYYY-MM-01' and date < '翌月-01') days,
 (select count(*) from (select account_id, date from account_balances group by 1, 2 having count(*) > 1) x) dup,
 (select value from settings where key = 'bank_imported_at') bank_at,
 (select json_agg(key) from notices where key like 'lowbal:YYYY-MM%') lowbal;
```
報告すること: 日数と各日の残高、重複 0、`bank_imported_at` の前後、残高不足のお知らせが出たかどうか。

## 6. 後片付け
- scratchpad の作業用コピーを消す。作ったタブは `tabs_close_mcp` で閉じる。
- 次のことを利用者に伝える。
  - 楽天銀行にはログインしたままなので、必要ならご自身でログアウトしてほしいこと。
  - Downloads に CSV が残っていること。
- リポジトリで `git status` を見て、何も増えていないことを確かめる。

MF の明細も取り込むときは `househub-mf-import` スキル（毎月のリマインドは、両方そろうと消える）。
