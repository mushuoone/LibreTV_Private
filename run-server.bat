@echo off
cd /d "%~dp0"
set "PORT=8080"
rem 监听所有网卡，局域网内平板/手机可直接访问
set "HOSTNAME=0.0.0.0"
set "PASSWORD=12345678"
set DEFAULT_SOURCES=[{"name":"Baofeng","url":"https://bfzy2.tv/api.php/provide/vod"},{"name":"Jinying","url":"http://jyzyapi.com/provide/vod/from/jinyingm3u8"},{"name":"Feifan","url":"https://api.ffzyapi.com/api.php/provide/vod"},{"name":"Guangsu","url":"https://api.guangsuapi.com/api.php/provide/vod"},{"name":"Huya","url":"https://www.huyaapi.com/api.php/provide/vod"},{"name":"Hongniu","url":"https://www.hongniuzy2.com/api.php/provide/vod"},{"name":"Haohua","url":"https://hhzyapi.com/api.php/provide/vod"},{"name":"Youzhi","url":"https://api.yyzy-tv.vip/inc/apijson.php"}]
set DEFAULT_LIVE_SOURCES=[{"name":"Kimentanm","url":"https://down.nigx.cn/raw.githubusercontent.com/Kimentanm/aptv/master/m3u/iptv.m3u","epg":"https://epg.aptv.app/pp.xml.gz"},{"name":"ZongheLive","url":"http://193.123.86.190:14888/TV/iptv.php","epg":"https://gitee.com/taksssss/tv/raw/main/epg/112114.xml.gz"}]
if exist "E:\node.js\node.exe" (
  "E:\node.js\node.exe" "%~dp0server.js"
) else (
  node "%~dp0server.js"
)