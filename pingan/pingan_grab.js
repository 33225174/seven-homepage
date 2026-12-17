/*
平安好车主「天天油大礼」满100减50 自动抢 · Quantumult X 版
场次：每周二/周五/周六 10:00（2026-12-17 抓包证实周五有场）

两种运行模式（同一个脚本）：
1. 抓取模式（rewrite）：你在平安好车主小程序里手动点一次抢券，
   脚本自动把抢券请求（URL/请求头/加密请求体）存进 BoxJs 持久化存储。
2. 抢券模式（task）：定时任务触发，并发错峰连发 12 次（间隔 250ms），
   抢到或明确领完即停，结果弹通知。

安装（圈X）：
- 重写：把 pingan_grab.conf 内容加进配置（或远程重写订阅该文件），
  MITM 主机名含 icore-hczhd.pingan.com.cn，证书已信任。
- 定时任务：task_local 加一行（周二/五/六 09:59:57 触发）：
  57 59 9 * * 2,5,6 https://raw.githubusercontent.com/33225174/seven-homepage/main/pingan/pingan_grab.js, tag=平安加油券抢券, img-url=https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color/Coupon.png, enabled=true
  （脚本放哪都行，本地文件路径也可以；上面 URL 只是示例位置）
- 首次使用：开圈X，进平安好车主小程序活动页手动点一次抢券（非整点也行，
  返回「活动暂未开始」照样抓到请求），收到「已捕获抢券请求」通知即完成。
  登录态过期（抢券返回未登录类错误）时重复这一步刷新。

注意：请求体是加密的（m_content_data），含场次信息时可能跨场失效；
若整点返回参数错误类信息，重新手动点一次刷新捕获即可。
*/

const $ = new Env("平安加油券抢券");
const KEY = "pingan_grab_req";
const BURST = 12;
const INTERVAL = 250; // ms，并发错峰间隔

if (typeof $request !== "undefined") {
  // ---------- 抓取模式 ----------
  try {
    const url = $request.url || "";
    if (url.includes("/grab/v1/draw")) {
      const saved = {
        url,
        method: $request.method || "POST",
        headers: $request.headers || {},
        body: $request.body || "",
        capturedAt: new Date().toISOString(),
      };
      $.setdata(JSON.stringify(saved), KEY);
      $.msg("平安加油券", "已捕获抢券请求 ✅", "整点定时任务会自动抢；登录态过期时再手动点一次刷新");
      $.log(`[抓取] 已保存抢券请求 ${saved.capturedAt}`);
    }
  } catch (e) {
    $.log(`[抓取] 失败 ${e}`);
  }
  $.done({});
} else {
  // ---------- 抢券模式 ----------
  (async () => {
    const raw = $.getdata(KEY);
    if (!raw) {
      $.msg("平安加油券", "还没捕获到抢券请求 ❌", "先开圈X进平安好车主小程序，手动点一次抢券");
      return $.done();
    }
    const cfg = JSON.parse(raw);
    const headers = { ...cfg.headers };
    delete headers["Content-Length"];
    delete headers["content-length"];
    delete headers["Host"];
    delete headers["host"];

    let stopped = false;
    let result = null;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const fire = async (i) => {
      if (stopped) return;
      try {
        const resp = await $.post({
          url: cfg.url,
          headers,
          body: cfg.body,
          timeout: 8000,
        });
        const text = resp.body || "";
        $.log(`[抢券] 第${i + 1}发 ${text.slice(0, 160)}`);
        if (/领取成功|抢券成功|恭喜/.test(text) && !/已领完|已抢完/.test(text)) {
          result = "🎉 抢到了！满100减50券包到手，去平安好车主「我的卡券」看";
          stopped = true;
        } else if (/已领完|奖品已领完|已抢完|重复领取|已领取过|已参与/.test(text)) {
          result = result || `没抢到：${extractMsg(text)}`;
          stopped = true;
        } else if (/未登录|登录失效|token|Token|401|403/.test(text)) {
          result = "登录态过期了：开平安好车主小程序手动点一次抢券刷新捕获";
          stopped = true;
        }
        // 「活动暂未开始」等其它返回：继续等下一发
      } catch (e) {
        $.log(`[抢券] 第${i + 1}发失败 ${e}`);
      }
    };

    const jobs = [];
    for (let i = 0; i < BURST; i++) {
      if (stopped) break;
      jobs.push(fire(i));
      if (i < BURST - 1) await sleep(INTERVAL);
    }
    await Promise.all(jobs);
    $.msg("平安加油券", result || "12 发打完，未确认抢到", "详情看圈X脚本日志");
    $.done();
  })().catch((e) => {
    $.msg("平安加油券", "脚本出错", String(e));
    $.done();
  });
}

function extractMsg(text) {
  try {
    const j = JSON.parse(text);
    return j.msg || j.message || text.slice(0, 60);
  } catch {
    return text.slice(0, 60);
  }
}

// ---------- Env（chavyleung Env.js 精简版，兼容圈X/Surge/Loon） ----------
function Env(name) {
  const isQuanX = typeof $task !== "undefined";
  const isSurge = typeof $httpClient !== "undefined" && typeof $loon === "undefined";
  const isLoon = typeof $loon !== "undefined";
  return {
    name,
    log: (...a) => console.log(`[${name}]`, ...a),
    msg: (title, subtitle, body) => {
      if (isQuanX) $notify(title, subtitle, body);
      else if (isSurge || isLoon) $notification.post(title, subtitle, body);
      console.log(`[通知] ${title} ${subtitle} ${body}`);
    },
    getdata: (key) => {
      if (isQuanX) return $prefs.valueForKey(key);
      if (isSurge || isLoon) return $persistentStore.read(key);
      return null;
    },
    setdata: (val, key) => {
      if (isQuanX) return $prefs.setValueForKey(val, key);
      if (isSurge || isLoon) return $persistentStore.write(val, key);
      return false;
    },
    post: (opts) =>
      new Promise((resolve, reject) => {
        if (isQuanX) {
          $task.fetch({ method: "POST", ...opts }).then(
            (r) => resolve({ status: r.statusCode, body: r.body }),
            (e) => reject(e)
          );
        } else if (isSurge || isLoon) {
          $httpClient.post(opts, (err, resp, body) => {
            if (err) reject(err);
            else resolve({ status: resp.status, body });
          });
        } else {
          reject(new Error("不支持的环境"));
        }
      }),
    done: (val = {}) => {
      if (typeof $done !== "undefined") $done(val);
    },
  };
}
