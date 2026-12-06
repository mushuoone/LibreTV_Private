@echo off
cd /d "%~dp0"
set "PORT=8080"
rem 对外由 start.js 的网关监听 0.0.0.0:8080，Next 只监听 127.0.0.1:3111
set "HOSTNAME=0.0.0.0"
set "PASSWORD=12345678"
rem 校园网到图床不通时，由云端代为取图（云端分享链接里的 sharecode 与密码）
set "CLOUD_BASE=https://libretv-library-17421.app.workbuddy.host"
set "CLOUD_SHARECODE=EJWO33F62V"
set "CLOUD_PASSWORD=12345678"
set DEFAULT_SOURCES=[{"name":"Baofeng","url":"https://bfzy2.tv/api.php/provide/vod"},{"name":"Jinying","url":"http://jyzyapi.com/provide/vod/from/jinyingm3u8"},{"name":"Feifan","url":"https://api.ffzyapi.com/api.php/provide/vod"},{"name":"Guangsu","url":"https://api.guangsuapi.com/api.php/provide/vod"},{"name":"Huya","url":"https://www.huyaapi.com/api.php/provide/vod"},{"name":"Hongniu","url":"https://www.hongniuzy2.com/api.php/provide/vod"},{"name":"Haohua","url":"https://hhzyapi.com/api.php/provide/vod"},{"name":"Youzhi","url":"https://api.yyzy-tv.vip/inc/apijson.php"}]
set DEFAULT_LIVE_SOURCES=[{"name":"Kimentanm","url":"https://down.nigx.cn/raw.githubusercontent.com/Kimentanm/aptv/master/m3u/iptv.m3u","epg":"https://epg.aptv.app/pp.xml.gz"},{"name":"ZongheLive","url":"http://193.123.86.190:14888/TV/iptv.php","epg":"https://gitee.com/taksssss/tv/raw/main/epg/112114.xml.gz"}]
if exist "E:\node.js\node.exe" (
  "E:\node.js\node.exe" "%~dp0start.js"
) else (
  node "%~dp0start.js"
)