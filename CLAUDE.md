# 家の管理ハブ(home-hub)

ツール共通の決まりは `../CLAUDE.md`、全プロジェクト共通の方針は `~/.claude/CLAUDE.md`。

## 概要
- 家のこと(口座・カード・契約・書類/家電・在庫・家事・家計)の入口になる Web アプリ(PWA)。利用者は家族2人、共通アカウント1つ
- 要件は `docs/requirements.md`

## 現在の状態
- **本番運用中。** 公開は Cloudflare Pages(https://househub-70o.pages.dev)、DB は Supabase プロジェクト `fhlskaiixzwfjuuoetuf`
- 反映の流れ: `main` に push すると GitHub Actions(`.github/workflows/test.yml`)がテストし、通れば `web/` を自動で公開する。`supabase/schema.sql` を変えたときは、画面より**先に**本番DBへ反映する(`docs/setup.md`)
- 画面を変えたら `web/sw.js` の `CACHE` と `web/js/app.js` の `APP_VERSION` を同じ番号に上げる(`tests/unit/version.test.mjs` が確かめる)
- この PC には PostgreSQL が無いので、DB のテスト(`tests/sql/run.sh`)は main 以外のブランチに push して GitHub Actions で走らせる(main 以外では公開されない)
- GitHub への push は、コミットの作者を `abcxyz2212000-create <350591672+abcxyz2212000-create@users.noreply.github.com>` にする(個人のメールアドレスでは GitHub に拒否される)
- 月ごとの MF の明細・銀行残高の取り込みは、スキル `househub-mf-import` / `househub-bank-import`

## 個人データ(最重要)
- フォルダ直下の PDF・xlsx(家計管理・口座入金・タスクリスト・年別の書類)は個人データ。`.gitignore` で除外している。リモート(GitHub)があるので、コミット前に必ず `git status` で対象を確認する
- パスワード・暗証番号・カード番号の全桁はアプリに保存しない(カード番号・会員番号は下4桁のみ)
- 口座番号は全桁を保存し、画面では伏せ字で表示する(振込先として使うため。README の方針と同じ)
