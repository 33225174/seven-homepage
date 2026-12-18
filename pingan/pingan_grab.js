/*
平安好车主「天天油大礼」满100减50 自动抢 · Quantumult X 版 v2.3
场次：每周二/周五/周六 10:00（2026-12-17 抓包，接口 grab/info 返回
      下一场 2026-12-18 周五 10:00-10:02；活动规则以活动页为准）

两种运行模式（同一个脚本）：
1. 抓取模式（rewrite）：平安好车主小程序里手动点一次抢券，
   脚本把抢券请求存进圈X持久化存储，并另存一份不含凭据的元信息给面板读。
   抓完就可以关掉重写/MITM，定时抢券不需要 MITM 常开。
2. 抢券模式（task）：09:59 触发，脚本内部等到 10:00 前 120ms，
   前 8 发密发、之后每约 500ms 补一发，最长打到开抢后 30 秒，
   按接口 code 判定成败，抢到/领完/登录过期即停，结果弹通知。
   v2.3 加单实例锁和试运行拦截：2026-12-18 日志里三份脚本同时在跑
   （试运行残留 + 定时任务），30 秒窗口下三份叠发近 180 发有风控风险；
   现在同一场只允许一份实例开抢，其余自动退出；离下一场超过 10 分钟
   手动试运行直接退出并提醒，不再提前把火力打光。

接口返回结构（2026-12-17 实测）：{reqId, msg, code, data}
  code=3000 活动暂未开始（继续等下一发）
  code=3202 奖品已领完（停）
  code=0 且 msg 含成功/恭喜 → 抢到（停，并写已领标记防重跑）

安装（圈X）：
- 重写订阅：https://33225174.github.io/seven-homepage/pingan/pingan_grab.conf
  （自己的仓库；介意远程脚本可改本地文件）
- 定时任务 task_local：
  59 9 * * 2,5,6 https://33225174.github.io/seven-homepage/pingan/pingan_grab.js, tag=平安加油券抢券, enabled=true
- 首次：开重写+MITM，进小程序手动点一次抢券，收到「已捕获」通知后关重写即可。
  捕获超过 24 小时只提醒、不拦抢（登录态可能仍有效，拦了必错过这场）；
   真过期时接口会返回未登录，脚本再通知你手动点一次刷新。

注意：自动化抢券可能违反活动规则，风控有权取消资格；凭据只存本机，别导出分享。
*/

const $ = new Env("平安加油券抢券");
const KEY = "pingan_grab_req";        // 完整请求（含凭据，只存本机）
const META_KEY = "pingan_grab_meta";  // 元信息（无凭据，面板只读这个）
const LAST_KEY = "pingan_grab_last";  // 上次成功时间戳，防同场重跑
const LOCK_KEY = "pingan_grab_lock";  // 单实例锁 {round, id, at}，at 为心跳
const DAYS = [2, 5, 6];               // 周二/五/六，以活动页为准
const LEAD = 120;                     // 提前 10:00 多少毫秒发第一发
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (typeof $request !== "undefined") {
  // ---------- 抓取模式 ----------
  try {
    const url = $request.url || "";
    if (url.includes("/grab/v1/draw")) {
      const keep = {};
      for (const [k, v] of Object.entries($request.headers || {})) {
        if (/^(cookie|content-type|user-agent|referer|origin|accept|accept-language|secret_token|platcode|platenv|platenvsub|platversion|isshowloading)$/i.test(k)) keep[k] = v;
      }
      const saved = {
        url,
        method: $request.method || "POST",
        headers: keep,
        body: $request.body || "",
        capturedAt: new Date().toISOString(),
      };
      $.setdata(JSON.stringify(saved), KEY);
      $.setdata(JSON.stringify({
        capturedAt: saved.capturedAt,
        host: "icore-hczhd.pingan.com.cn",
        hasBody: !!saved.body,
      }), META_KEY);
      $.msg("平安加油券", "已捕获抢券请求 ✅", "可以关掉重写/MITM 了；整点定时任务会自动抢");
      $.log(`[抓取] 已保存 ${saved.capturedAt}`);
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
      $.msg("平安加油券", "还没捕获到抢券请求 ❌", "开重写进平安好车主小程序，手动点一次抢券");
      return $.done();
    }
    const cfg = JSON.parse(raw);

    // 捕获过期检查：只提醒不拦抢。周五捕获、周六场必然超 24 小时，
    // 硬拦等于主动放弃；登录态真过期接口会返回未登录，到时再通知刷新。
    const capAgeH = (Date.now() - new Date(cfg.capturedAt).getTime()) / 3600e3;
    if (capAgeH > 24) {
      $.log(`[抢券] 捕获已 ${capAgeH.toFixed(1)} 小时，仍照常开抢`);
      $.msg("平安加油券", `捕获已超 24 小时（${capAgeH.toFixed(0)} 小时）`, "仍照常抢；若提示登录过期，手动点一次刷新");
    }
    // 同场防重跑
    const last = Number($.getdata(LAST_KEY) || 0);
    if (Date.now() - last < 10 * 60e3) {
      $.log("[抢券] 10 分钟内已成功过，跳过");
      return $.done();
    }

    const headers = { ...cfg.headers };
    for (const k of Object.keys(headers)) {
      if (/^(content-length|host|accept-encoding|connection|content-encoding)$/i.test(k)) delete headers[k];
    }

    // 确定本场开抢时刻。只在开抢前 10 分钟内（定时任务 09:59 触发）
    // 或开抢后 2 分钟内（迟到补抢）才真正开火；更早手动试运行直接
    // 退出，避免提前把请求打光、还留一份实例和定时任务叠发。
    const now0 = Date.now();
    const todayStart = (() => {
      const t = new Date(now0);
      t.setHours(10, 0, 0, 0);
      return DAYS.includes(t.getDay()) ? t.getTime() : null;
    })();
    let start = nextStartTs();
    if (todayStart && now0 >= todayStart && now0 <= todayStart + 2 * 60e3) {
      start = todayStart; // 本场已开抢，立刻补抢
    } else if (!start || start - now0 > 10 * 60e3) {
      $.log("[抢券] 离下一场超过 10 分钟，试运行拦截退出，未发请求");
      $.msg("平安加油券", "还没到开抢，已退出（未发请求）", "定时任务 09:59 会自动跑；开抢前别点试运行");
      return $.done();
    }

    // 单实例锁：同一场只允许一份实例。等待中的实例每 15 秒刷新心跳，
    // 心跳 45 秒内视为存活、后来者退出；心跳过期（实例已死）可接管。
    const myId = `${now0}-${Math.random().toString(36).slice(2, 8)}`;
    let lastBeat = 0;
    const beat = (force) => {
      if (force || Date.now() - lastBeat > 15000) {
        lastBeat = Date.now();
        $.setdata(JSON.stringify({ round: start, id: myId, at: lastBeat }), LOCK_KEY);
      }
    };
    try {
      const lock = JSON.parse($.getdata(LOCK_KEY) || "null");
      if (lock && lock.round === start && Date.now() - lock.at < 45000) {
        $.log("[抢券] 同一场已有实例在跑，本份退出");
        return $.done();
      }
    } catch {}
    beat(true);
    // 两份同秒启动都可能读到旧锁：随机等一小会儿再复查，被后写者
    // 覆盖的那份退出，保证最终只有一份开抢。
    await sleep(300 + Math.random() * 500);
    try {
      const lock2 = JSON.parse($.getdata(LOCK_KEY) || "null");
      if (lock2 && lock2.round === start && lock2.id !== myId) {
        $.log("[抢券] 单实例锁被另一份接管，本份退出");
        return $.done();
      }
    } catch {}

    // 脚本内对齐整点：等到开抢前 LEAD 毫秒，等待期间保持心跳
    if (start - Date.now() > 1000) {
      $.log(`[抢券] 等待开抢，目标 ${new Date(start).toLocaleTimeString("zh-CN", { hour12: false })}`);
      await waitUntil(start - LEAD, beat);
    }

    let stopped = false;
    let result = null;
    let lastSeen = "";
    const fire = async (i) => {
      if (stopped) return;
      try {
        const resp = await $.post({ url: cfg.url, headers, body: cfg.body, timeout: 8000 });
        const text = resp.body || "";
        let j = null;
        try { j = JSON.parse(text); } catch {}
        const code = j ? String(j.code ?? "") : "";
        const msg = (j && (j.msg || j.message)) || text.slice(0, 60);
        $.log(`[抢券] 第${i + 1}发 HTTP ${resp.status} code=${code} ${msg}`);
        lastSeen = `最后返回 code=${code} ${msg}`;
        if (resp.status === 401 || resp.status === 403) {
          result = "登录态过期：开重写进小程序手动点一次重新捕获";
          stopped = true;
        } else if (code === "0" && /成功|恭喜|已领取/.test(msg)) {
          result = `🎉 ${msg}（去「我的卡券」确认）`;
          $.setdata(String(Date.now()), LAST_KEY);
          stopped = true;
        } else if (code === "3202" || /已领完|已抢完|重复领取|已参与/.test(msg)) {
          result = result || `没抢到：${msg}`;
          stopped = true;
        } else if (/未登录|登录失效/.test(msg)) {
          result = "登录态过期：开重写进小程序手动点一次重新捕获";
          stopped = true;
        }
        // code=3000 活动暂未开始 / 其它：继续等下一发
      } catch (e) {
        $.log(`[抢券] 第${i + 1}发失败 ${e}`);
      }
    };

    // v2.2: 2026-12-18 实战 6 发 1.5 秒打完全未确认（大概率全是 3000 未开始，
    // 服务器开抢比手机时钟晚几秒）。改成持续窗口：前 8 发密发，之后只要没
    // 抢到/没领完就每 500ms 补一发，直到开抢后 30 秒，领完码一到立刻停。
    const jobs = [];
    let i = 0;
    // 正常场打到开抢后 30 秒；迟到补抢至少给 30 秒窗口（领完码会提前停）
    const deadline = Math.max(start + 30000, Date.now() + 30000);
    while (!stopped && Date.now() < deadline && i < 60) {
      beat();
      jobs.push(fire(i)); i++;
      await sleep(i <= 8 ? 200 * (0.7 + Math.random() * 0.6) : 500 * (0.8 + Math.random() * 0.4));
    }
    await Promise.all(jobs);
    $.msg("平安加油券", result || `${i} 发打完（30秒窗口），未确认抢到`, lastSeen || "详情看圈X脚本日志");
    $.done();
  })().catch((e) => {
    $.msg("平安加油券", "脚本出错", String(e));
    $.done();
  });
}

function nextStartTs() {
  const now = Date.now();
  for (let i = 0; i < 8; i++) {
    const t = new Date(now);
    t.setHours(0, 0, 0, 0);
    t.setDate(t.getDate() + i);
    t.setHours(10, 0, 0, 0);
    if (DAYS.includes(t.getDay()) && t.getTime() > now) return t.getTime();
  }
  return null;
}

async function waitUntil(target, beat) {
  for (;;) {
    if (beat) beat();
    const d = target - Date.now();
    if (d <= 0) return;
    await sleep(Math.min(d > 1500 ? d - 500 : Math.max(d / 2, 5), 10000));
  }
}

// ---------- Env（chavyleung Env.js 精简版，兼容圈X/Surge/Loon） ----------
function Env(name) {
  const isQuanX = typeof $task !== "undefined";
  const isSurge = typeof $httpClient !== "undefined" && typeof $loon === "undefined";
  const isLoon = typeof $loon !== "undefined";
  return {
    name,
    log: (...a) => console.log(`[${name}] ` + a.join(" ")),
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
