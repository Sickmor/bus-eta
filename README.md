# 快車：巴士港鐵到站

手機網站。打開即顯示附近巴士、小巴、港鐵最快到站時間；輸入目的地，按實時等車時間推薦最快直達路線。

- 數據：DATA.GOV.HK（九巴／龍運、城巴、專線小巴、新大嶼山巴士、港鐵）
- 每 15 秒自動更新，每秒倒數
- 計直達同一次轉車路線（第二程用預計班次）
- 搭車時間為估算
- 「帶我去」用 Google Maps 步行導航；地圖由地政總署提供

## 更新車站資料

```
cd tools
python3 fetch.py kmb; python3 fetch.py ctb; python3 fetch.py gmb; python3 fetch.py nlb
python3 build.py   # 輸出 site/data.json，複製去 repository 根目錄
```
