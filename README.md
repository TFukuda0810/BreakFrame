# モーションループ

Safariで動画を選び、動きを繰り返し確認する静的Webアプリです。

- タイムラインの両端をドラッグしてループを指定します。
- 「Frame」では範囲内をなぞり、前後のコマを確認できます。「Loop」では0.25×、0.5×、1×を切り替えます。
- 切り取り画面では枠をドラッグして移動し、右下からサイズを調整します。2本指での拡大・縮小も使えます。
- 「Save Clip」で、動画と範囲、切り取り、速度を同じブラウザに保存します。
- 「Export MP4」で時間の範囲と切り取りを反映した動画を作り、「Download MP4」または「Share or Save to Files」から持ち出せます。開き直すと、そのMP4の全体が最初のループ範囲です。

動画の処理とIndexedDBへの保存はブラウザ内で行います。サイトデータを消去するとアプリ内の保存が消えます。iPhoneの「写真」や「ファイル」に残した動画は引き続き開けます。MP4書き出しには、SafariのWebCodecsと、素材を読み込めるデコーダーおよびH.264エンコーダーが必要です。

## ローカルで開く

このフォルダで `python -m http.server 8000` を実行し、ブラウザで `http://localhost:8000/` を開きます。

## GitHub Pagesに公開する

1. GitHubでこのアプリ用の公開リポジトリを作成します。
2. このフォルダの中身をリポジトリのルートに置き、既定ブランチにコミットします。
3. GitHubの **Settings → Pages** で **Deploy from a branch** を選び、ブランチと **/(root)** を指定して保存します。
4. Pages設定画面に表示されたHTTPSのURLをiPhoneのSafariで開きます。

## 同梱ライブラリ

`mediabunny.mjs` は [Mediabunny 1.65.2](https://github.com/Vanilagy/mediabunny) の [jsDelivr ESMバンドル](https://cdn.jsdelivr.net/npm/mediabunny@1.65.2/+esm) です。MPL-2.0の全文は `mediabunny-LICENSE.txt` にあります。
